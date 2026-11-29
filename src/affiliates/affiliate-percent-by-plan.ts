import { PREPAID_PLAN_SLUG_SUFFIX } from '../plans/prepaid-plan';

/**
 * Comissão do afiliado por produto (programa público em rede, molde candy.ai/affiliate, L05 de 24/11/2026).
 *
 * Env AFFILIATE_PERCENT_BY_PLAN, lista "produto:percentual" separada por vírgula, por exemplo
 *   pack:40,creator:25,pro:15,advanced:0,studio:0
 * Vazia ou ausente = regra de hoje (o percentual único gravado no afiliado). Com ela, o produto citado troca o
 * percentual do afiliado pelo da lista, sempre limitado ao TETO DE PREJUÍZO ZERO do produto (abaixo). Produto que a
 * lista não cita, ou que não tem teto conhecido, segue com o percentual do afiliado, como hoje.
 *
 * Chaves: `pack` = qualquer compra de créditos avulsa (CREDIT_PURCHASE); plano = slug do plano MENSAL (creator, pro,
 * advanced, studio). O pré-pago de 30 dias (`creator-30d`...) usa a chave do mensal: mesmos créditos, mesmo teto.
 * O anual entra como `<slug>:year` e o pré-pago de 90 dias como `<slug>-90d`; nenhum dos dois tem teto aqui (a margem
 * é outra), então nunca mudam.
 *
 * Teto do PLANO (conta da matriz de 24/11, pior caso: taxa PP ~10% + US$ 1,50, imposto 6%, crédito a US$ 0,000805):
 *   creator → margem 5,56 sobre o preço; teto 27,9% → 27
 *   pro → teto 19,7% → 19
 *   advanced → teto 8% → 8
 *   studio → teto 1,5% → 1
 * Teto do PACK: calculado venda a venda (packZeroLossCapPercent), com o valor pago, os créditos entregues e o líquido
 * que serve de base da comissão. A conta de 40% só fecha no pack isca de 2.000 créditos (US$ 12,99, margem 7,80); nos
 * pacotes grandes 40% dá prejuízo (Max 60k a US$ 99,90: margem 34,12), então o teto desce sozinho (Max 35, Ultra 38).
 * O 40 fica como teto do programa: nenhum pack passa dele.
 * Segundo nível (AFFILIATE_SECOND_LEVEL_PERCENT, pago pela casa por cima da direta): quando o afiliado tem pai, o teto
 * da direta é dividido por (1 + nível2), para que direta + 2º nível nunca passem do teto do produto.
 * CPA fixo não existe aqui: daria prejuízo em todos os produtos.
 */
export const AFFILIATE_PERCENT_CAP_BY_PRODUCT: Readonly<Record<string, number>> = Object.freeze({
  /** teto do programa para pack; o de cada venda sai de packZeroLossCapPercent e nunca passa deste */
  pack: 40,
  creator: 27,
  pro: 19,
  advanced: 8,
  studio: 1,
});

export type AffiliatePercentByProduct = ReadonlyMap<string, number>;

const ENTRY_SHAPE = /^([a-z0-9][a-z0-9_-]*(?::year)?)\s*[:=]\s*(\d{1,3})$/;

/** Lê a env. Entrada mal formada é ignorada (nunca derruba a venda); lista vazia = desligado. */
export function parseAffiliatePercentByPlan(raw: string | undefined | null): AffiliatePercentByProduct {
  const table = new Map<string, number>();
  const text = (raw ?? '').trim().toLowerCase();
  if (!text) return table;
  for (const chunk of text.split(/[,;\s]+/)) {
    const entry = chunk.trim();
    if (!entry) continue;
    // "creator:25" ou "creator=25"; o anual vem como "creator:year:25"
    const normalized = entry.replace(/^([a-z0-9_-]+):year[:=]/, '$1:year=');
    const match = ENTRY_SHAPE.exec(normalized);
    if (!match) continue;
    const percent = Number.parseInt(match[2], 10);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) continue;
    table.set(match[1], percent);
  }
  return table;
}

export interface AffiliateProductRef {
  /** tipo do pagamento (SUBSCRIPTION | CREDIT_PURCHASE) */
  paymentType: string | null | undefined;
  /** slug do plano da assinatura do pagamento */
  planSlug?: string | null;
  /** slug do plano mensal irmão (só nos anuais) */
  basePlanSlug?: string | null;
  /** 'month' | 'year' */
  billingInterval?: string | null;
  /**
   * Teto de prejuízo zero do pack DESTA venda (packZeroLossCapPercent), sobre o total direta + 2º nível.
   * Sem ele (dado faltando, moeda desconhecida) o pack segue a regra de hoje: o percentual do afiliado.
   */
  packCapPercent?: number | null;
  /** Percentual do 2º nível que vai ser pago por cima desta comissão (0 ou ausente = sem pai ou desligado). */
  secondLevelPercent?: number | null;
}

/** Chave do produto na tabela: `pack`, o slug do mensal, ou `<base>:year` no anual. null = produto desconhecido. */
export function affiliateProductKey(ref: AffiliateProductRef): string | null {
  if (ref.paymentType === 'CREDIT_PURCHASE') return 'pack';
  let slug = (ref.basePlanSlug || ref.planSlug || '').trim().toLowerCase();
  if (!slug) return null;
  // pré-pago de 30 dias = o mensal vendido sem recorrência: mesma chave, mesma lista e mesmo teto
  if (slug.endsWith(PREPAID_PLAN_SLUG_SUFFIX) && slug.length > PREPAID_PLAN_SLUG_SUFFIX.length) {
    slug = slug.slice(0, -PREPAID_PLAN_SLUG_SUFFIX.length);
  }
  return ref.billingInterval === 'year' ? `${slug}:year` : slug;
}

