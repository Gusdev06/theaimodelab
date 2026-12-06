/**
 * Maximum number of saved voice profiles per plan slug.
 * Plans not listed here fall back to 0.
 */
export const VOICE_PROFILE_QUOTAS: Record<string, number> = {
  free: 0,
  'ultra-basic': 1,
  starter: 3,
  basic: 5,
  creator: 8,
  pro: 12,
  advanced: 15,
  studio: 15,
  agency: 20,
  business: 20,
};

export const FREE_PLAN_VOICE_QUOTA = VOICE_PROFILE_QUOTAS.free;

/**
 * Limite de vozes do plano. O anual e o pré-pago contam como o mensal irmão ("studio-30d", "agency-anual" → "studio",
 * "agency"): antes deles caírem em 0, quem pagou pré-pago ou anual não salvava voz nenhuma (06/12/2026).
 */
export function voiceQuotaForPlan(planSlug: string | null | undefined): number {
  const slug = (planSlug ?? 'free').trim().toLowerCase();
  const exact = VOICE_PROFILE_QUOTAS[slug];
  if (exact !== undefined) return exact;
  const base = slug.replace(/-(30d|90d|anual|annual|yearly|ano)$/, '');
  return VOICE_PROFILE_QUOTAS[base] ?? FREE_PLAN_VOICE_QUOTA;
}

export const VOICE_NAME_MIN_LENGTH = 1;
export const VOICE_NAME_MAX_LENGTH = 40;
