import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { PlansService } from '../plans/plans.service';
import { resolveModelVariant } from '../generations/model-variant';
import { capSeedreamResolution } from '../generations/unlocked-resolution';
import { ledgerGuardsOn } from '../generations/visual-os/ledger-guards';
import { computeRefundable } from './refundable';
import {
  CreditTransactionType,
  FreeGenerationType,
  GenerationType,
  Prisma,
  Resolution,
} from '@prisma/client';
import { PaginationDto } from '../common/dto/pagination.dto';
import { PaginatedResponseDto } from '../common/dto/paginated-response.dto';
import {
  CreditBalanceResponseDto,
  FreeGenerationsMap,
} from './dto/credit-balance-response.dto';
import { CreditTransactionResponseDto } from './dto/credit-transaction-response.dto';
import { EstimateCostResponseDto } from './dto/estimate-cost.dto';
import { isExpiredPrepaidLock, isPrepaidLockOnExpiryEnabled } from '../plans/prepaid-plan';
import { freeGenCapMaxSeconds, freeGenCapSummary, freeGenWithinCap } from './free-gen-caps';
import { foldVeoLegacyFree, freeGenerationSources } from './veo-legacy-free';

/** C4: a função única do teto da grátis (estimador e geração chamam a mesma). */
export { freeGenWithinCap } from './free-gen-caps';

const EMPTY_FREE_GENERATIONS: FreeGenerationsMap = {
  NB2: 0,
  NB_PRO: 0,
  FACE_SWAP: 0,
  VIRTUAL_TRY_ON: 0,
  THEAIMODELAB_FAST: 0,
  UPSCALE: 0,
  SEM_CENSURA: 0,
  DEEPDEEP: 0,
  GPT_IMAGE_2: 0,
  SEEDREAM_LITE: 0,
  THEAIMODELAB_QUALITY: 0,
  VEO_FAST: 0,
  VEO_MAX: 0,
  GROK_IMAGINE: 0,
  GEMINI_OMNI: 0,
  SEEDANCE_2: 0,
  KLING_V3_TURBO: 0,
  COMFYDEPLOY_WAN: 0,
  MOTION_CONTROL: 0,
  GPT_IMAGE_2_5: 0,
  SEEDANCE_2_5: 0,
};

/**
 * Mapeia o modelVariant (string usada na tabela credit_costs) para o
 * FreeGenerationType correspondente. Cobre todos os modelos existentes.
 */
const VARIANT_TO_FREE_TYPE: Record<string, FreeGenerationType> = {
  NB2: FreeGenerationType.NB2,
  NBP: FreeGenerationType.NB_PRO,
  SEM_CENSURA: FreeGenerationType.SEM_CENSURA,
  DEEPDEEP: FreeGenerationType.DEEPDEEP,
  GPT_IMAGE_2: FreeGenerationType.GPT_IMAGE_2,
  SEEDREAM_LITE: FreeGenerationType.SEEDREAM_LITE,
  THEAIMODELAB_FAST: FreeGenerationType.THEAIMODELAB_FAST,
  THEAIMODELAB_QUALITY: FreeGenerationType.THEAIMODELAB_QUALITY,
  VEO_FAST: FreeGenerationType.VEO_FAST,
  VEO_MAX: FreeGenerationType.VEO_MAX,
  GROK_IMAGINE: FreeGenerationType.GROK_IMAGINE,
  GEMINI_OMNI: FreeGenerationType.GEMINI_OMNI,
  SEEDANCE_2: FreeGenerationType.SEEDANCE_2,
  KLING_V3_TURBO: FreeGenerationType.KLING_V3_TURBO,
  COMFYDEPLOY_WAN: FreeGenerationType.COMFYDEPLOY_WAN,
  GPT_IMAGE_2_5: FreeGenerationType.GPT_IMAGE_2_5,
  SEEDANCE_2_5: FreeGenerationType.SEEDANCE_2_5,
};

/**
 * Mapeia (generationType, modelVariant) para o tipo de geração grátis elegível.
 * Retorna null se a combinação não tem free generation.
 * Tipos derivados do generationType (face swap, try-on, motion control) têm
 * precedência; o restante é resolvido pelo modelVariant.
 */
export function resolveFreeGenerationType(
  type: GenerationType,
  modelVariant: string | null | undefined,
): FreeGenerationType | null {
  if (type === GenerationType.FACE_SWAP) return FreeGenerationType.FACE_SWAP;
  if (type === GenerationType.VIRTUAL_TRY_ON) return FreeGenerationType.VIRTUAL_TRY_ON;
  // o Wan 2.2 Animate (troca de pessoa), o Wan 3.0 e o head-swap são pagos sempre; a grátis do Motion Control segue
  // valendo só no Kling (sem esta linha a grátis pagaria US$ 0,27 a 1,35 de WaveSpeed por troca de rosto)
  if (type === GenerationType.MOTION_CONTROL) {
    return modelVariant === 'WAN_ANIMATE' || modelVariant === 'WAN3_REFERENCE' || modelVariant === 'HEAD_SWAP'
      ? null
      : FreeGenerationType.MOTION_CONTROL;
  }
  if (modelVariant && VARIANT_TO_FREE_TYPE[modelVariant]) {
    return VARIANT_TO_FREE_TYPE[modelVariant];
  }
  return null;
}

