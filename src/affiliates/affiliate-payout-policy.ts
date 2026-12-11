/**
 * O que a casa realmente paga de comissão (tabela única do dono, 01/12/2026), aplicado já na gravação, para o painel
 * do afiliado mostrar o mesmo valor do fechamento.
 *
 * Espelho de command-center/server/src/modules/aquisicao/affiliate-policy.ts: mudou lá, muda aqui (e vice-versa).
 * Comissão = min(% do afiliado, teto do produto) × valor sem a taxa do gateway (US$ 20%, R$ 6%).
 * Desligado sem AFFILIATE_PAYOUT_CAPS=on. Produto que não se identifica pelo preço não comissiona.
 */

export type AffiliateProductKind = 'monthly' | 'annual' | 'pack' | 'unknown';

export interface AffiliatePayoutRule {
  kind: AffiliateProductKind;
  key: string;
  capPercent: number;
  /** valor da venda sem a taxa do gateway: a base sobre a qual a casa paga */
  baseCents: number;
}

type PolicyCurrency = 'USD' | 'BRL';

const GATEWAY_FEE: Record<PolicyCurrency, number> = { USD: 0.2, BRL: 0.06 };

const MONTHLY_CAPS: Record<PolicyCurrency, Record<string, number>> = {
  USD: { 'creator-entrada': 18, creator: 19, pro: 10, advanced: 0, studio: 0, agency: 0 },
  BRL: { 'ultra-basic': 6, starter: 17, basic: 17, 'creator-entrada': 14, creator: 14, pro: 4, advanced: 0, studio: 0, agency: 0 },
};

const PACK_CAPS: Record<PolicyCurrency, Record<string, number>> = {
  USD: { mini: 15, plus: 40, turbo: 40, mega: 37, ultra: 34, max: 30 },
  BRL: { mini: 4, plus: 6, turbo: 6, mega: 3, ultra: 1, max: 0 },
};

/** Preço cobrado (centavos) → produto. Em real, o pacote e o pré-pago saem com R$ 0,99 da Cakto por cima. */
const PRICES: Record<PolicyCurrency, { monthly: Record<string, number[]>; annual: Record<string, number[]>; pack: Record<string, number[]> }> = {
  USD: {
    monthly: { 'creator-entrada': [1490], creator: [1990], pro: [3990], advanced: [5490], studio: [7990], agency: [19990] },
    annual: { pro: [27900], advanced: [37900], studio: [55900], agency: [139900] },
    pack: { mini: [500], plus: [1190], turbo: [2490], mega: [4690], ultra: [7490], max: [9990] },
  },
  BRL: {
    monthly: {
      'ultra-basic': [1490],
      starter: [3990],
      basic: [5990],
      'creator-entrada': [6990],
      creator: [8990],
      pro: [17990],
      advanced: [24990, 27990],
      studio: [36990, 42990, 43990],
      agency: [89990],
    },
    annual: { pro: [129700], advanced: [179700], studio: [269700], agency: [629700] },
    pack: {
      mini: [1290, 2289],
      plus: [2589, 4089],
      turbo: [6159, 8089],
      mega: [11089, 15089],
      ultra: [20089, 24089],
      max: [33089, 34089],
    },
  },
};

/** Centavos de câmbio, cupom de arredondamento. */
const PRICE_TOLERANCE = 0.03;

export function affiliatePayoutCapsEnabled(raw: string | undefined = process.env.AFFILIATE_PAYOUT_CAPS): boolean {
  return /^(1|on|true|sim|yes)$/i.test((raw ?? '').trim());
}

function findKey(table: Record<string, number[]>, amountCents: number): string | null {
  for (const [key, prices] of Object.entries(table)) {
    if (prices.some((cents) => Math.abs(cents - amountCents) <= cents * PRICE_TOLERANCE)) return key;
  }
  return null;
}

/** Teto e base de uma venda, pelo tipo do pagamento, preço cobrado e moeda (tudo que não é real segue a regra do dólar). */
export function affiliatePayoutRule(
  paymentType: string | null | undefined,
  amountCents: number,
  currency: string | null | undefined,
): AffiliatePayoutRule {
  const policyCurrency: PolicyCurrency = (currency ?? '').trim().toUpperCase() === 'BRL' ? 'BRL' : 'USD';
  const baseCents = Math.round(amountCents * (1 - GATEWAY_FEE[policyCurrency]));
  const prices = PRICES[policyCurrency];

  if ((paymentType ?? '').toUpperCase().includes('CREDIT')) {
    const pack = findKey(prices.pack, amountCents);
    if (pack) return { kind: 'pack', key: pack, capPercent: PACK_CAPS[policyCurrency][pack] ?? 0, baseCents };
    return { kind: 'unknown', key: 'desconhecido', capPercent: 0, baseCents };
  }

  const monthly = findKey(prices.monthly, amountCents);
  if (monthly) return { kind: 'monthly', key: monthly, capPercent: MONTHLY_CAPS[policyCurrency][monthly] ?? 0, baseCents };
  const annual = findKey(prices.annual, amountCents);
  return { kind: annual ? 'annual' : 'unknown', key: annual ?? 'desconhecido', capPercent: 0, baseCents };
}
