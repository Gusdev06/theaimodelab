import { Logger } from '@nestjs/common';
import {
  CreditTransactionType,
  Generation,
  GenerationStatus,
  Prisma,
} from '@prisma/client';
import { computeRefundable } from '../../credits/refundable';
import {
  RefundSweepMode,
  transitionGenerationToTerminal,
} from './ledger-guards';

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
    | 'id'
    | 'userId'
    | 'creditsConsumed'
    | 'usedFreeGeneration'
    | 'usedFreeGenerationType'
  >,
): Promise<GuardedTimeoutResult> {
  return prisma.$transaction(async (tx) => {
    const transitioned = await transitionGenerationToTerminal(
      tx,
      generation.id,
      {
        status: GenerationStatus.FAILED,
        errorMessage: 'Geração expirou por timeout',
        errorCode: 'GENERATION_TIMEOUT',
      },
    );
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

    if (generation.creditsConsumed <= 0)
      return { transitioned, refundedCredits: 0 };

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
/** Teto de PENDENTES por rodada do vigia (15 min): o resto fica para a próxima. */
export const REFUND_SWEEP_BATCH = 200;
/** Tamanho de cada página lida da janela. A maioria das FAILED pagas já foi estornada pelo fluxo normal. */
export const REFUND_SWEEP_PAGE = 500;
/**
 * Freio de segurança: no máximo esta quantidade de páginas por rodada (100 mil FAILED pagas na janela). Se bater,
 * o log avisa e a rodada seguinte recomeça do início da janela.
 */
export const REFUND_SWEEP_MAX_PAGES = 200;

export interface RefundSweepSummary {
  mode: Exclude<RefundSweepMode, 'off'>;
  /** FAILED com débito acima do estornado encontradas nesta rodada (no máximo REFUND_SWEEP_BATCH). */
  pending: number;
  /** Gerações estornadas agora (só no modo on). */
  refunded: number;
  /** Créditos devolvidos agora (só no modo on). */
  refundedCredits: number;
  /** Estornos que lançaram (ficam para a próxima rodada). */
  failed: number;
}

type SweepCandidate = { id: string; userId: string; creditsConsumed: number };

type SweepClient = {
  generation: Pick<Prisma.TransactionClient['generation'], 'findMany'>;
  creditTransaction: Pick<
    Prisma.TransactionClient['creditTransaction'],
    'findMany'
  >;
};

/**
 * A4: FAILED que ficou sem estorno (o estorno caiu depois do FAILED e ninguém reconciliou). Procura FAILED paga das
 * últimas 48 h com GENERATION_DEBIT acima do GENERATION_REFUND.
 * A janela é lida em páginas com cursor estável (createdAt, id) e o filtro "débito > estornado" vale ANTES do teto de
 * 200: as FAILED antigas já estornadas pelo fluxo normal não tomam o lugar da pendente nova (E03-R1).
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
  const summary: RefundSweepSummary = {
    mode,
    pending: 0,
    refunded: 0,
    refundedCredits: 0,
    failed: 0,
  };

  try {
    const now = deps.now ?? new Date();
    const { pending, scanned, truncated } = await findPendingFailed(
      deps.prisma,
      now,
    );
    summary.pending = pending.length;
    if (truncated) {
      deps.logger.warn(
        `[VOS_REFUND_SWEEP] varredura parou no freio de ${REFUND_SWEEP_MAX_PAGES} páginas (${scanned} lidas): o resto da janela fica para a próxima rodada`,
      );
    }
    if (pending.length === 0) return summary;

    deps.logger.warn(
      `[VOS_REFUND_SWEEP] modo=${mode} ${pending.length} geração(ões) FAILED com débito acima do estornado (${scanned} FAILED pagas lidas na janela): ${pending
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

/**
 * Lê a janela em páginas (createdAt asc, id asc; cursor = último id da página) e fica só com as FAILED cujo débito
 * passa do estornado, até juntar REFUND_SWEEP_BATCH ou acabar a janela.
 */
async function findPendingFailed(
  prisma: SweepClient,
  now: Date,
): Promise<{ pending: SweepCandidate[]; scanned: number; truncated: boolean }> {
  const where: Prisma.GenerationWhereInput = {
    status: GenerationStatus.FAILED,
    usedFreeGeneration: false,
    creditsConsumed: { gt: 0 },
    createdAt: {
      gte: new Date(now.getTime() - REFUND_SWEEP_WINDOW_HOURS * 3_600_000),
    },
    updatedAt: {
      lt: new Date(now.getTime() - REFUND_SWEEP_SETTLE_MINUTES * 60_000),
    },
    creditTransactions: {
      some: { type: CreditTransactionType.GENERATION_DEBIT },
    },
  };
  const pending: SweepCandidate[] = [];
  let scanned = 0;
  let cursorId: string | null = null;

  for (let page = 0; page < REFUND_SWEEP_MAX_PAGES; page += 1) {
    const candidates: SweepCandidate[] = await prisma.generation.findMany({
      where,
      select: { id: true, userId: true, creditsConsumed: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: REFUND_SWEEP_PAGE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    });
    if (candidates.length === 0) return { pending, scanned, truncated: false };
    scanned += candidates.length;

    const ledger = await prisma.creditTransaction.findMany({
      where: {
        generationId: { in: candidates.map((candidate) => candidate.id) },
        type: {
          in: [
            CreditTransactionType.GENERATION_DEBIT,
            CreditTransactionType.GENERATION_REFUND,
          ],
        },
      },
      select: { generationId: true, type: true, source: true, amount: true },
    });
    const rowsByGeneration = new Map<string, typeof ledger>();
    for (const row of ledger) {
      if (!row.generationId) continue;
      const rows = rowsByGeneration.get(row.generationId) ?? [];
      rows.push(row);
      rowsByGeneration.set(row.generationId, rows);
    }
    for (const candidate of candidates) {
      const refundable = computeRefundable(
        rowsByGeneration.get(candidate.id) ?? [],
        candidate.creditsConsumed,
      );
      if (refundable !== null && refundable.plan + refundable.bonus > 0) {
        pending.push(candidate);
        if (pending.length >= REFUND_SWEEP_BATCH)
          return { pending, scanned, truncated: false };
      }
    }
    if (candidates.length < REFUND_SWEEP_PAGE)
      return { pending, scanned, truncated: false };
    cursorId = candidates[candidates.length - 1].id;
  }
  return { pending, scanned, truncated: true };
}