/**
 * TKT-382 · o Pack ainda entrega 2 grátis de COMFYDEPLOY_WAN, mas o Wan (comfydeploy-wan) está desligado no catálogo:
 * a tela troca sozinha para o LTX 2.3 Spicy, que não tinha grátis, e a cliente caía em "créditos insuficientes".
 * A grátis do Wan passa a valer num LTX equivalente ao vídeo prometido (até 5 s, 480p ou 720p).
 * Custo: LTX US$ 0,04/s × 5 = US$ 0,20, abaixo do Wan prometido (US$ 0,30). Desligar sem deploy: WAN_FREE_ON_LTX=off.
 */
export const WAN_FREE_ON_LTX_VARIANT = 'WAVESPEED_LTX_SPICY';
export const WAN_FREE_ON_LTX_MAX_SECONDS = 5;
const WAN_FREE_ON_LTX_RESOLUTIONS: ReadonlySet<Resolution> = new Set<Resolution>([
  Resolution.RES_480P,
  Resolution.RES_720P,
]);

type EnvLike = Record<string, string | undefined>;

export function isWanFreeOnLtxEnabled(env: EnvLike = process.env): boolean {
  const value = (env.WAN_FREE_ON_LTX ?? '').trim().toLowerCase();
  return value !== 'off' && value !== 'false' && value !== '0';
}

/** COMFYDEPLOY_WAN quando o pedido de LTX cabe no vídeo grátis do Wan; null nos outros casos (cobra normal). */
export function wanFreeOnLtxType(
  modelVariant: string | null | undefined,
  resolution: Resolution | null | undefined,
  durationSeconds: number | null | undefined,
  env: EnvLike = process.env,
): FreeGenerationType | null {
  if (!isWanFreeOnLtxEnabled(env)) return null;
  if (modelVariant !== WAN_FREE_ON_LTX_VARIANT) return null;
  if (!resolution || !WAN_FREE_ON_LTX_RESOLUTIONS.has(resolution)) return null;
  if (
    typeof durationSeconds !== 'number' ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0 ||
    durationSeconds > WAN_FREE_ON_LTX_MAX_SECONDS
  ) {
    return null;
  }
  return FreeGenerationType.COMFYDEPLOY_WAN;
}

@Injectable()
export class CreditsService {
  private readonly logger = new Logger(CreditsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly plansService: PlansService,
    // opcional: as specs antigas montam o serviço só com prisma e planos; sem ele a chave é lida do process.env
    @Optional() private readonly configService?: ConfigService,
  ) {}

  async getBalance(userId: string): Promise<CreditBalanceResponseDto> {
    const [balance, freeGens] = await Promise.all([
      this.prisma.creditBalance.findUnique({ where: { userId } }),
      this.prisma.userFreeGeneration.findMany({ where: { userId } }),
    ]);

    // Com a trava do pré-pago ligada, o saldo não mostra grátis que a geração recusaria.
    const lockedFreeGens =
      freeGens.some((fg) => fg.remaining > 0) && (await this.isLockedByExpiredPrepaid(userId));
    let freeGenerations = { ...EMPTY_FREE_GENERATIONS };
    if (!lockedFreeGens) {
      for (const fg of freeGens) {
        freeGenerations[fg.type] = fg.remaining;
      }
      // TKT-496: as grátis do Veo antigo (provedor desligado) valem no Veo 3 Fast e aparecem somadas nele
      freeGenerations = foldVeoLegacyFree(freeGenerations);
    }

    if (!balance) {
      return {
        planCreditsRemaining: 0,
        bonusCreditsRemaining: 0,
        totalCreditsAvailable: 0,
        planCreditsUsed: 0,
        freeGenerations,
        periodStart: null,
        periodEnd: null,
      };
    }

    return {
      planCreditsRemaining: balance.planCreditsRemaining,
      bonusCreditsRemaining: balance.bonusCreditsRemaining,
      totalCreditsAvailable:
        balance.planCreditsRemaining + balance.bonusCreditsRemaining,
      planCreditsUsed: balance.planCreditsUsed,
      freeGenerations,
      periodStart: balance.periodStart,
      periodEnd: balance.periodEnd,
    };
  }

