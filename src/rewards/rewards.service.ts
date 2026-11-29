import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CreditTransactionType, FreeGenerationType, SubscriptionStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  currentWeekWednesdayKey,
  currentWindowClosesAt,
  currentWindowOpensAt,
  isWednesdayInBrt,
  nextWindowOpensAt,
} from './week-key.util';
import { resolveWeeklyReward, type WeeklyReward, type WeeklyRewardKind } from './weekly-reward';
import {
  resolveWeeklyEligibility,
  weeklyEligibilityRules,
  type WeeklyEligibility,
  type WeeklyEligibilityRules,
  type WeeklyIneligibleReason,
} from './weekly-eligibility';
import { liveFreeGenerationType } from '../pending-grants/bundle-live-types';
import { subscriptionCountsAsPaid } from '../subscriptions/courtesy-period';

const LEGACY_REWARD_TYPE: FreeGenerationType = FreeGenerationType.THEAIMODELAB_FAST;

/** Nome do plano no texto do piso quando o banco não responde (Starter = 4.000 cr, o piso de produção). */
const WEEKLY_MIN_PLAN_NAME_FALLBACK = 'Starter';
const WEEKLY_MIN_PLAN_NAME_TTL_MS = 10 * 60 * 1000;

export interface WeeklyClaimStatus {
  canClaim: boolean;
  alreadyClaimedThisWeek: boolean;
  isPaying: boolean;
  /**
   * C5/C19: o plano dá direito ao bônus de quarta. Separado de isPaying (quem paga continua assinante na tela).
   * isPaying && !weeklyEligible = o site esconde a pílula ou mostra "a partir do {weeklyMinPlanName}", sem coroa e
   * sem contagem. Sem as envs novas, igual a isPaying.
   */
  weeklyEligible: boolean;
  /** Plano mínimo do bônus quando o piso (WEEKLY_CLAIM_MIN_PLAN_CREDITS) está ligado; null sem piso. */
  weeklyMinPlanName: string | null;
  /** C19: o plano está fora do bônus (WEEKLY_CLAIM_EXCLUDE_PLANS): o site esconde pílula, cartão e modal. */
  excludedByPlan: boolean;
  /** Assinante de antes da regra que ainda recebe: até esta data (fim do período pago); null quando não se aplica. */
  grandfatheredUntil: string | null;
  /**
   * Nomes que o site no ar lê (web #81, lib/pilula-unica.ts): eligible = weeklyEligible e ineligibleReason = o motivo
   * (not_subscriber, plan_below_minimum, plan_excluded). Mesmos valores dos campos acima, só o nome muda.
   */
  eligible: boolean;
  ineligibleReason: WeeklyIneligibleReason | null;
  amount: number;
  /** 'credits' = créditos de bônus que valem em qualquer modelo; 'free_generations' = bônus antigo (THEAIMODELAB_FAST) */
  rewardKind: WeeklyRewardKind;
  weekKey: string;
  isWindowOpen: boolean;
  windowOpensAt: string;
  windowClosesAt: string;
  nextWindowOpensAt: string;
}

@Injectable()
export class RewardsService {
  private readonly logger = new Logger(RewardsService.name);
  private warnedMissingMinCutoff = false;
  private warnedMissingExcludeCutoff = false;
  private minPlanNameCache: { min: number; name: string; at: number } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  /** Lida a cada chamada: trocar `WEEKLY_CLAIM_CREDITS` vale no próximo reinício, sem deploy de código. */
  private reward(): WeeklyReward {
    return resolveWeeklyReward(this.config.get<string>('WEEKLY_CLAIM_CREDITS'));
  }

  async getWeeklyClaimStatus(userId: string): Promise<WeeklyClaimStatus> {
    const now = new Date();
    const weekKey = currentWeekWednesdayKey(now);
    const windowOpen = isWednesdayInBrt(now);
    const reward = this.reward();

    const [{ isPaying, eligibility, rules }, existing] = await Promise.all([
      this.weeklyEligibility(userId, now),
      this.prisma.weeklyClaim.findUnique({
        where: { userId_weekKey: { userId, weekKey } },
      }),
    ]);

    const alreadyClaimed = !!existing;
    const canClaim = isPaying && eligibility.weeklyEligible && windowOpen && !alreadyClaimed;

    return {
      canClaim,
      alreadyClaimedThisWeek: alreadyClaimed,
      isPaying,
      weeklyEligible: eligibility.weeklyEligible,
      weeklyMinPlanName: await this.weeklyMinPlanName(rules),
      excludedByPlan: eligibility.excludedByPlan,
      grandfatheredUntil: eligibility.grandfatheredUntil,
      eligible: eligibility.weeklyEligible,
      ineligibleReason: eligibility.reason,
      amount: reward.amount,
      rewardKind: reward.kind,
      weekKey,
      isWindowOpen: windowOpen,
      windowOpensAt: currentWindowOpensAt(now).toISOString(),
      windowClosesAt: currentWindowClosesAt(now).toISOString(),
      nextWindowOpensAt: nextWindowOpensAt(now).toISOString(),
    };
  }

