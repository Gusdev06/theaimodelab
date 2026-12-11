import { createHash } from 'node:crypto';

/**
 * A/B do checkout da Cakto em US$ nos pacotes de crédito (dono 11/12/2026). Braço A = Perfect Pay (o de sempre),
 * braço B = Cakto internacional. Tudo por env, desligado por padrão:
 *  - CAKTO_USD_PACKS_PCT: % das contas no braço B (0 ou ausente = ninguém).
 *  - CAKTO_USD_ACCOUNT: `account` das linhas de checkout_codes que o braço B usa (troca CPF → CNPJ sem deploy).
 *  - CAKTO_USD_TEST_USERS: ids que veem a Cakto mesmo com 0% (compra de teste).
 *  - CAKTO_USD_EXCLUDE_USERS: ids que nunca entram (quem compra de país que a Cakto não atende).
 */
export type CaktoUsdEnv = Readonly<Record<string, string | undefined>>;

export const CAKTO_USD_DEFAULT_ACCOUNT = 'cakto-cnpj';

/** Brasil, Ucrânia e Jordânia não têm checkout internacional na Cakto: idioma do navegador desses países fica no A. */
const UNSUPPORTED_LANGUAGE = /(^|[\s,])(pt-br|uk)(?=$|[\s,;-])|-(br|ua|jo)(?=$|[\s,;])/i;

function idList(raw: string | undefined): Set<string> {
  return new Set((raw ?? '').split(',').map((id) => id.trim()).filter(Boolean));
}

export function resolveCaktoUsdPct(env: CaktoUsdEnv = process.env): number {
  const parsed = Number.parseInt((env.CAKTO_USD_PACKS_PCT ?? '').trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(parsed, 100);
}

export function resolveCaktoUsdAccount(env: CaktoUsdEnv = process.env): string {
  return env.CAKTO_USD_ACCOUNT?.trim() || CAKTO_USD_DEFAULT_ACCOUNT;
}

/** Balde estável 0..99 com sal próprio: não se mistura com os outros A/B por usuário. */
export function caktoUsdBucket(userId: string): number {
  return createHash('sha256').update(`cakto-usd:${userId}`).digest().readUInt32BE(0) % 100;
}

/** A conta vê o link da Cakto nos pacotes em US$? */
export function inCaktoUsdArm(
  userId: string,
  acceptLanguage: unknown,
  env: CaktoUsdEnv = process.env,
): boolean {
  if (idList(env.CAKTO_USD_EXCLUDE_USERS).has(userId)) return false;
  if (idList(env.CAKTO_USD_TEST_USERS).has(userId)) return true;
  const pct = resolveCaktoUsdPct(env);
  if (pct === 0) return false;
  if (typeof acceptLanguage === 'string' && UNSUPPORTED_LANGUAGE.test(acceptLanguage)) return false;
  return caktoUsdBucket(userId) < pct;
}
