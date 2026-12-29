import { Logger } from '@nestjs/common';
import {
  CreditTransactionType,
  Generation,
  GenerationStatus,
  Prisma,
} from '@prisma/client';
import { computeRefundable } from '../../credits/refundable';
import { RefundSweepMode, transitionGenerationToTerminal } from './ledger-guards';

/**
 * R49 · E-03 · o vigia de presas com as guardas do razão (TKT-733). Só é chamado com `VOS_LEDGER_GUARDS=on`
 * (encerramento) ou `VOS_REFUND_SWEEP=dry|on` (varredura); com as chaves off o vigia segue o código de antes.
 */

/** O que o vigia usa do CreditsService: o estorno travado (A2), dentro ou fora de uma transação já aberta. */
export interface LockedRefunder {
  refund(userId: string, amount: number, generationId: string): Promise<number>;
  refundUnderLock(
    tx: Prisma.TransactionClient,
    userId: string,
    amount: number,
    generationId: string,
    descriptionSuffix?: string,
  ): Promise<number>;
}

type TransactionalClient = {
  $transaction<R>(fn: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R>;
};

export interface GuardedTimeoutResult {
  /** Esta chamada passou a geração para FAILED (false = já tinha terminado; nada foi gravado nem estornado). */
  transitioned: boolean;
  refundedCredits: number;
}

/**
 * Encerramento por timeout do vigia com as guardas (A2 + A3): a passagem para FAILED é condicional ao status
 * não-terminal e o estorno sai pelo caminho travado, NA MESMA transação. Se a geração concluiu (ou o job a encerrou)
 * entre o `findMany` do vigia e este ponto, nada acontece: nem FAILED por cima de COMPLETED, nem estorno em dobro.
 */
export async function failTimedOutGenerationGuarded(
  prisma: TransactionalClient,
  credits: LockedRefunder,
  generation: Pick<
    Generation,
    'id' | 'userId' | 'creditsConsumed' | 'usedFreeGeneration' | 'usedFreeGenerationType'
  >,
): Promise<GuardedTimeoutResult> {
  return prisma.$transaction(async (tx) => {
    const transitioned = await transitionGenerationToTerminal(tx, generation.id, {
      status: GenerationStatus.FAILED,
      errorMessage: 'Geração expirou por timeout',
      errorCode: 'GENERATION_TIMEOUT',
    });
    if (!transitioned) return { transitioned, refundedCredits: 0 };

    if (generation.usedFreeGeneration && generation.usedFreeGenerationType) {
      await tx.userFreeGeneration.upsert({
        where: {
          userId_type: {
            userId: generation.userId,
            type: generation.usedFreeGenerationType,
          },
        },
        create: {
          userId: generation.userId,
          type: generation.usedFreeGenerationType,
          remaining: 1,
        },
        update: { remaining: { increment: 1 } },
      });
      await tx.generation.update({
        where: { id: generation.id },
        data: { usedFreeGeneration: false, usedFreeGenerationType: null },
      });
      return { transitioned, refundedCredits: 0 };
    }

    if (generation.creditsConsumed <= 0) return { transitioned, refundedCredits: 0 };

    const refundedCredits = await credits.refundUnderLock(
      tx,
      generation.userId,
      generation.creditsConsumed,
      generation.id,
      ' (timeout)',
    );
    return { transitioned, refundedCredits };
  });
}

/** Janela da varredura: FAILED criadas nas últimas 48 h. */
export const REFUND_SWEEP_WINDOW_HOURS = 48;
/** Só pega FAILED paradas há 5 min: não disputa com um encerramento que ainda está estornando. */
export const REFUND_SWEEP_SETTLE_MINUTES = 5;
/** Teto por rodada do vigia (15 min): o resto fica para a próxima. */
export const REFUND_SWEEP_BATCH = 200;

export interface RefundSweepSummary {
  mode: Exclude<RefundSweepMode, 'off'>;
  /** FAILED com débito acima do estornado encontradas nesta rodada. */
  pending: number;
  /** Gerações estornadas agora (só no modo on). */
  refunded: number;
  /** Créditos devolvidos agora (só no modo on). */
  refundedCredits: number;
  /** Estornos que lançaram (ficam para a próxima rodada). */
  failed: number;
}

type SweepClient = {
  generation: Pick<Prisma.TransactionClient['generation'], 'findMany'>;
  creditTransaction: Pick<Prisma.TransactionClient['creditTransaction'], 'findMany'>;
};

/**
 * A4: FAILED que ficou sem estorno (o estorno caiu depois do FAILED e ninguém reconciliou). Procura FAILED paga das
 * últimas 48 h com GENERATION_DEBIT acima do GENERATION_REFUND.
 *  - `dry`: só registra no log a contagem e os ids das gerações (nenhum dado de cliente).
 *  - `on`: estorna o que falta pelo `CreditsService.refund` (travado e idempotente: abate o que já foi estornado).
 *    Só roda com `VOS_LEDGER_GUARDS=on`; sem a guarda (estorno sem trava) cai para `dry` e avisa no log.
 * Nunca lança: erro aqui não derruba o vigia.
 */
export async function runRefundSweep(deps: {
  prisma: SweepClient;
  credits: Pick<LockedRefunder, 'refund'> | undefined;
  mode: RefundSweepMode;
  guardsOn: boolean;
  logger: Pick<Logger, 'log' | 'warn' | 'error'>;
  now?: Date;
}): Promise<RefundSweepSummary | null> {
  if (deps.mode === 'off') return null;
  let mode: RefundSweepSummary['mode'] = deps.mode;
  if (mode === 'on' && (!deps.guardsOn || !deps.credits)) {
    deps.logger.warn(
      '[VOS_REFUND_SWEEP] modo on sem VOS_LEDGER_GUARDS=on (ou sem o serviço de créditos): rodando como dry',
    );
    mode = 'dry';
  }
  const summary: RefundSweepSummary = { mode, pending: 0, refunded: 0, refundedCredits: 0, failed: 0 };

  try {
    const now = deps.now ?? new Date();
    const candidates = await deps.prisma.generation.findMany({
      where: {
        status: GenerationStatus.FAILED,
        usedFreeGeneration: false,
        creditsConsumed: { gt: 0 },
        createdAt: { gte: new Date(now.getTime() - REFUND_SWEEP_WINDOW_HOURS * 3_600_000) },
        updatedAt: { lt: new Date(now.getTime() - REFUND_SWEEP_SETTLE_MINUTES * 60_000) },
        creditTransactions: { some: { type: CreditTransactionType.GENERATION_DEBIT } },
      },
      select: { id: true, userId: true, creditsConsumed: true },
      orderBy: { createdAt: 'asc' },
      take: REFUND_SWEEP_BATCH,
    });
    if (candidates.length === 0) return summary;

    const ledger = await deps.prisma.creditTransaction.findMany({
      where: {
        generationId: { in: candidates.map((candidate) => candidate.id) },
        type: {
          in: [CreditTransactionType.GENERATION_DEBIT, CreditTransactionType.GENERATION_REFUND],
        },
      },
      select: { generationId: true, type: true, source: true, amount: true },
    });
    const pending = candidates.filter((candidate) => {
      const rows = ledger.filter((row) => row.generationId === candidate.id);
      const refundable = computeRefundable(rows, candidate.creditsConsumed);
      return refundable !== null && refundable.plan + refundable.bonus > 0;
    });
    summary.pending = pending.length;
    if (pending.length === 0) return summary;

    deps.logger.warn(
      `[VOS_REFUND_SWEEP] modo=${mode} ${pending.length} geração(ões) FAILED com débito acima do estornado: ${pending
        .map((candidate) => candidate.id)
        .join(', ')}`,
    );
    if (mode === 'dry' || !deps.credits) return summary;

    for (const candidate of pending) {
      try {
        const credits = await deps.credits.refund(
          candidate.userId,
          candidate.creditsConsumed,
          candidate.id,
        );
        if (credits > 0) {
          summary.refunded += 1;
          summary.refundedCredits += credits;
        }
      } catch (error) {
        summary.failed += 1;
        deps.logger.error(
          `[VOS_REFUND_SWEEP] estorno da geração ${candidate.id} falhou (${error instanceof Error ? error.message : String(error)}): fica para a próxima rodada`,
        );
      }
    }
    deps.logger.log(
      `[VOS_REFUND_SWEEP] ${summary.refunded} geração(ões) estornada(s), ${summary.refundedCredits} créditos, ${summary.failed} falha(s)`,
    );
  } catch (error) {
    deps.logger.error(
      `[VOS_REFUND_SWEEP] varredura falhou: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return summary;
}
