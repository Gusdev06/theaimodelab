import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../prisma/prisma.service';
import { CreditsService } from '../credits/credits.service';
import {
  ledgerGuardsOn,
  refundSweepMode,
} from '../generations/visual-os/ledger-guards';
import {
  failTimedOutGenerationGuarded,
  runRefundSweep,
} from '../generations/visual-os/ledger-reconcile';
import {
  CreditTransactionType,
  Generation,
  GenerationStatus,
  GenerationType,
  Prisma,
} from '@prisma/client';
import { CronLoggerService } from './cron-logger.service';
import { computeRefundable } from '../credits/refundable';

/**
 * Janela por família, contada a partir de `processingStartedAt` (quando o
 * worker pegou o job), não de `createdAt`: uma geração que ficou na fila não é
 * "presa", e um vídeo que passou pelo modelo alternativo ganha a janela inteira
 * de novo (TKT-107). Quem nunca começou a processar tem uma janela própria,
 * contada da criação.
 */
export const STUCK_THRESHOLD_MINUTES = {
  image: 20,
  video: 45,
  audio: 10,
  /** PROCESSING sem processingStartedAt: ainda na fila (ou job perdido). */
  queued: 60,
  /**
   * PROCESSING sem processingStartedAt de um modelo que roda FORA da fila (`runSeedreamDirectly`): o run marca o
   * início em milissegundos (30 dias: máximo 61 s), então sem início depois de minutos = linha órfã (a foto de entrada
   * não subiu e a cliente já recebeu o erro). Antes esperava a janela `queued` (60 min + varredura de 15). 0 desliga.
   * Vale também para a linha paga que nunca foi cobrada, de qualquer tipo: ver `buildStuckConditions`.
   */
  directOrphan: 10,
} as const;

export type StuckThresholds = Record<
  keyof typeof STUCK_THRESHOLD_MINUTES,
  number
>;

/**
 * Piso da janela de imagem: o Unlocked tenta o motor principal (até 5 min) e a reserva na kie (até 8 min, TKT-310)
 * antes de falhar sozinho; janela menor que isso encerraria e estornaria uma geração que ainda vai entregar.
 */
export const STUCK_IMAGE_FLOOR_MINUTES = 15;

/**
 * Piso da janela de órfã: abaixo disso o cron pode encerrar a linha no meio do próprio pedido (upload ainda subindo,
 * antes da cobrança); a cobrança vem depois, o run vê FAILED e não roda: crédito cobrado sem imagem e sem estorno.
 */
export const STUCK_DIRECT_ORPHAN_FLOOR_MINUTES = 5;

/**
 * Env → minutos (STUCK_IMAGE_MINUTES, STUCK_VIDEO_MINUTES, STUCK_AUDIO_MINUTES, STUCK_QUEUED_MINUTES,
 * STUCK_DIRECT_ORPHAN_MINUTES). Sem env = padrão. Vídeo, áudio e fila só SOBEM pela env (piso = padrão de hoje):
 * encerrar antes estornaria geração que o provedor ainda vai entregar e cobrar (prejuízo).
 */
export function stuckThresholdsFromEnv(
  env: Record<string, string | undefined> = process.env,
): StuckThresholds {
  const read = (
    name: string,
    fallback: number,
    floor: number,
    allowOff = false,
  ): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) return fallback;
    if (value === 0) return allowOff ? 0 : fallback;
    return Math.max(value, floor);
  };
  return {
    image: read(
      'STUCK_IMAGE_MINUTES',
      STUCK_THRESHOLD_MINUTES.image,
      STUCK_IMAGE_FLOOR_MINUTES,
    ),
    video: read(
      'STUCK_VIDEO_MINUTES',
      STUCK_THRESHOLD_MINUTES.video,
      STUCK_THRESHOLD_MINUTES.video,
    ),
    audio: read(
      'STUCK_AUDIO_MINUTES',
      STUCK_THRESHOLD_MINUTES.audio,
      STUCK_THRESHOLD_MINUTES.audio,
    ),
    queued: read(
      'STUCK_QUEUED_MINUTES',
      STUCK_THRESHOLD_MINUTES.queued,
      STUCK_THRESHOLD_MINUTES.queued,
    ),
    directOrphan: read(
      'STUCK_DIRECT_ORPHAN_MINUTES',
      STUCK_THRESHOLD_MINUTES.directOrphan,
      STUCK_DIRECT_ORPHAN_FLOOR_MINUTES,
      true,
    ),
  };
}

/** Modelos de imagem que rodam fora da fila (generations.service `isSeedream` → `runSeedreamDirectly`). */
const DIRECT_RUN_IMAGE_MODELS = ['sem-censura'];
/** Só os tipos que passam pelo run direto: o face swap do Unlocked vai pela fila e pode esperar nela. */
const DIRECT_RUN_IMAGE_TYPES: GenerationType[] = [
  GenerationType.TEXT_TO_IMAGE,
  GenerationType.IMAGE_TO_IMAGE,
];

