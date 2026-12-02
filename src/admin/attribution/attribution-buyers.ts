/**
 * R01/R05 · origem por comprador para o cockpit e o livro-razão (POST /api/v1/admin/attribution/buyers).
 *
 * Entra o sha256 do e-mail (minúsculo, sem espaço nas pontas), sai a origem do cadastro (UTM, clique, host do
 * referrer) e a isca (fonte e 1ª data), mais os pagamentos fora da Perfect Pay (Cakto e afins) com a mesma origem.
 * Nunca sai e-mail, nome nem id de usuário. A parte pura (este arquivo) não toca no banco para poder ser testada.
 */

export const ATTRIBUTION_MAX_HASHES = 3000;
export const CAKTO_DAYS_DEFAULT = 30;
export const CAKTO_DAYS_MAX = 400;

const SHA256_HEX = /^[0-9a-f]{64}$/;

type EnvLike = Record<string, string | undefined>;

/** Rota nova só de leitura: ligada por padrão; `ATTRIBUTION_BUYERS_ENDPOINT=off` responde 404. */
export function isAttributionBuyersEndpointOn(env: EnvLike = process.env): boolean {
  return (env.ATTRIBUTION_BUYERS_ENDPOINT ?? '').trim().toLowerCase() !== 'off';
}

export type ParsedHashes = { ok: true; hashes: string[] } | { ok: false; error: string };

/** Corpo `{ hashes: string[] }`: 1 a 3000 itens, cada um sha256 hex (64 caracteres 0-9a-f). Repetidos saem uma vez. */
export function parseAttributionHashes(body: unknown): ParsedHashes {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, error: 'corpo deve ser { hashes: string[] }' };
  }
  const raw = (body as { hashes?: unknown }).hashes;
  if (!Array.isArray(raw)) return { ok: false, error: 'hashes deve ser uma lista' };
  if (raw.length === 0) return { ok: false, error: 'hashes vazio (mínimo 1)' };
  if (raw.length > ATTRIBUTION_MAX_HASHES) {
    return { ok: false, error: `hashes com ${raw.length} itens (máximo ${ATTRIBUTION_MAX_HASHES})` };
  }
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index++) {
    const item = raw[index];
    if (typeof item !== 'string' || !SHA256_HEX.test(item)) {
      return { ok: false, error: `hashes[${index}] não é sha256 hex minúsculo (64 caracteres 0-9a-f)` };
    }
    seen.add(item);
  }
  return { ok: true, hashes: [...seen] };
}

export type ParsedDays = { ok: true; days: number } | { ok: false; error: string };

/** `?caktoDays=` inteiro de 1 a 400; ausente = 30. */
export function parseCaktoDays(raw: unknown): ParsedDays {
  if (raw === undefined || raw === null || raw === '') return { ok: true, days: CAKTO_DAYS_DEFAULT };
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return { ok: false, error: 'caktoDays deve ser inteiro' };
  const days = Number.parseInt(text, 10);
  if (days < 1 || days > CAKTO_DAYS_MAX) {
    return { ok: false, error: `caktoDays fora de 1–${CAKTO_DAYS_MAX}` };
  }
  return { ok: true, days };
}

export type ClickKind = 'fb' | 'g' | null;

const filled = (value: string | null | undefined): boolean => Boolean((value ?? '').trim());

/** fbclid/fbc → fb; gclid → g; senão null (mesma ordem do livro-razão). */
export function clickOf(row: { fbclid?: string | null; fbc?: string | null; gclid?: string | null }): ClickKind {
  if (filled(row.fbclid) || filled(row.fbc)) return 'fb';
  if (filled(row.gclid)) return 'g';
  return null;
}

/** Só o host do referrer (sem caminho nem query, que podem levar dado da pessoa). */
export function referrerHostOf(referrer: string | null | undefined): string | null {
  const text = (referrer ?? '').trim();
  if (!text) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  try {
    return new URL(withScheme).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

const textOrNull = (value: string | null | undefined): string | null => {
  const trimmed = (value ?? '').trim();
  return trimmed ? trimmed : null;
};

const isoOrNull = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** Origem do cadastro + isca, a parte comum de comprador e de pagamento. */
export interface SignupOrigin {
  signupAt: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  click: ClickKind;
  refHost: string | null;
  iscaSource: string | null;
  iscaFirstAt: string | null;
}

export interface SignupOriginRow {
  signup_at: Date | string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  fbclid: string | null;
  fbc: string | null;
  gclid: string | null;
  referrer: string | null;
  isca_source: string | null;
  isca_first_at: Date | string | null;
}

export function signupOriginOf(row: SignupOriginRow): SignupOrigin {
  return {
    signupAt: isoOrNull(row.signup_at),
    utmSource: textOrNull(row.utm_source),
    utmMedium: textOrNull(row.utm_medium),
    utmCampaign: textOrNull(row.utm_campaign),
    click: clickOf(row),
    refHost: referrerHostOf(row.referrer),
    iscaSource: textOrNull(row.isca_source),
    iscaFirstAt: isoOrNull(row.isca_first_at),
  };
}

export interface BuyerAttribution extends SignupOrigin {
  h: string;
}

export type PaymentKind = 'renovacao' | 'assinatura_nova' | 'pacote';

export interface CaktoPaymentAttribution extends SignupOrigin {
  provider: string;
  amountCents: number;
  currency: string;
  createdAt: string | null;
  kind: PaymentKind;
  /** Payment.metadata.origin (R06, PAYMENT_ORIGIN_CAPTURE=on); null nos pagamentos de antes da flag. */
  gatewayOrigin: Record<string, unknown> | null;
}

export interface CaktoPaymentRow extends SignupOriginRow {
  provider: string;
  amount_cents: number | bigint;
  currency: string | null;
  created_at: Date | string;
  kind: string;
  gateway_origin: unknown;
}

const KINDS: ReadonlySet<string> = new Set(['renovacao', 'assinatura_nova', 'pacote']);

export function caktoPaymentOf(row: CaktoPaymentRow): CaktoPaymentAttribution {
  const origin = row.gateway_origin;
  return {
    provider: row.provider,
    amountCents: Number(row.amount_cents),
    currency: (row.currency ?? 'BRL').toUpperCase(),
    createdAt: isoOrNull(row.created_at),
    kind: (KINDS.has(row.kind) ? row.kind : 'pacote') as PaymentKind,
    ...signupOriginOf(row),
    gatewayOrigin: typeof origin === 'object' && origin !== null && !Array.isArray(origin)
      ? (origin as Record<string, unknown>)
      : null,
  };
}