  async claimWeekly(userId: string): Promise<WeeklyClaimStatus> {
    const now = new Date();
    const weekKey = currentWeekWednesdayKey(now);
    const reward = this.reward();

    if (!isWednesdayInBrt(now)) {
      throw new ForbiddenException(
        'O resgate só está disponível nas quartas-feiras (horário de Brasília).',
      );
    }

    const { isPaying, eligibility, rules } = await this.weeklyEligibility(userId, now);
    if (!isPaying) {
      throw new ForbiddenException(
        'O resgate semanal é exclusivo para assinantes pagantes.',
      );
    }
    if (eligibility.excludedByPlan) {
      throw new ForbiddenException({
        code: 'WEEKLY_CLAIM_PLAN_EXCLUDED',
        excludedByPlan: true,
        message: 'O bônus de quarta não faz parte do seu plano.',
      });
    }
    if (!eligibility.weeklyEligible) {
      const minPlanName = (await this.weeklyMinPlanName(rules)) ?? WEEKLY_MIN_PLAN_NAME_FALLBACK;
      throw new ForbiddenException({
        code: 'WEEKLY_CLAIM_PLAN_BELOW_MINIMUM',
        weeklyMinPlanName: minPlanName,
        message: `Bônus de quarta nos planos ${minPlanName} ou acima.`,
      });
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        // a linha da semana entra primeiro: o índice único (usuário, semana) barra o 2º resgate antes de qualquer crédito
        await tx.weeklyClaim.create({
          data: { userId, weekKey, amount: reward.amount },
        });

        if (reward.kind === 'credits') {
          // crédito de bônus: vale em qualquer modelo na hora e fica no extrato como WEEKLY_BONUS
          await tx.creditBalance.upsert({
            where: { userId },
            create: {
              userId,
              bonusCreditsRemaining: reward.amount,
              planCreditsRemaining: 0,
              planCreditsUsed: 0,
            },
            update: { bonusCreditsRemaining: { increment: reward.amount } },
          });
          await tx.creditTransaction.create({
            data: {
              userId,
              type: CreditTransactionType.WEEKLY_BONUS,
              amount: reward.amount,
              source: 'bonus',
              description: 'Bônus semanal de quarta-feira',
              metadata: { weekKey },
            },
          });
          return;
        }

        // bônus antigo (WEEKLY_CLAIM_CREDITS=0): NÃO acumula, o saldo é fixado na quantidade da semana.
        // C20: com PP_BUNDLE_LIVE_TYPES=on o THEAIMODELAB_FAST (Veo da Vertex, desligado) vira SEEDREAM_LITE. Esse tipo
        // também vem do Pack, então ali o saldo nunca DESCE: fica no maior entre o atual e a quantidade da semana.
        const rewardType = liveFreeGenerationType(LEGACY_REWARD_TYPE, {
          PP_BUNDLE_LIVE_TYPES: this.config.get<string>('PP_BUNDLE_LIVE_TYPES'),
        });
        if (rewardType === LEGACY_REWARD_TYPE) {
          await tx.userFreeGeneration.upsert({
            where: { userId_type: { userId, type: LEGACY_REWARD_TYPE } },
            create: { userId, type: LEGACY_REWARD_TYPE, remaining: reward.amount },
            update: { remaining: reward.amount },
          });
          return;
        }
        const current = await tx.userFreeGeneration.findUnique({
          where: { userId_type: { userId, type: rewardType } },
          select: { remaining: true },
        });
        await tx.userFreeGeneration.upsert({
          where: { userId_type: { userId, type: rewardType } },
          create: { userId, type: rewardType, remaining: reward.amount },
          update: { remaining: Math.max(current?.remaining ?? 0, reward.amount) },
        });
      });
    } catch (err: unknown) {
      const code = (err as { code?: string }).code;
      if (code === 'P2002') {
        throw new ConflictException('Você já resgatou seu bônus desta semana.');
      }
      throw err;
    }

    this.logger.log(
      `[WEEKLY_CLAIM] user=${userId} weekKey=${weekKey} kind=${reward.kind} amount=${reward.amount}`,
    );

    return this.getWeeklyClaimStatus(userId);
  }

  private async weeklyEligibility(
    userId: string,
    now: Date,
  ): Promise<{ isPaying: boolean; eligibility: WeeklyEligibility; rules: WeeklyEligibilityRules }> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('Usuário não encontrado');

    const sub = await this.prisma.subscription.findFirst({
      where: { userId, status: SubscriptionStatus.ACTIVE },
      orderBy: { createdAt: 'desc' },
      include: { plan: { select: { slug: true, creditsPerMonth: true, basePlanSlug: true } } },
    });

    // isPaying não muda com as regras novas (C5): quem paga continua assinante na tela.
    // C24 (a): com COURTESY_REQUIRE_PERIOD_END=on, cortesia (provider 'admin') vencida deixa de contar como pagante.
    const isPaying = subscriptionCountsAsPaid(sub, now, {
      COURTESY_REQUIRE_PERIOD_END: this.config.get<string>('COURTESY_REQUIRE_PERIOD_END'),
    });
    const rules = weeklyEligibilityRules({
      WEEKLY_CLAIM_MIN_PLAN_CREDITS: this.config.get<string>('WEEKLY_CLAIM_MIN_PLAN_CREDITS'),
      WEEKLY_CLAIM_GRANDFATHER_BEFORE: this.config.get<string>('WEEKLY_CLAIM_GRANDFATHER_BEFORE'),
      WEEKLY_CLAIM_EXCLUDE_PLANS: this.config.get<string>('WEEKLY_CLAIM_EXCLUDE_PLANS'),
      WEEKLY_CLAIM_EXCLUDE_FROM: this.config.get<string>('WEEKLY_CLAIM_EXCLUDE_FROM'),
    });
    this.warnMissingCutoffs(rules);
    return { isPaying, eligibility: resolveWeeklyEligibility(sub ?? null, rules, now), rules };
  }

  /** Regra ligada sem a data de corte = sem carência (quem já assina perde na hora): avisa no log uma vez. */
  private warnMissingCutoffs(rules: WeeklyEligibilityRules): void {
    if (rules.minPlanCredits !== null && !rules.grandfatherBefore && !this.warnedMissingMinCutoff) {
      this.warnedMissingMinCutoff = true;
      this.logger.warn(
        'Bônus de quarta: WEEKLY_CLAIM_MIN_PLAN_CREDITS ligado sem WEEKLY_CLAIM_GRANDFATHER_BEFORE; plano abaixo do piso perde o bônus já, sem carência.',
      );
    }
    if (rules.excludedPlans.length > 0 && !rules.excludeFrom && !this.warnedMissingExcludeCutoff) {
      this.warnedMissingExcludeCutoff = true;
      this.logger.warn(
        'Bônus de quarta: WEEKLY_CLAIM_EXCLUDE_PLANS ligado sem WEEKLY_CLAIM_EXCLUDE_FROM; quem já assina perde o bônus já, sem esperar a renovação.',
      );
    }
  }

  /**
   * Nome do plano mensal mais barato que passa no piso (ex.: Starter com 4.000); null sem piso. Cache de 10 min.
   * WEEKLY_CLAIM_MIN_PLAN_NAME fixa o nome sem ler o banco. A consulta NÃO filtra isActive: Starter, Basic e Business
   * estão isActive=false (só assinantes legados) e o filtro devolvia o 1º plano ATIVO acima do piso (Creator), e a
   * cliente do Ultra Basic lia "Creator ou acima" quando o Starter já qualifica.
   */
  private async weeklyMinPlanName(rules: WeeklyEligibilityRules): Promise<string | null> {
    const min = rules.minPlanCredits;
    if (min === null) return null;
    const fixed = (this.config.get<string>('WEEKLY_CLAIM_MIN_PLAN_NAME') ?? '').trim();
    if (fixed) return fixed;
    const cached = this.minPlanNameCache;
    if (cached && cached.min === min && Date.now() - cached.at < WEEKLY_MIN_PLAN_NAME_TTL_MS) return cached.name;
    try {
      const plan = await this.prisma.plan.findFirst({
        where: { creditsPerMonth: { gte: min }, slug: { not: 'free' }, basePlanSlug: null },
        orderBy: { creditsPerMonth: 'asc' },
        select: { name: true },
      });
      const name = plan?.name?.trim() || WEEKLY_MIN_PLAN_NAME_FALLBACK;
      this.minPlanNameCache = { min, name, at: Date.now() };
      return name;
    } catch (error) {
      this.logger.warn(`Bônus de quarta: nome do plano mínimo não lido (${(error as Error).message})`);
      return WEEKLY_MIN_PLAN_NAME_FALLBACK;
    }
  }
}