const IMAGE_TYPES: GenerationType[] = [
  GenerationType.TEXT_TO_IMAGE,
  GenerationType.IMAGE_TO_IMAGE,
  GenerationType.FACE_SWAP,
  GenerationType.VIRTUAL_TRY_ON,
];
const AUDIO_TYPES: GenerationType[] = [GenerationType.VOICE_CLONE];
const VIDEO_TYPES: GenerationType[] = [
  GenerationType.TEXT_TO_VIDEO,
  GenerationType.IMAGE_TO_VIDEO,
  GenerationType.REFERENCE_VIDEO,
  GenerationType.MOTION_CONTROL,
  GenerationType.SPOKEN_VIDEO,
  GenerationType.AVATAR_VIDEO,
];

const SCHEDULE = '*/15 * * * *';

@Injectable()
export class StuckGenerationsService {
  private readonly logger = new Logger(StuckGenerationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cronLogger: CronLoggerService,
    // opcionais: só as guardas do razão usam (VOS_LEDGER_GUARDS / VOS_REFUND_SWEEP, TKT-733)
    @Optional() private readonly creditsService?: CreditsService,
    @Optional() private readonly configService?: ConfigService,
  ) {}

  @Cron(SCHEDULE)
  async handleStuckGenerations() {
    try {
      return await this.cronLogger.wrap(
        {
          cronName: 'StuckGenerationsService.handleStuckGenerations',
          schedule: SCHEDULE,
        },
        async () => {
          const now = new Date();
          const refundSweep = await this.refundSweep(now);
          const thresholds = stuckThresholdsFromEnv();
          const candidates = await this.prisma.generation.findMany({
            where: {
              status: GenerationStatus.PROCESSING,
              OR: StuckGenerationsService.buildStuckConditions(now, thresholds),
            },
          });
          const stuckGenerations = candidates.filter((generation) =>
            StuckGenerationsService.isStuck(generation, now, thresholds),
          );

          if (stuckGenerations.length === 0) {
            return { stuckFound: 0, recovered: 0, failed: 0, ...refundSweep };
          }

          this.logger.log(
            `Found ${stuckGenerations.length} stuck generations to clean up`,
          );

          let recovered = 0;
          let failed = 0;
          for (const generation of stuckGenerations) {
            try {
              await this.failAndRefund(generation);
              recovered++;
            } catch (error) {
              failed++;
              this.logger.error(
                `Failed to clean up stuck generation ${generation.id}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }

          return {
            stuckFound: stuckGenerations.length,
            recovered,
            failed,
            ...refundSweep,
          };
        },
      );
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        `Stuck generations cron failed: ${failure.message}`,
        failure.stack,
      );
    }
  }

  static buildStuckConditions(
    now: Date,
    thresholds: StuckThresholds = STUCK_THRESHOLD_MINUTES,
  ) {
    const before = (minutes: number): Date =>
      new Date(now.getTime() - minutes * 60_000);
    const conditions: Prisma.GenerationWhereInput[] = [
      {
        type: { in: IMAGE_TYPES },
        processingStartedAt: { lt: before(thresholds.image) },
      },
      {
        type: { in: VIDEO_TYPES },
        processingStartedAt: { lt: before(thresholds.video) },
      },
      {
        type: { in: AUDIO_TYPES },
        processingStartedAt: { lt: before(thresholds.audio) },
      },
      {
        processingStartedAt: null,
        createdAt: { lt: before(thresholds.queued) },
      },
    ];
    if (
      thresholds.directOrphan > 0 &&
      thresholds.directOrphan < thresholds.queued
    ) {
      conditions.push({
        processingStartedAt: null,
        modelUsed: { in: DIRECT_RUN_IMAGE_MODELS },
        type: { in: DIRECT_RUN_IMAGE_TYPES },
        createdAt: { lt: before(thresholds.directOrphan) },
      });
      // Nasceu paga e nunca foi cobrada: a cobrança sai no próprio pedido, antes de o job entrar na fila (60 dias: no
      // máximo 94 s depois da criação, e nenhuma geração pronta sem cobrança). Sem ela, o pedido morreu no meio (a foto
      // ou o vídeo de entrada não subiu) e não há job nenhum para esperar.
      conditions.push({
        processingStartedAt: null,
        usedFreeGeneration: false,
        creditsConsumed: { gt: 0 },
        creditTransactions: {
          none: { type: CreditTransactionType.GENERATION_DEBIT },
        },
        createdAt: { lt: before(thresholds.directOrphan) },
      });
    }
    return conditions;
  }

  /**
   * Confere no JS o que o filtro de JSON não diz com segurança: o modo ilimitado do Unlocked vai pela fila própria e
   * pode esperar nela, então a linha sem início só cai pela janela `queued`, nunca pela de órfã.
   */
  static isStuck(
    generation: Pick<
      Generation,
      'processingStartedAt' | 'createdAt' | 'parameters'
    >,
    now: Date,
    thresholds: StuckThresholds = STUCK_THRESHOLD_MINUTES,
  ): boolean {
    if (generation.processingStartedAt) return true;
    const params =
      generation.parameters && typeof generation.parameters === 'object'
        ? (generation.parameters as Record<string, unknown>)
        : {};
    if (params.unlimited !== true) return true;
    const ageMinutes =
      (now.getTime() - generation.createdAt.getTime()) / 60_000;
    return ageMinutes > thresholds.queued;
  }

  /** A4 (VOS_REFUND_SWEEP): off = `{}` e nada roda; dry/on = resumo no resultado do cron. Nunca lança. */
  private async refundSweep(now: Date) {
    const summary = await runRefundSweep({
      prisma: this.prisma,
      credits: this.creditsService,
      mode: refundSweepMode(this.configService),
      guardsOn: ledgerGuardsOn(this.configService),
      logger: this.logger,
      now,
    });
    return summary ? { refundSweep: summary } : {};
  }

  private async failAndRefund(generation: Generation) {
    if (ledgerGuardsOn(this.configService) && this.creditsService) {
      // A2 + A3 (TKT-733): FAILED só sobre não-terminal e estorno travado, na mesma transação
      const { transitioned, refundedCredits } =
        await failTimedOutGenerationGuarded(this.prisma, this.creditsService, generation);
      this.logger.warn(
        transitioned
          ? `Marked generation ${generation.id} as failed (timeout) and refunded ${refundedCredits} credits`
          : `Generation ${generation.id} already finished before the timeout write: nothing changed`,
      );
      return;
    }
    let refunded = 0;
    await this.prisma.$transaction(async (tx) => {
      // Mark generation as failed
      await tx.generation.update({
        where: { id: generation.id },
        data: {
          status: GenerationStatus.FAILED,
          errorMessage: 'Geração expirou por timeout',
          errorCode: 'GENERATION_TIMEOUT',
        },
      });

      // Free generation: restore the free generation slot by type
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
          data: {
            usedFreeGeneration: false,
            usedFreeGenerationType: null,
          },
        });
        return;
      }

      if (generation.creditsConsumed <= 0) {
        return;
      }

      // Só devolve o que foi debitado para esta geração e ainda não devolvido.
      // Sem GENERATION_DEBIT não há estorno: a linha nasceu sem cobrança
      // (débito falhou/abortou) e "devolver" em bônus era crédito do nada (TKT-096).
      const ledger = await tx.creditTransaction.findMany({
        where: {
          generationId: generation.id,
          type: {
            in: [
              CreditTransactionType.GENERATION_DEBIT,
              CreditTransactionType.GENERATION_REFUND,
            ],
          },
        },
        orderBy: { createdAt: 'asc' },
      });

      const refundable = computeRefundable(ledger, generation.creditsConsumed);
      if (!refundable) {
        this.logger.warn(
          `Generation ${generation.id} timed out with creditsConsumed=${generation.creditsConsumed} but no GENERATION_DEBIT — nothing to refund`,
        );
        return;
      }
      const { plan: planRefund, bonus: bonusRefund } = refundable;
      if (planRefund + bonusRefund === 0) {
        return;
      }

      // o estorno soma direto no banco, sem depender de um saldo lido antes (TKT-174)
      await tx.creditBalance.updateMany({
        where: { userId: generation.userId },
        data: {
          planCreditsRemaining: { increment: planRefund },
          bonusCreditsRemaining: { increment: bonusRefund },
          planCreditsUsed: { decrement: planRefund },
        },
      });

      if (planRefund > 0) {
        await tx.creditTransaction.create({
          data: {
            userId: generation.userId,
            type: CreditTransactionType.GENERATION_REFUND,
            amount: planRefund,
            source: 'plan',
            description: `Estorno de ${planRefund} créditos do plano (timeout)`,
            generationId: generation.id,
          },
        });
      }

      if (bonusRefund > 0) {
        await tx.creditTransaction.create({
          data: {
            userId: generation.userId,
            type: CreditTransactionType.GENERATION_REFUND,
            amount: bonusRefund,
            source: 'bonus',
            description: `Estorno de ${bonusRefund} créditos bônus (timeout)`,
            generationId: generation.id,
          },
        });
      }
      refunded = planRefund + bonusRefund;
    });

    this.logger.warn(
      `Marked generation ${generation.id} as failed (timeout) and refunded ${refunded} credits`,
    );
  }
}