  async getTransactions(
    userId: string,
    pagination: PaginationDto,
  ): Promise<PaginatedResponseDto<CreditTransactionResponseDto>> {
    const [transactions, total] = await Promise.all([
      this.prisma.creditTransaction.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
      }),
      this.prisma.creditTransaction.count({
        where: { userId },
      }),
    ]);

    const data: CreditTransactionResponseDto[] = transactions.map((tx) => ({
      id: tx.id,
      type: tx.type,
      amount: tx.amount,
      source: tx.source,
      description: tx.description,
      generationId: tx.generationId,
      paymentId: tx.paymentId,
      createdAt: tx.createdAt,
    }));

    return new PaginatedResponseDto(
      data,
      total,
      pagination.page,
      pagination.limit,
    );
  }

  async getPackages() {
    return this.plansService.findAllPackages();
  }

  async estimateCost(
    userId: string,
    type: GenerationType,
    resolution: Resolution,
    durationSeconds?: number,
    hasAudio: boolean = false,
    sampleCount: number = 1,
    modelVariant?: string,
    freeGenerationTypeOverride?: FreeGenerationType,
    hasVideoInput: boolean = false,
    model?: string,
    referenceVideoSeconds: number = 0,
  ): Promise<EstimateCostResponseDto> {
    // Com `model`, a variante vem do servidor e o `modelVariant` do cliente é só
    // conferido — a estimativa segue a mesma regra da cobrança (TKT-097).
    const resolvedVariant = model
      ? resolveModelVariant(model, modelVariant)
      : (modelVariant ?? null);
    // TKT-292: 4K no Unlocked/despir é cobrado como o 2K que o Seedream entrega (mesma regra da geração)
    const billedResolution = capSeedreamResolution(resolution, { modelVariant: resolvedVariant });

    const creditsRequired = await this.plansService.calculateGenerationCost(
      type,
      billedResolution,
      durationSeconds,
      hasAudio,
      sampleCount,
      resolvedVariant,
      hasVideoInput,
      referenceVideoSeconds,
    );

    const balance = await this.getBalance(userId);
    let freeGenerationType =
      freeGenerationTypeOverride ??
      resolveFreeGenerationType(type, resolvedVariant);
    // TKT-382: a grátis do Wan (modelo desligado) vale no LTX Spicy curto; mesma regra da geração.
    if (
      !freeGenerationTypeOverride &&
      freeGenerationType === null &&
      type === GenerationType.IMAGE_TO_VIDEO
    ) {
      const wanType = wanFreeOnLtxType(resolvedVariant, resolution, durationSeconds);
      if (wanType && balance.freeGenerations[wanType] > 0) {
        freeGenerationType = wanType;
      }
    }

    // C4 (29/11): pedido acima do teto da grátis do modelo aparece com o preço em créditos (mesma regra da geração)
    let freeGenCapExceeded = false;
    let freeGenCap: { maxResolution: string | null; maxSeconds: number | null } | null = null;
    if (
      freeGenerationType !== null &&
      !freeGenWithinCap(freeGenerationType, resolvedVariant, {
        resolution: billedResolution,
        durationSeconds,
        sampleCount,
        hasVideoInput,
      })
    ) {
      // a conta tinha grátis deste tipo, mas o pedido passou do teto: a tela explica por que cobra (site lib/free-gen-cap.ts)
      if (balance.freeGenerations[freeGenerationType] > 0) {
        freeGenCapExceeded = true;
        freeGenCap = freeGenCapSummary(freeGenerationType);
      }
      freeGenerationType = null;
    }

    const freeGenerationsRemainingForType = freeGenerationType
      ? balance.freeGenerations[freeGenerationType]
      : 0;
    const canUseFreeGeneration =
      freeGenerationType !== null &&
      freeGenerationsRemainingForType > 0 &&
      !(await this.isLockedByExpiredPrepaid(userId));

    return {
      creditsRequired,
      hasSufficientBalance:
        canUseFreeGeneration ||
        balance.totalCreditsAvailable >= creditsRequired,
      canUseFreeGeneration,
      freeGenerationType,
      freeGenerationsRemainingForType,
      // C4: aditivo; a tela pode dizer "Grátis até {n} s" (Motion Control antes do upload). null = sem teto de duração
      freeGenerationMaxSeconds:
        canUseFreeGeneration && freeGenerationType ? freeGenCapMaxSeconds(freeGenerationType) : null,
      freeGenCapExceeded,
      freeGenCap,
    };
  }

  async addBonusCredits(
    userId: string,
    amount: number,
    description: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.creditBalance.upsert({
        where: { userId },
        create: {
          userId,
          bonusCreditsRemaining: amount,
          planCreditsRemaining: 0,
          planCreditsUsed: 0,
        },
        update: {
          bonusCreditsRemaining: { increment: amount },
        },
      });

      await tx.creditTransaction.create({
        data: {
          userId,
          type: CreditTransactionType.REFERRAL_BONUS,
          amount,
          source: 'bonus',
          description,
        },
      });
    });
  }

  async debit(
    userId: string,
    amount: number,
    type: CreditTransactionType,
    generationId?: string,
    description?: string,
  ): Promise<void> {
    // todo débito é um número finito e não negativo (TKT-048)
    if (!Number.isFinite(amount) || amount < 0) {
      throw new BadRequestException({
        code: 'INVALID_CREDIT_AMOUNT',
        message: 'Valor de débito inválido.',
        statusCode: 400,
      });
    }

    await this.prisma.$transaction(async (tx) => {
      // Use SELECT FOR UPDATE to prevent race conditions on concurrent debits
      const [balance] = await tx.$queryRawUnsafe<any[]>(
        `SELECT * FROM "credit_balances" WHERE "user_id" = $1 FOR UPDATE`,
        userId,
      );

      if (!balance) {
        throw new NotFoundException('Saldo de créditos não encontrado');
      }

      const totalAvailable =
        balance.plan_credits_remaining + balance.bonus_credits_remaining;

      if (totalAvailable < amount) {
        throw new BadRequestException({
          code: 'INSUFFICIENT_CREDITS',
          message: `Créditos insuficientes. Necessário: ${amount}, disponível: ${totalAvailable}.`,
          statusCode: 402,
        });
      }

      // Debit plan credits first, then bonus
      let remainingDebit = amount;
      let planDebit = 0;
      let bonusDebit = 0;

      if (balance.plan_credits_remaining >= remainingDebit) {
        planDebit = remainingDebit;
        remainingDebit = 0;
      } else {
        planDebit = balance.plan_credits_remaining;
        remainingDebit -= planDebit;
        bonusDebit = remainingDebit;
      }

      await tx.creditBalance.update({
        where: { userId },
        data: {
          planCreditsRemaining: balance.plan_credits_remaining - planDebit,
          bonusCreditsRemaining: balance.bonus_credits_remaining - bonusDebit,
          planCreditsUsed: balance.plan_credits_used + planDebit,
        },
      });

      // Create transaction record(s)
      if (planDebit > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type,
            amount: -planDebit,
            source: 'plan',
            description: description || `Débito de ${planDebit} créditos do plano`,
            generationId,
          },
        });
      }

      if (bonusDebit > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type,
            amount: -bonusDebit,
            source: 'bonus',
            description: description || `Débito de ${bonusDebit} créditos bônus`,
            generationId,
          },
        });
      }
    });
  }

  /**
   * Estorna os créditos de uma geração que falhou.
   *
   * Só devolve o que foi debitado para ESTA geração (GENERATION_DEBIT) e ainda
   * não devolvido (GENERATION_REFUND): sem débito não há o que estornar e um
   * segundo estorno é no-op (TKT-096 / TKT-111). Antes, "sem débito" creditava
   * o valor inteiro em bônus — crédito do nada para gerações órfãs. `amount`
   * (creditsConsumed) é o teto: o estorno nunca passa dele nem do debitado.
   *
   * Devolve os créditos estornados (0 = nada a devolver). Com `VOS_LEDGER_GUARDS=on`
   * o razão é lido depois da trava do saldo (`refundUnderLock`, TKT-733).
   */
  async refund(
    userId: string,
    amount: number,
    generationId: string,
  ): Promise<number> {
    if (ledgerGuardsOn(this.configService)) {
      return this.prisma.$transaction((tx) =>
        this.refundUnderLock(tx, userId, amount, generationId),
      );
    }
    let refundedCredits = 0;
    await this.prisma.$transaction(async (tx) => {
      const ledger = await tx.creditTransaction.findMany({
        where: {
          generationId,
          type: {
            in: [
              CreditTransactionType.GENERATION_DEBIT,
              CreditTransactionType.GENERATION_REFUND,
            ],
          },
        },
        orderBy: { createdAt: 'asc' },
      });

      const refundable = computeRefundable(ledger, amount);
      if (!refundable) {
        this.logger.warn(
          `Estorno ignorado: geração ${generationId} não tem débito registrado (nada a devolver)`,
        );
        return;
      }
      const { plan: planRefund, bonus: bonusRefund } = refundable;
      if (planRefund + bonusRefund === 0) {
        this.logger.warn(
          `Estorno ignorado: geração ${generationId} já foi estornada`,
        );
        return;
      }

      // Use SELECT FOR UPDATE to prevent race conditions on concurrent refunds
      const [balance] = await tx.$queryRawUnsafe<any[]>(
        `SELECT * FROM "credit_balances" WHERE "user_id" = $1 FOR UPDATE`,
        userId,
      );

      if (!balance) {
        throw new NotFoundException('Saldo de créditos não encontrado');
      }

      await tx.creditBalance.update({
        where: { userId },
        data: {
          planCreditsRemaining: balance.plan_credits_remaining + planRefund,
          bonusCreditsRemaining: balance.bonus_credits_remaining + bonusRefund,
          planCreditsUsed: balance.plan_credits_used - planRefund,
        },
      });

      if (planRefund > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.GENERATION_REFUND,
            amount: planRefund,
            source: 'plan',
            description: `Estorno de ${planRefund} créditos do plano`,
            generationId,
          },
        });
      }

      if (bonusRefund > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.GENERATION_REFUND,
            amount: bonusRefund,
            source: 'bonus',
            description: `Estorno de ${bonusRefund} créditos bônus`,
            generationId,
          },
        });
      }
      refundedCredits = planRefund + bonusRefund;
    });
    return refundedCredits;
  }

  /**
   * Estorno da geração com a trava ANTES da leitura do razão (TKT-733, A2), dentro de uma transação já aberta: o
   * vigia de presas usa para gravar FAILED e estornar de uma vez. Dois estornos concorrentes da mesma geração ficam em
   * fila na trava do saldo e o segundo lê o razão já com o primeiro: vira no-op. Mesmas regras do `refund` (só o
   * debitado e ainda não devolvido, `amount` como teto). Devolve os créditos estornados.
   */
  async refundUnderLock(
    tx: Prisma.TransactionClient,
    userId: string,
    amount: number,
    generationId: string,
    descriptionSuffix = '',
  ): Promise<number> {
    const balance = await this.lockBalanceRow(tx, userId);
    const ledger = await tx.creditTransaction.findMany({
      where: {
        generationId,
        type: {
          in: [
            CreditTransactionType.GENERATION_DEBIT,
            CreditTransactionType.GENERATION_REFUND,
          ],
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    const refundable = computeRefundable(ledger, amount);
    if (!refundable) {
      this.logger.warn(
        `Estorno ignorado: geração ${generationId} não tem débito registrado (nada a devolver)`,
      );
      return 0;
    }
    const { plan: planRefund, bonus: bonusRefund } = refundable;
    if (planRefund + bonusRefund === 0) {
      this.logger.warn(`Estorno ignorado: geração ${generationId} já foi estornada`);
      return 0;
    }
    if (!balance) {
      throw new NotFoundException('Saldo de créditos não encontrado');
    }

    // a linha está travada nesta transação: soma no banco, sem depender de valor lido antes (TKT-174)
    await tx.creditBalance.update({
      where: { userId },
      data: {
        planCreditsRemaining: { increment: planRefund },
        bonusCreditsRemaining: { increment: bonusRefund },
        planCreditsUsed: { decrement: planRefund },
      },
    });
    if (planRefund > 0) {
      await tx.creditTransaction.create({
        data: {
          userId,
          type: CreditTransactionType.GENERATION_REFUND,
          amount: planRefund,
          source: 'plan',
          description: `Estorno de ${planRefund} créditos do plano${descriptionSuffix}`,
          generationId,
        },
      });
    }
    if (bonusRefund > 0) {
      await tx.creditTransaction.create({
        data: {
          userId,
          type: CreditTransactionType.GENERATION_REFUND,
          amount: bonusRefund,
          source: 'bonus',
          description: `Estorno de ${bonusRefund} créditos bônus${descriptionSuffix}`,
          generationId,
        },
      });
    }
    return planRefund + bonusRefund;
  }

  /** A mesma trava do saldo usada em todo este serviço (SELECT ... FOR UPDATE), só para os caminhos com guarda. */
  private async lockBalanceRow(
    tx: Prisma.TransactionClient,
    userId: string,
  ): Promise<{
    plan_credits_remaining: number;
    bonus_credits_remaining: number;
    plan_credits_used: number;
  } | null> {
    const [balance] = await tx.$queryRawUnsafe<any[]>(
      `SELECT * FROM "credit_balances" WHERE "user_id" = $1 FOR UPDATE`,
      userId,
    );
    return balance ?? null;
  }

  /**
   * Reconciles the credits charged for a generation after the real cost is known.
   * Used by the HeyGen avatar-video webhook: the upfront debit is an estimate
   * based on script length, and the webhook reports the actual video duration.
   *
   *  - Positive deltaCredits → user was overcharged → refund (mirrors plan/bonus
   *    proportions of the original debits).
   *  - Negative deltaCredits → user was undercharged → debit the difference,
   *    capped at the user's current balance (we don't model negative balances —
   *    a tiny under-recovery is preferable to blocking the generation).
   */
  async adjustGenerationCost(
    userId: string,
    generationId: string,
    deltaCredits: number,
    description: string,
  ): Promise<void> {
    if (deltaCredits === 0) return;

    await this.prisma.$transaction(async (tx) => {
      const [balance] = await tx.$queryRawUnsafe<any[]>(
        `SELECT * FROM "credit_balances" WHERE "user_id" = $1 FOR UPDATE`,
        userId,
      );
      if (!balance) {
        throw new NotFoundException('Saldo de créditos não encontrado');
      }

      if (deltaCredits > 0) {
        // Refund the diff. Mirror the source proportions of what is still
        // refundable (debited minus already refunded). No debit → nothing to
        // refund: never credit bonus out of thin air (TKT-096/111).
        const ledger = await tx.creditTransaction.findMany({
          where: {
            generationId,
            type: {
              in: [
                CreditTransactionType.GENERATION_DEBIT,
                CreditTransactionType.GENERATION_REFUND,
              ],
            },
          },
        });
        const available = computeRefundable(ledger, Number.MAX_SAFE_INTEGER);
        const availableTotal = available ? available.plan + available.bonus : 0;
        const allowed = Math.min(deltaCredits, availableTotal);
        if (!available || allowed <= 0) {
          this.logger.warn(
            `Ajuste de ${deltaCredits} créditos na geração ${generationId} ignorado: nada debitado a devolver`,
          );
          return;
        }
        const planRefund = Math.round((available.plan / availableTotal) * allowed);
        const bonusRefund = allowed - planRefund;

        await tx.creditBalance.update({
          where: { userId },
          data: {
            planCreditsRemaining: balance.plan_credits_remaining + planRefund,
            bonusCreditsRemaining: balance.bonus_credits_remaining + bonusRefund,
            planCreditsUsed: Math.max(0, balance.plan_credits_used - planRefund),
          },
        });

        if (planRefund > 0) {
          await tx.creditTransaction.create({
            data: {
              userId,
              type: CreditTransactionType.GENERATION_REFUND,
              amount: planRefund,
              source: 'plan',
              description,
              generationId,
            },
          });
        }
        if (bonusRefund > 0) {
          await tx.creditTransaction.create({
            data: {
              userId,
              type: CreditTransactionType.GENERATION_REFUND,
              amount: bonusRefund,
              source: 'bonus',
              description,
              generationId,
            },
          });
        }
        return;
      }

      // deltaCredits < 0 — we need to debit more. Cap at current balance.
      const shortfall = Math.abs(deltaCredits);
      const totalAvailable =
        balance.plan_credits_remaining + balance.bonus_credits_remaining;
      const toDebit = Math.min(shortfall, totalAvailable);
      if (toDebit <= 0) return;

      let planDebit = 0;
      let bonusDebit = 0;
      if (balance.plan_credits_remaining >= toDebit) {
        planDebit = toDebit;
      } else {
        planDebit = balance.plan_credits_remaining;
        bonusDebit = toDebit - planDebit;
      }

      await tx.creditBalance.update({
        where: { userId },
        data: {
          planCreditsRemaining: balance.plan_credits_remaining - planDebit,
          bonusCreditsRemaining: balance.bonus_credits_remaining - bonusDebit,
          planCreditsUsed: balance.plan_credits_used + planDebit,
        },
      });

      if (planDebit > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.GENERATION_DEBIT,
            amount: -planDebit,
            source: 'plan',
            description,
            generationId,
          },
        });
      }
      if (bonusDebit > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.GENERATION_DEBIT,
            amount: -bonusDebit,
            source: 'bonus',
            description,
            generationId,
          },
        });
      }
    });
  }

  /**
   * Debit credits for avatar training. Symmetric to debit() but the resulting
   * transactions link to userAvatarId instead of generationId, with type
   * AVATAR_TRAINING_DEBIT so it shows up separately in the user's history.
   */
  async debitForAvatar(
    userId: string,
    amount: number,
    userAvatarId: string,
    description?: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const [balance] = await tx.$queryRawUnsafe<any[]>(
        `SELECT * FROM "credit_balances" WHERE "user_id" = $1 FOR UPDATE`,
        userId,
      );

      if (!balance) {
        throw new NotFoundException('Saldo de créditos não encontrado');
      }

      const totalAvailable =
        balance.plan_credits_remaining + balance.bonus_credits_remaining;

      if (totalAvailable < amount) {
        throw new BadRequestException({
          code: 'INSUFFICIENT_CREDITS',
          message: `Créditos insuficientes. Necessário: ${amount}, disponível: ${totalAvailable}.`,
          statusCode: 402,
        });
      }

      let remainingDebit = amount;
      let planDebit = 0;
      let bonusDebit = 0;

      if (balance.plan_credits_remaining >= remainingDebit) {
        planDebit = remainingDebit;
        remainingDebit = 0;
      } else {
        planDebit = balance.plan_credits_remaining;
        remainingDebit -= planDebit;
        bonusDebit = remainingDebit;
      }

      await tx.creditBalance.update({
        where: { userId },
        data: {
          planCreditsRemaining: balance.plan_credits_remaining - planDebit,
          bonusCreditsRemaining: balance.bonus_credits_remaining - bonusDebit,
          planCreditsUsed: balance.plan_credits_used + planDebit,
        },
      });

      if (planDebit > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.AVATAR_TRAINING_DEBIT,
            amount: -planDebit,
            source: 'plan',
            description: description || `Treinamento de avatar — ${planDebit} créditos do plano`,
            userAvatarId,
          },
        });
      }

      if (bonusDebit > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.AVATAR_TRAINING_DEBIT,
            amount: -bonusDebit,
            source: 'bonus',
            description: description || `Treinamento de avatar — ${bonusDebit} créditos bônus`,
            userAvatarId,
          },
        });
      }
    });
  }

  /**
   * Refund credits for a failed avatar training. Looks up the original
   * AVATAR_TRAINING_DEBIT transactions for the avatar and reverses them
   * to the same buckets (plan/bonus). If no debit found, falls back to bonus.
   */
  async refundForAvatar(
    userId: string,
    userAvatarId: string,
    amount: number,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // Mesma regra do estorno de geração: só devolve o que foi debitado para
      // este avatar e ainda não foi devolvido. O webhook da HeyGen e o cron de
      // avatares presos podiam estornar o mesmo treino duas vezes, e sem débito
      // o valor virava bônus (TKT-111).
      const ledger = await tx.creditTransaction.findMany({
        where: {
          userAvatarId,
          type: {
            in: [
              CreditTransactionType.AVATAR_TRAINING_DEBIT,
              CreditTransactionType.AVATAR_TRAINING_REFUND,
            ],
          },
        },
        orderBy: { createdAt: 'asc' },
      });
      const refundable = computeRefundable(ledger, amount, {
        debit: CreditTransactionType.AVATAR_TRAINING_DEBIT,
        refund: CreditTransactionType.AVATAR_TRAINING_REFUND,
      });
      if (!refundable || refundable.plan + refundable.bonus === 0) {
        this.logger.warn(
          `Estorno de avatar ${userAvatarId} ignorado: ${refundable ? 'já estornado' : 'sem débito registrado'}`,
        );
        return;
      }
      const { plan: planRefund, bonus: bonusRefund } = refundable;

      const [balance] = await tx.$queryRawUnsafe<any[]>(
        `SELECT * FROM "credit_balances" WHERE "user_id" = $1 FOR UPDATE`,
        userId,
      );

      if (!balance) {
        throw new NotFoundException('Saldo de créditos não encontrado');
      }

      await tx.creditBalance.update({
        where: { userId },
        data: {
          planCreditsRemaining: balance.plan_credits_remaining + planRefund,
          bonusCreditsRemaining: balance.bonus_credits_remaining + bonusRefund,
          planCreditsUsed: balance.plan_credits_used - planRefund,
        },
      });

      if (planRefund > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.AVATAR_TRAINING_REFUND,
            amount: planRefund,
            source: 'plan',
            description: `Estorno de treinamento de avatar — ${planRefund} créditos do plano`,
            userAvatarId,
          },
        });
      }

      if (bonusRefund > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.AVATAR_TRAINING_REFUND,
            amount: bonusRefund,
            source: 'bonus',
            description: `Estorno de treinamento de avatar — ${bonusRefund} créditos bônus`,
            userAvatarId,
          },
        });
      }
    });
  }

  async hasFreeGeneration(
    userId: string,
    type: FreeGenerationType,
  ): Promise<boolean> {
    const sources = freeGenerationSources(type);
    if (sources.length > 1) {
      // TKT-496: o Veo 3 Fast também é pago pelas grátis do Veo antigo (mesma ordem do consumeFreeGeneration)
      const rows = await this.prisma.userFreeGeneration.findMany({
        where: { userId, type: { in: [...sources] }, remaining: { gt: 0 } },
        select: { remaining: true },
      });
      if (rows.length === 0) return false;
      return !(await this.isLockedByExpiredPrepaid(userId));
    }
    const row = await this.prisma.userFreeGeneration.findUnique({
      where: { userId_type: { userId, type } },
      select: { remaining: true },
    });
    if ((row?.remaining ?? 0) <= 0) return false;
    return !(await this.isLockedByExpiredPrepaid(userId));
  }

  /**
   * Trava do pré-pago vencido (env PREPAID_LOCK_ON_EXPIRY=on, padrão DESLIGADO): quem
   * deixou o acesso de 30 dias vencer não usa geração grátis e cai no INSUFFICIENT_CREDITS,
   * que o site já trata abrindo os planos. Créditos de pacote/bônus seguem valendo. Ligada,
   * ela também corta o bundle de grátis do Pack/isca (pago), que não tem origem gravada.
   */
  async isLockedByExpiredPrepaid(userId: string, now: Date = new Date()): Promise<boolean> {
    if (!isPrepaidLockOnExpiryEnabled()) return false;
    const active = await this.prisma.subscription.findFirst({
      where: { userId, status: 'ACTIVE' },
      select: { id: true },
    });
    if (active) return false;
    const latest = await this.prisma.subscription.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: {
        status: true,
        currentPeriodEnd: true,
        updatedAt: true,
        plan: { select: { slug: true } },
      },
    });
    return isExpiredPrepaidLock(latest, false, now);
  }

  async consumeFreeGeneration(
    userId: string,
    generationId: string,
    type: FreeGenerationType,
  ): Promise<void> {
    // TKT-496: VEO_FAST tenta a própria grátis e depois as do Veo antigo; os outros tipos só a própria. O tipo gravado
    // na geração é o que pagou de fato, para o estorno (refundFreeGeneration) devolver à mesma linha.
    const sources = freeGenerationSources(type);
    await this.prisma.$transaction(async (tx) => {
      let consumedType: FreeGenerationType | null = null;
      for (const source of sources) {
        // Atomic decrement with guard: only succeeds if remaining > 0
        const updated = await tx.$executeRaw`
          UPDATE "user_free_generations"
          SET "remaining" = "remaining" - 1,
              "updated_at" = NOW()
          WHERE "user_id" = ${userId}
            AND "type"::text = ${source}
            AND "remaining" > 0
        `;
        if (updated > 0) {
          consumedType = source;
          break;
        }
      }

      if (consumedType === null) {
        throw new BadRequestException({
          code: 'NO_FREE_GENERATIONS',
          message: `Nenhuma geração gratuita de ${type} disponível.`,
        });
      }

      await tx.generation.update({
        where: { id: generationId },
        data: {
          usedFreeGeneration: true,
          usedFreeGenerationType: consumedType,
        },
      });
    });
  }

  async refundFreeGeneration(
    userId: string,
    generationId: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const generation = await tx.generation.findUnique({
        where: { id: generationId },
        select: { usedFreeGenerationType: true, usedFreeGeneration: true },
      });

      if (!generation || !generation.usedFreeGenerationType) return;

      const type = generation.usedFreeGenerationType;

      await tx.userFreeGeneration.upsert({
        where: { userId_type: { userId, type } },
        create: { userId, type, remaining: 1 },
        update: { remaining: { increment: 1 } },
      });

      await tx.generation.update({
        where: { id: generationId },
        data: {
          usedFreeGeneration: false,
          usedFreeGenerationType: null,
        },
      });
    });
  }

  async grantFreeGeneration(
    userId: string,
    type: FreeGenerationType,
    amount: number,
  ): Promise<void> {
    if (amount === 0) return;
    await this.prisma.userFreeGeneration.upsert({
      where: { userId_type: { userId, type } },
      create: { userId, type, remaining: Math.max(0, amount) },
      update: { remaining: { increment: amount } },
    });
  }

  async partialRefund(
    userId: string,
    refundAmount: number,
    generationId: string,
    description?: string,
  ): Promise<void> {
    if (refundAmount <= 0) return;
    if (ledgerGuardsOn(this.configService)) {
      await this.prisma.$transaction((tx) =>
        this.partialRefundUnderLock(tx, userId, refundAmount, generationId, description),
      );
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      const debitTransactions = await tx.creditTransaction.findMany({
        where: {
          generationId,
          type: CreditTransactionType.GENERATION_DEBIT,
        },
        orderBy: { createdAt: 'asc' },
      });

      let planRefund = 0;
      let bonusRefund = 0;

      if (debitTransactions.length > 0) {
        const totalDebited = debitTransactions.reduce(
          (sum, d) => sum + Math.abs(d.amount),
          0,
        );
        const planDebited = debitTransactions
          .filter((d) => d.source === 'plan')
          .reduce((sum, d) => sum + Math.abs(d.amount), 0);
        const bonusDebited = totalDebited - planDebited;

        // Distribute refund proportionally based on original debit ratio
        planRefund = Math.round((planDebited / totalDebited) * refundAmount);
        bonusRefund = refundAmount - planRefund;

        // Ensure we don't refund more than was debited from each source
        if (planRefund > planDebited) {
          planRefund = planDebited;
          bonusRefund = refundAmount - planRefund;
        }
        if (bonusRefund > bonusDebited) {
          bonusRefund = bonusDebited;
          planRefund = refundAmount - bonusRefund;
        }
      } else {
        bonusRefund = refundAmount;
      }

      // Use SELECT FOR UPDATE to prevent race conditions on concurrent partial refunds
      const [balance] = await tx.$queryRawUnsafe<any[]>(
        `SELECT * FROM "credit_balances" WHERE "user_id" = $1 FOR UPDATE`,
        userId,
      );

      if (!balance) {
        throw new NotFoundException('Saldo de créditos não encontrado');
      }

      await tx.creditBalance.update({
        where: { userId },
        data: {
          planCreditsRemaining: balance.plan_credits_remaining + planRefund,
          bonusCreditsRemaining: balance.bonus_credits_remaining + bonusRefund,
          planCreditsUsed: balance.plan_credits_used - planRefund,
        },
      });

      const refundDesc =
        description || `Estorno parcial de ${refundAmount} créditos`;

      if (planRefund > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.GENERATION_REFUND,
            amount: planRefund,
            source: 'plan',
            description: refundDesc,
            generationId,
          },
        });
      }

      if (bonusRefund > 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.GENERATION_REFUND,
            amount: bonusRefund,
            source: 'bonus',
            description: refundDesc,
            generationId,
          },
        });
      }
    });
  }

  /**
   * `partialRefund` com `VOS_LEDGER_GUARDS=on` (TKT-733, A10): trava o saldo, lê o razão e devolve no máximo o que
   * resta do débito (`computeRefundable`), na proporção plano/bônus do que resta. Sem débito, nada (antes virava bônus
   * do nada, o mesmo defeito do TKT-096).
   */
  private async partialRefundUnderLock(
    tx: Prisma.TransactionClient,
    userId: string,
    refundAmount: number,
    generationId: string,
    description?: string,
  ): Promise<void> {
    const balance = await this.lockBalanceRow(tx, userId);
    const ledger = await tx.creditTransaction.findMany({
      where: {
        generationId,
        type: {
          in: [
            CreditTransactionType.GENERATION_DEBIT,
            CreditTransactionType.GENERATION_REFUND,
          ],
        },
      },
    });
    const available = computeRefundable(ledger, Number.MAX_SAFE_INTEGER);
    const availableTotal = available ? available.plan + available.bonus : 0;
    const allowed = Math.min(Math.floor(refundAmount), availableTotal);
    if (!available || allowed <= 0) {
      this.logger.warn(
        `Estorno parcial de ${refundAmount} créditos na geração ${generationId} ignorado: nada debitado a devolver`,
      );
      return;
    }
    if (!balance) {
      throw new NotFoundException('Saldo de créditos não encontrado');
    }
    const planRefund = Math.round((available.plan / availableTotal) * allowed);
    const bonusRefund = allowed - planRefund;

    await tx.creditBalance.update({
      where: { userId },
      data: {
        planCreditsRemaining: { increment: planRefund },
        bonusCreditsRemaining: { increment: bonusRefund },
        planCreditsUsed: { decrement: planRefund },
      },
    });
    const refundDesc = description || `Estorno parcial de ${allowed} créditos`;
    if (planRefund > 0) {
      await tx.creditTransaction.create({
        data: {
          userId,
          type: CreditTransactionType.GENERATION_REFUND,
          amount: planRefund,
          source: 'plan',
          description: refundDesc,
          generationId,
        },
      });
    }
    if (bonusRefund > 0) {
      await tx.creditTransaction.create({
        data: {
          userId,
          type: CreditTransactionType.GENERATION_REFUND,
          amount: bonusRefund,
          source: 'bonus',
          description: refundDesc,
          generationId,
        },
      });
    }
  }
}
