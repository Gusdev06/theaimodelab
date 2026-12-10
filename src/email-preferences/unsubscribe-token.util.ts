import { createHmac, timingSafeEqual } from 'crypto';

/** Rota pública do descadastro (email-preferences.controller.ts): o GET mostra a página, o POST descadastra. */
export const UNSUBSCRIBE_PATH = '/api/v1/email/unsubscribe';

const PRODUCTION_API_URL = 'https://api.theaimodelab.com';

export type EnvReader = (key: string) => string | undefined;

/**
 * Token stateless de descadastro: HMAC-SHA256(email_normalizado, secret).
 * Não precisa armazenar nada por usuário — o link é auto-verificável e não
 * enumerável (quem não tem o secret não consegue forjar o token de um email).
 */
export function signUnsubscribe(email: string, secret: string): string {
  return createHmac('sha256', secret).update(`unsubscribe:${normalizeEmail(email)}`).digest('hex');
}

export function verifyUnsubscribe(
  email: string,
  token: string,
  secret: string,
): boolean {
  if (!secret) return false;
  const a = Buffer.from(signUnsubscribe(email, secret), 'utf8');
  const b = Buffer.from(token || '', 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** O mesmo segredo assina (e-mail) e confere (rota). Vazio = nenhum link sai e nenhum é aceito. */
export function unsubscribeSecret(env: EnvReader): string {
  return env('EMAIL_UNSUBSCRIBE_SECRET')?.trim() || env('JWT_ACCESS_SECRET')?.trim() || '';
}

/** `{api}/api/v1/email/unsubscribe?e={email}&t={token}&l={pt|es|en}`; null quando não há segredo para assinar. */
export function unsubscribeUrl(email: string, locale: string, env: EnvReader): string | null {
  const secret = unsubscribeSecret(env);
  if (!secret) return null;
  const base = (env('EMAIL_UNSUBSCRIBE_BASE_URL')?.trim() || PRODUCTION_API_URL).replace(/\/+$/, '');
  const query = new URLSearchParams({ e: normalizeEmail(email), t: signUnsubscribe(email, secret), l: locale });
  return `${base}${UNSUBSCRIBE_PATH}?${query.toString()}`;
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}
