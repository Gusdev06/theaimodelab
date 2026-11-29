/**
 * Quem pode resgatar o bônus de quarta (auditoria de brindes 29/11, C5 e C19).
 *
 * Antes: qualquer assinatura ACTIVE fora do free. O Ultra Basic (700 cr/mês) levava 4 × 300 = 1.200 cr por mês de
 * bônus, e no Studio o semanal sozinho zerava a margem. Regras novas, todas por env (ausentes = como antes):
 *   - WEEKLY_CLAIM_MIN_PLAN_CREDITS: piso de creditsPerMonth do plano (ligar com 12000);
 *   - WEEKLY_CLAIM_EXCLUDE_PLANS: slugs fora do bônus, separados por vírgula (ligar com studio,studio-30d);
 *   - WEEKLY_CLAIM_RULES_SINCE: data (ISO) em que as regras passaram a valer. Quem já assinava antes continua
 *     recebendo até o fim do período que estava correndo nessa data (a promessa "toda quarta" vale até a renovação).
 *     Regra ligada SEM a data: vale a hora em que a API subiu (fallbackSince), para ninguém que já assinava perder o
 *     bônus na hora; o serviço avisa no log. O status devolve grandfatheredUntil enquanto a assinante antiga ainda
 *     recebe, para o site avisar "seu bônus de quarta vai até X" antes de acabar.
 */

type EnvLike = Record<string, string | undefined>;

export type WeeklyIneligibleReason = 'not_subscriber' | 'plan_below_minimum' | 'plan_excluded';

export interface WeeklyEligibilityRules {
  minPlanCredits: number | null;
  excludedPlans: ReadonlySet<string>;
  rulesSince: Date | null;
  /** true quando a regra está ligada sem WEEKLY_CLAIM_RULES_SINCE e o corte veio do fallbackSince. */
  rulesSinceFromFallback: boolean;
}

export interface WeeklySubscriptionShape {
  createdAt: Date;
  currentPeriodStart?: Date | null;
  currentPeriodEnd?: Date | null;
  plan: { slug: string; creditsPerMonth?: number | null };
}

export interface WeeklyEligibility {
  eligible: boolean;
  reason: WeeklyIneligibleReason | null;
  /** Fim do período em que a assinante antiga ainda recebe pela regra velha (ISO); null quando não se aplica. */
  grandfatheredUntil: string | null;
}

export function weeklyEligibilityRules(env: EnvLike, fallbackSince: Date | null = null): WeeklyEligibilityRules {
  const minRaw = Number.parseInt((env.WEEKLY_CLAIM_MIN_PLAN_CREDITS ?? '').trim(), 10);
  const excluded = (env.WEEKLY_CLAIM_EXCLUDE_PLANS ?? '')
    .split(',')
    .map((slug) => slug.trim().toLowerCase())
    .filter(Boolean);
  const sinceRaw = (env.WEEKLY_CLAIM_RULES_SINCE ?? '').trim();
  const since = sinceRaw ? new Date(sinceRaw) : null;
  const minPlanCredits = Number.isFinite(minRaw) && minRaw > 0 ? minRaw : null;
  const parsedSince = since && !Number.isNaN(since.getTime()) ? since : null;
  const active = minPlanCredits !== null || excluded.length > 0;
  const useFallback = active && parsedSince === null && fallbackSince !== null;
  return {
    minPlanCredits,
    excludedPlans: new Set(excluded),
    rulesSince: useFallback ? fallbackSince : parsedSince,
    rulesSinceFromFallback: useFallback,
  };
}

/** A assinatura já existia e o período atual começou antes das regras novas (renovou depois = regra nova). */
function grandfatheredUntil(
  sub: WeeklySubscriptionShape,
  since: Date | null,
  now: Date,
): Date | null {
  if (!since) return null;
  const periodStart = sub.currentPeriodStart ?? sub.createdAt;
  if (sub.createdAt >= since || periodStart >= since) return null;
  const end = sub.currentPeriodEnd ?? null;
  if (!end || end <= now) return null;
  return end;
}

export function resolveWeeklyEligibility(
  sub: WeeklySubscriptionShape | null,
  rules: WeeklyEligibilityRules,
  now: Date = new Date(),
): WeeklyEligibility {
  if (!sub || sub.plan.slug === 'free') {
    return { eligible: false, reason: 'not_subscriber', grandfatheredUntil: null };
  }
  const slug = sub.plan.slug.toLowerCase();
  let reason: WeeklyIneligibleReason | null = null;
  if (rules.excludedPlans.has(slug)) {
    reason = 'plan_excluded';
  } else if (rules.minPlanCredits !== null && (sub.plan.creditsPerMonth ?? 0) < rules.minPlanCredits) {
    reason = 'plan_below_minimum';
  }
  if (!reason) return { eligible: true, reason: null, grandfatheredUntil: null };

  const until = grandfatheredUntil(sub, rules.rulesSince, now);
  if (until) return { eligible: true, reason: null, grandfatheredUntil: until.toISOString() };
  return { eligible: false, reason, grandfatheredUntil: null };
}
