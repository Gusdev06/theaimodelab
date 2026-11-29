/**
 * Quem pode resgatar o bônus de quarta (auditoria de brindes 29/11, C5 e C19, com os ajustes da verificação).
 *
 * Antes: qualquer assinatura ACTIVE fora do free. Regras novas, todas por env (ausentes = como hoje). Nenhuma mexe
 * em isPaying (quem paga continua vendo que é assinante); o status ganha weeklyEligible e excludedByPlan à parte.
 *
 * C5 · piso de créditos do plano
 *   - WEEKLY_CLAIM_MIN_PLAN_CREDITS: creditsPerMonth mínimo do plano. Produção: 4000 (corta só o Ultra Basic, 700 cr;
 *     Starter, Basic e acima têm margem positiva mesmo com as 5 quartas de dezembro).
 *   - WEEKLY_CLAIM_GRANDFATHER_BEFORE (ISO, a hora do deploy): abaixo do piso só resgata quem tem
 *     currentPeriodStart < essa data e currentPeriodEnd >= agora. A renovação move currentPeriodStart para depois do
 *     corte e o bônus acaba sozinho no fim do período já pago. Sem a data, não há carência.
 *
 * C19 · plano fora do bônus
 *   - WEEKLY_CLAIM_EXCLUDE_PLANS: lista de planos fora (produção: studio). Casa o slug, o plano-base (basePlanSlug) e
 *     as variações do slug (studio-30d, studio-90d, studio-anual).
 *   - WEEKLY_CLAIM_EXCLUDE_FROM (ISO, a hora do deploy): o plano só sai do bônus quando currentPeriodStart >= essa
 *     data, ou seja, quem já assina mantém até a próxima renovação. Sem a data, sai na hora.
 */

type EnvLike = Record<string, string | undefined>;

export type WeeklyIneligibleReason = 'not_subscriber' | 'plan_below_minimum' | 'plan_excluded';

export interface WeeklyEligibilityRules {
  minPlanCredits: number | null;
  grandfatherBefore: Date | null;
  excludedPlans: readonly string[];
  excludeFrom: Date | null;
}

export interface WeeklySubscriptionShape {
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  plan: { slug: string; creditsPerMonth?: number | null; basePlanSlug?: string | null };
}

export interface WeeklyEligibility {
  weeklyEligible: boolean;
  excludedByPlan: boolean;
  reason: WeeklyIneligibleReason | null;
  /** Assinante de antes da regra que ainda recebe: fim do período pago (ISO); null quando não se aplica. */
  grandfatheredUntil: string | null;
}

function parseDate(raw: string | undefined): Date | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function weeklyEligibilityRules(env: EnvLike): WeeklyEligibilityRules {
  const minRaw = Number.parseInt((env.WEEKLY_CLAIM_MIN_PLAN_CREDITS ?? '').trim(), 10);
  return {
    minPlanCredits: Number.isFinite(minRaw) && minRaw > 0 ? minRaw : null,
    grandfatherBefore: parseDate(env.WEEKLY_CLAIM_GRANDFATHER_BEFORE),
    excludedPlans: (env.WEEKLY_CLAIM_EXCLUDE_PLANS ?? '')
      .split(',')
      .map((slug) => slug.trim().toLowerCase())
      .filter(Boolean),
    excludeFrom: parseDate(env.WEEKLY_CLAIM_EXCLUDE_FROM),
  };
}

/** O plano é um dos excluídos (slug igual, plano-base igual, ou variação "<excluído>-..."). */
export function planMatchesExcluded(
  plan: { slug: string; basePlanSlug?: string | null },
  excludedPlans: readonly string[],
): boolean {
  const slug = plan.slug.trim().toLowerCase();
  const base = (plan.basePlanSlug ?? '').trim().toLowerCase();
  return excludedPlans.some((excluded) => slug === excluded || slug.startsWith(`${excluded}-`) || base === excluded);
}

export function resolveWeeklyEligibility(
  sub: WeeklySubscriptionShape | null,
  rules: WeeklyEligibilityRules,
  now: Date = new Date(),
): WeeklyEligibility {
  if (!sub || sub.plan.slug === 'free') {
    return { weeklyEligible: false, excludedByPlan: false, reason: 'not_subscriber', grandfatheredUntil: null };
  }

  if (planMatchesExcluded(sub.plan, rules.excludedPlans)) {
    const keepsUntilRenewal = rules.excludeFrom !== null && sub.currentPeriodStart < rules.excludeFrom;
    if (!keepsUntilRenewal) {
      return { weeklyEligible: false, excludedByPlan: true, reason: 'plan_excluded', grandfatheredUntil: null };
    }
    return {
      weeklyEligible: true,
      excludedByPlan: false,
      reason: null,
      grandfatheredUntil: sub.currentPeriodEnd.toISOString(),
    };
  }

  if (rules.minPlanCredits !== null && (sub.plan.creditsPerMonth ?? 0) < rules.minPlanCredits) {
    const grandfathered =
      rules.grandfatherBefore !== null &&
      sub.currentPeriodStart < rules.grandfatherBefore &&
      sub.currentPeriodEnd >= now;
    if (!grandfathered) {
      return { weeklyEligible: false, excludedByPlan: false, reason: 'plan_below_minimum', grandfatheredUntil: null };
    }
    return {
      weeklyEligible: true,
      excludedByPlan: false,
      reason: null,
      grandfatheredUntil: sub.currentPeriodEnd.toISOString(),
    };
  }

  return { weeklyEligible: true, excludedByPlan: false, reason: null, grandfatheredUntil: null };
}