export interface EffectiveAffiliatePercent {
  percent: number;
  /** 'affiliate' = regra de hoje; 'by-plan' = veio da env (já com o teto aplicado) */
  source: 'affiliate' | 'by-plan';
  productKey: string | null;
}

/**
 * Percentual que vale nesta venda. Sem a env (tabela vazia) devolve SEMPRE o do afiliado: comportamento idêntico ao
 * de antes. Com a env, o produto citado e com teto conhecido usa min(lista, teto), com o teto já descontado do 2º nível.
 */
export function resolveEffectiveAffiliatePercent(
  affiliatePercent: number,
  table: AffiliatePercentByProduct,
  ref: AffiliateProductRef,
): EffectiveAffiliatePercent {
  const productKey = affiliateProductKey(ref);
  if (table.size === 0 || !productKey) return { percent: affiliatePercent, source: 'affiliate', productKey };
  const wanted = table.get(productKey);
  const programCap = AFFILIATE_PERCENT_CAP_BY_PRODUCT[productKey];
  if (wanted === undefined || programCap === undefined) return { percent: affiliatePercent, source: 'affiliate', productKey };

  let totalCap = programCap;
  if (productKey === 'pack') {
    const packCap = ref.packCapPercent;
    // sem a conta desta venda não dá para provar que o percentual fecha (pacote grande): regra de hoje
    if (packCap === undefined || packCap === null || !Number.isFinite(packCap)) {
      return { percent: affiliatePercent, source: 'affiliate', productKey };
    }
    totalCap = Math.min(programCap, Math.max(0, Math.floor(packCap)));
  }
  const directCap = directCapWithSecondLevel(totalCap, ref.secondLevelPercent);
  return { percent: Math.max(0, Math.min(wanted, directCap)), source: 'by-plan', productKey };
}

/**
 * Teto da comissão DIRETA quando o 2º nível é pago por cima dela: direta × (1 + nível2) ≤ teto total.
 * Sem 2º nível devolve o próprio teto.
 */
export function directCapWithSecondLevel(totalCapPercent: number, secondLevelPercent: number | null | undefined): number {
  const level2 =
    typeof secondLevelPercent === 'number' && Number.isFinite(secondLevelPercent) && secondLevelPercent > 0
      ? secondLevelPercent
      : 0;
  const total = Math.max(0, Math.floor(totalCapPercent));
  if (level2 <= 0) return total;
  return Math.max(0, Math.floor((total * 100) / (100 + level2)));
}

/** Pior caso da conta de prejuízo zero (matriz 24/11). */
export const PACK_WORST_CASE = Object.freeze({
  gatewayFeeRate: 0.1,
  gatewayFeeFixedUsdCents: 150,
  taxRate: 0.06,
  /** US$ 0,000805 por crédito = 0,0805 centavo de dólar */
  creditCostUsdCents: 0.0805,
});

/** Câmbio USD→BRL quando app_settings.fx_usd_brl não existe (o mesmo padrão do admin). */
export const DEFAULT_FX_USD_BRL = 5.4;

export interface PackZeroLossInput {
  /** valor pago, em centavos da moeda da venda */
  amountCents: number;
  /** base da comissão (líquido de affiliate-net), em centavos da moeda da venda */
  netCents: number;
  /** créditos entregues por esta compra */
  credits: number;
  /** moeda da venda (USD, BRL, EUR) */
  currency: string | null | undefined;
  /** câmbio USD→BRL (só para venda em real) */
  fxUsdBrl?: number | null;
}

/** Unidades da moeda da venda por dólar de custo (EUR conta 1:1, o que só superestima o custo). null = desconhecida. */
function usdToSaleCurrency(currency: string | null | undefined, fxUsdBrl: number | null | undefined): number | null {
  const code = (currency ?? '').trim().toUpperCase();
  if (code === 'USD' || code === 'EUR') return 1;
  if (code === 'BRL') {
    return typeof fxUsdBrl === 'number' && Number.isFinite(fxUsdBrl) && fxUsdBrl > 0 ? fxUsdBrl : DEFAULT_FX_USD_BRL;
  }
  return null;
}

/**
 * Teto de prejuízo zero de UM pack, em % do líquido (a base da comissão), sobre o total pago a afiliados
 * (direta + 2º nível): floor((preço − taxa PP 10% − US$ 1,50 − imposto 6% − créditos × US$ 0,000805) ÷ líquido).
 * Margem ≤ 0 = 0. Dado faltando ou moeda desconhecida = null (quem chama cai na regra de hoje).
 */
export function packZeroLossCapPercent(input: PackZeroLossInput): number | null {
  const rate = usdToSaleCurrency(input.currency, input.fxUsdBrl);
  if (rate === null) return null;
  const { amountCents, netCents, credits } = input;
  if (!Number.isFinite(amountCents) || !Number.isFinite(netCents) || !Number.isFinite(credits)) return null;
  if (amountCents <= 0 || netCents <= 0 || credits < 0) return null;
  const marginCents =
    amountCents -
    amountCents * PACK_WORST_CASE.gatewayFeeRate -
    PACK_WORST_CASE.gatewayFeeFixedUsdCents * rate -
    amountCents * PACK_WORST_CASE.taxRate -
    credits * PACK_WORST_CASE.creditCostUsdCents * rate;
  if (marginCents <= 0) return 0;
  return Math.max(0, Math.floor((marginCents * 100) / netCents));
}
