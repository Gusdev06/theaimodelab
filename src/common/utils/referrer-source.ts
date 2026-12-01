/**
 * TKT-374 · origem pelo referrer.
 *
 * "organic" na Perfect Pay/UTMify = visita SEM parâmetro nenhum; a rede real só existe no
 * document.referrer. Quando o cadastro chega sem utm_source, sem click id (fbclid/gclid/ttclid)
 * e sem src, a fonte é derivada do host do referrer, com utm_medium = "referral".
 * UTM real sempre vence: nada aqui sobrescreve um valor que já exista.
 *
 * A tabela abaixo é IDÊNTICA nos 5 repos (API, web, cockpit, funis, promptsgoat): mudou aqui,
 * muda em todos.
 */

const OWN_HOSTS =
  /(^|\.)(theaimodelab\.com|promptsgoat\.com|funvmake\.com|up\.railway\.app|centerpag\.com|perfectpay\.com\.br|cakto\.com\.br|mycheckoutt\.com|vercel\.app|localhost)$/;
const IGNORED_HOSTS = /^(accounts|mail|myaccount)\.google\.[a-z.]+$/;
const REFERRER_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|\.)(t\.co|x\.com|twitter\.com)$/, 'x'],
  [/(^|\.)(reddit\.com|redd\.it)$/, 'reddit'],
  [/(^|\.)(t\.me|telegram\.org|telegram\.me)$/, 'telegram'],
  [/(^|\.)(bsky\.app|bsky\.social)$/, 'bluesky'],
  [/(^|\.)instagram\.com$/, 'ig'],
  [/(^|\.)(facebook\.com|fb\.com|messenger\.com)$/, 'facebook'],
  [/(^|\.)(youtube\.com|youtu\.be)$/, 'youtube'],
  [/(^|\.)tiktok\.com$/, 'tiktok'],
  [/(^|\.)(pinterest\.[a-z.]+|pin\.it)$/, 'pinterest'],
  [/(^|\.)(chatgpt\.com|chat\.openai\.com)$/, 'chatgpt.com'],
  [/(^|\.)perplexity\.ai$/, 'perplexity'],
  [/^gemini\.google\.com$/, 'gemini'],
  [/^copilot\.microsoft\.com$/, 'copilot'],
  [/(^|\.)claude\.ai$/, 'claude'],
  [/(^|\.)grok\.com$/, 'grok'],
  [/(^|\.)deepseek\.com$/, 'deepseek'],
  [/(^|\.)bing\.com$/, 'bing'],
  [/(^|\.)duckduckgo\.com$/, 'duckduckgo'],
  [/^search\.brave\.com$/, 'brave'],
  [/(^|\.)yahoo\.com$/, 'yahoo'],
  [/(^|\.)yandex\.[a-z.]+$/, 'yandex'],
  [/(^|\.)ecosia\.org$/, 'ecosia'],
  [/(^|\.)google\.[a-z.]+$/, 'google'],
];

export const REFERRAL_MEDIUM = 'referral';

/** Fonte canônica a partir do document.referrer; null = sem referrer útil (próprio, login, inválido). */
export function sourceFromReferrer(referrer: string | null | undefined): string | null {
  if (!referrer) return null;
  let url: URL;
  try {
    url = new URL(referrer);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  if (!host || OWN_HOSTS.test(host) || IGNORED_HOSTS.test(host)) return null;
  for (const [pattern, source] of REFERRER_RULES) if (pattern.test(host)) return source;
  const clean = host
    .replace(/^(www|m|l|lm|mobile|out|old)\./, '')
    .replace(/[^a-z0-9.-]/g, '')
    .slice(0, 60);
  return clean || null;
}

/**
 * utm_source para AGREGAR/CLASSIFICAR (nunca para gravar): a UTMify às vezes cola o id do lead
 * na fonte ("FBjLj6af…", "chatgpt.comjLj6a95…", "organicjLj…"); corta no "jLj", tira espaço e
 * põe em minúsculas para não espalhar a mesma rede em várias chaves.
 */
export function normalizeUtmSource(utmSource: string | null | undefined): string | null {
  if (!utmSource) return null;
  const cut = utmSource.indexOf('jLj');
  const base = (cut >= 0 ? utmSource.slice(0, cut) : utmSource).trim().toLowerCase();
  return base || null;
}

/** Parâmetros de atribuição paga/afiliada na URL de entrada: com qualquer um deles o referrer não manda. */
const LANDING_ATTRIBUTION_PARAMS = ['utm_source', 'src', 'fbclid', 'gclid', 'ttclid'] as const;

function landingHasAttribution(landingPage: string | null | undefined): boolean {
  if (!landingPage) return false;
  try {
    const url = new URL(landingPage, 'https://landing.invalid');
    return LANDING_ATTRIBUTION_PARAMS.some((param) => !!url.searchParams.get(param));
  } catch {
    // URL ilegível: na dúvida trata como atribuída, para nunca inventar origem por cima de anúncio.
    return true;
  }
}

export interface ReferrerFallbackInput {
  utmSource?: string | null;
  utmMedium?: string | null;
  fbclid?: string | null;
  gclid?: string | null;
  referrer?: string | null;
  landingPage?: string | null;
}

/**
 * Campos a acrescentar no cadastro quando a origem só existe no referrer.
 * Retorna {} quando há qualquer atribuição explícita (utm_source, click id, src na entrada)
 * ou quando o referrer não diz nada; nunca devolve campo que já tenha valor.
 */
export function referrerFallbackFields(input: ReferrerFallbackInput): {
  utmSource?: string;
  utmMedium?: string;
} {
  if (input.utmSource || input.fbclid || input.gclid) return {};
  if (landingHasAttribution(input.landingPage)) return {};
  const derived = sourceFromReferrer(input.referrer);
  if (!derived) return {};
  return input.utmMedium ? { utmSource: derived } : { utmSource: derived, utmMedium: REFERRAL_MEDIUM };
}

/** Desligável por env (REF_SOURCE_FALLBACK=off); padrão ligado. */
export function referrerFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.REF_SOURCE_FALLBACK ?? '').trim().toLowerCase() !== 'off';
}
