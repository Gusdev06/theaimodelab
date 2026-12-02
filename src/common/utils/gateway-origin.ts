/**
 * R06 · origem da venda que o gateway devolve no webhook.
 *
 * A Perfect Pay manda o que veio no link do checkout em `metadata` (utm_*, src, sck, ttclid, ref, _fbp, _fbc,
 * fbclid) e a Cakto manda em `data` (utm_*, sck, fbp, fbc, affiliate, couponCode). Até aqui isso só ficava no
 * `webhook_logs.payload`; com `PAYMENT_ORIGIN_CAPTURE=on` vai para `Payment.metadata.origin`.
 *
 * Função pura: não lê env nem banco. Nunca alimenta `users.*` (o 1º toque do cadastro não muda por causa de uma
 * venda, e um link de e-mail/recuperação não pode virar 1º toque).
 */

export type PaymentGateway = 'perfectpay' | 'cakto';

export interface GatewayOrigin {
  gateway: PaymentGateway;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  utmTerm?: string;
  src?: string;
  sck?: string;
  ttclid?: string;
  ref?: string;
  fbp?: string;
  fbc?: string;
  fbclid?: string;
  coupon?: string;
  affiliate?: string;
}

type OriginField = Exclude<keyof GatewayOrigin, 'gateway'>;

/** Nome de campanha da C1 tem 124 caracteres com o `|id`: o teto fica bem acima para não cortar a junção pelo id. */
const MAX_FIELD_LENGTH = 300;
/** Valores que o checkout grava quando o parâmetro não veio (ou a macro do anúncio não expandiu para nada). */
const EMPTY_MARKERS = new Set(['', 'null', 'undefined', 'none', 'nil', '(not set)', '(none)', 'n/a', '-']);
const EMAIL_LIKE = /[^\s@]+@[^\s@]+/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

/** Texto limpo ou undefined: só string/número, sem controle, sem marcador de vazio, sem e-mail, com teto. */
export function cleanOriginValue(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return undefined;
    raw = String(raw);
  }
  if (typeof raw !== 'string') return undefined;
  const value = raw.replace(CONTROL_CHARS, '').trim();
  if (EMPTY_MARKERS.has(value.toLowerCase())) return undefined;
  // dado pessoal não entra na origem (afiliado da Cakto pode vir como e-mail)
  if (EMAIL_LIKE.test(value)) return undefined;
  return value.slice(0, MAX_FIELD_LENGTH);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 1º valor limpo entre as chaves, em cada fonte, na ordem. */
function pick(sources: Array<Record<string, unknown> | null>, keys: string[]): string | undefined {
  for (const source of sources) {
    if (!source) continue;
    for (const key of keys) {
      const value = cleanOriginValue(source[key]);
      if (value) return value;
    }
  }
  return undefined;
}

function build(gateway: PaymentGateway, fields: Partial<Record<OriginField, string | undefined>>): GatewayOrigin | null {
  const origin: GatewayOrigin = { gateway };
  let found = false;
  for (const [key, value] of Object.entries(fields) as Array<[OriginField, string | undefined]>) {
    if (!value) continue;
    origin[key] = value;
    found = true;
  }
  return found ? origin : null;
}

const UTM_KEYS: Array<[OriginField, string[]]> = [
  ['utmSource', ['utm_source', 'utmSource']],
  ['utmMedium', ['utm_medium', 'utmMedium']],
  ['utmCampaign', ['utm_campaign', 'utmCampaign']],
  ['utmContent', ['utm_content', 'utmContent']],
  ['utmTerm', ['utm_term', 'utmTerm']],
];

function utmFields(sources: Array<Record<string, unknown> | null>): Partial<Record<OriginField, string | undefined>> {
  return Object.fromEntries(UTM_KEYS.map(([field, keys]) => [field, pick(sources, keys)]));
}

/** Perfect Pay: `metadata` primeiro; a raiz só como reserva (cupom e versões antigas do postback). */
export function extractPerfectpayOrigin(payload: unknown): GatewayOrigin | null {
  if (!isRecord(payload)) return null;
  const metadata = isRecord(payload.metadata) ? payload.metadata : null;
  const sources = [metadata, payload];
  const coupon = isRecord(payload.coupon) ? payload.coupon : null;
  return build('perfectpay', {
    ...utmFields(sources),
    src: pick(sources, ['src']),
    sck: pick(sources, ['sck']),
    ttclid: pick(sources, ['ttclid']),
    ref: pick(sources, ['ref']),
    fbp: pick(sources, ['_fbp', 'fbp']),
    fbc: pick(sources, ['_fbc', 'fbc']),
    fbclid: pick(sources, ['fbclid']),
    coupon: pick(sources, ['coupon_code', 'couponCode']) ?? pick([coupon], ['code', 'coupon_code']),
  });
}

/** Afiliado da Cakto: string (código) ou objeto; do objeto só sai um identificador, nunca nome ou e-mail. */
function caktoAffiliate(raw: unknown): string | undefined {
  if (isRecord(raw)) return pick([raw], ['id', 'code', 'short_id', 'shortId']);
  return cleanOriginValue(raw);
}

/** Cakto: a venda vem em `data` (ou na raiz, como o webhook service já trata). */
export function extractCaktoOrigin(payload: unknown): GatewayOrigin | null {
  if (!isRecord(payload)) return null;
  const data = isRecord(payload.data) ? payload.data : payload;
  const sources = [data];
  const coupon = isRecord(data.coupon) ? data.coupon : null;
  return build('cakto', {
    ...utmFields(sources),
    src: pick(sources, ['src']),
    sck: pick(sources, ['sck']),
    fbp: pick(sources, ['fbp', '_fbp']),
    fbc: pick(sources, ['fbc', '_fbc']),
    fbclid: pick(sources, ['fbclid']),
    coupon: pick(sources, ['couponCode', 'coupon_code']) ?? pick([coupon], ['code', 'couponCode']),
    affiliate: caktoAffiliate(data.affiliate),
  });
}

export function extractGatewayOrigin(gateway: PaymentGateway, payload: unknown): GatewayOrigin | null {
  return gateway === 'cakto' ? extractCaktoOrigin(payload) : extractPerfectpayOrigin(payload);
}

type EnvLike = Record<string, string | undefined>;

/** `PAYMENT_ORIGIN_CAPTURE=on` liga; ausente ou qualquer outro valor = como sempre (Payment sem origem). */
export function isPaymentOriginCaptureOn(env: EnvLike = process.env): boolean {
  return (env.PAYMENT_ORIGIN_CAPTURE ?? '').trim().toLowerCase() === 'on';
}

/**
 * Metadata do Payment novo com a origem, ou undefined (flag desligada ou nada a gravar).
 * `existing` é preservado: a origem só entra se ainda não houver `origin`.
 */
export function paymentMetadataWithOrigin(
  gateway: PaymentGateway,
  payload: unknown,
  env: EnvLike = process.env,
  existing?: Record<string, unknown> | null,
): Record<string, unknown> | undefined {
  if (!isPaymentOriginCaptureOn(env)) return undefined;
  if (existing && existing.origin !== undefined) return undefined;
  const origin = extractGatewayOrigin(gateway, payload);
  if (!origin) return undefined;
  return { ...(existing ?? {}), origin };
}
