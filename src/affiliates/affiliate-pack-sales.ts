import {
  CurrencyCommissionTotals,
  EarningCurrencySlice,
  resolveEarningCurrency,
  summarizeByCurrency,
} from './affiliate-currency';
import { AFFILIATE_EARNING_LEVEL_DIRECT } from './affiliate-second-level';

/**
 * Vendas do Pack 300+ Prompts no painel do afiliado, sem banco.
 *
 * Quem calcula e paga essa comissão é o cockpit (35% do líquido da Perfect Pay, lançada no 8º dia, paga no fechamento
 * do dia 10). Ele manda a lista completa para a tabela `affiliate_pack_sales` e aqui ela só vira exibição: nada disto
 * entra no fechamento nem nas comissões da plataforma.
 */

/** Tabela única do dono (01/12/2026). Venda anterior ao corte pode vir com outro percentual gravado. */
export const PACK_COMMISSION_PERCENT = 35;
export const PACK_PRODUCT_NAME = 'Pack 300+ Prompts';
export const PACK_EARNING_KIND = 'prompt_pack';
/** Rede do link curto do Pack (/r/CODIGO/pack) no relatório. */
export const PACK_REPORT_SOURCE = 'pack';

export const PACK_SALE_STATUSES = ['MATURING', 'AVAILABLE', 'PAID', 'REVERSED'] as const;
export type PackSaleStatus = (typeof PACK_SALE_STATUSES)[number];
export const PACK_SALE_CURRENCIES = ['USD', 'BRL'] as const;
export const PACK_SALES_MAX_ITEMS = 5000;
export const PACK_MAX_CENTS = 10_000_000;
export const PACK_OPAQUE_REF_PATTERN = /^[a-f0-9]{24}$/;
export const PACK_AFFILIATE_CODE_PATTERN = /^[A-Za-z0-9_-]{2,24}$/;

export interface PackSaleRow {
  saleRef: string;
  buyerRef: string | null;
  currency: string;
  saleAmountCents: number;
  netAmountCents: number;
  commissionPercent: number;
  commissionCents: number;
  status: string;
  approvedAt: Date;
  paidAt: Date | null;
}

/** Colunas que o painel lê da tabela. */
export const PACK_SALE_SELECT = {
  saleRef: true,
  buyerRef: true,
  currency: true,
  saleAmountCents: true,
  netAmountCents: true,
  commissionPercent: true,
  commissionCents: true,
  status: true,
  approvedAt: true,
  paidAt: true,
} as const;

/** Mais nova primeiro, como as comissões da plataforma. */
export const PACK_SALE_ORDER = [{ approvedAt: 'desc' as const }, { saleRef: 'desc' as const }];

export interface PackEarningView {
  id: string;
  kind: typeof PACK_EARNING_KIND;
  product: string;
  amountCents: number;
  saleAmountCents: number;
  commissionCents: number;
  commissionPercent: number;
  currency: string;
  status: string;
  paidAt: Date | null;
  createdAt: Date;
  level: number;
  user: null;
  payment: null;
}

export type PackCurrencyTotals = Omit<CurrencyCommissionTotals, 'currency'> & { currency: string; sales: number };

export interface PackSummary {
  percent: number;
  /** Vendas não canceladas. */
  sales: number;
  /** Compradores distintos entre as vendas não canceladas. */
  customers: number;
  byCurrency: PackCurrencyTotals[];
}

/** Os mesmos totais do `summary` do GET me, para somar aos da plataforma. */
export interface PackSummaryTotals {
  totalPayments: number;
  payingUsers: number;
  totalRevenueCents: number;
  totalCommissionCents: number;
  pendingCommissionCents: number;
  availableCommissionCents: number;
  maturingCommissionCents: number;
  paidCommissionCents: number;
}

/** Cancelada (reembolso, contestação, disputa) não soma em nenhum total. */
export function isCountedPackSale(row: Pick<PackSaleRow, 'status'>): boolean {
  return row.status !== 'REVERSED';
}

/** Comprador para contar cliente distinto; sem comprador conhecido, cada venda é um. */
export function packCustomerKey(row: Pick<PackSaleRow, 'buyerRef' | 'saleRef'>): string {
  return row.buyerRef ?? row.saleRef;
}

export function countPackCustomers(rows: PackSaleRow[]): number {
  return new Set(rows.filter(isCountedPackSale).map(packCustomerKey)).size;
}

export function packEarningView(row: PackSaleRow): PackEarningView {
  return {
    id: `pack_${row.saleRef}`,
    kind: PACK_EARNING_KIND,
    product: PACK_PRODUCT_NAME,
    amountCents: row.netAmountCents,
    saleAmountCents: row.saleAmountCents,
    commissionCents: row.commissionCents,
    commissionPercent: row.commissionPercent,
    currency: resolveEarningCurrency(row.currency),
    status: row.status,
    paidAt: row.paidAt,
    createdAt: row.approvedAt,
    level: AFFILIATE_EARNING_LEVEL_DIRECT,
    user: null,
    payment: null,
  };
}

/**
 * Venda do Pack na forma das fatias da plataforma: a receber (AVAILABLE) = pendente madura, em maturação = pendente
 * ainda no prazo. Cancelada fica de fora.
 */
export function packCurrencySlices(rows: PackSaleRow[]): EarningCurrencySlice[] {
  return rows.filter(isCountedPackSale).map((row) => ({
    currency: row.currency,
    status: row.status === 'PAID' ? 'PAID' : 'PENDING',
    matured: row.status === 'AVAILABLE',
    amountCents: row.netAmountCents,
    commissionCents: row.commissionCents,
  }));
}

export function summarizePackTotals(rows: PackSaleRow[]): PackSummaryTotals {
  const totals: PackSummaryTotals = {
    totalPayments: 0,
    payingUsers: countPackCustomers(rows),
    totalRevenueCents: 0,
    totalCommissionCents: 0,
    pendingCommissionCents: 0,
    availableCommissionCents: 0,
    maturingCommissionCents: 0,
    paidCommissionCents: 0,
  };
  for (const row of rows.filter(isCountedPackSale)) {
    totals.totalPayments += 1;
    totals.totalRevenueCents += row.netAmountCents;
    totals.totalCommissionCents += row.commissionCents;
    if (row.status === 'PAID') {
      totals.paidCommissionCents += row.commissionCents;
    } else {
      totals.pendingCommissionCents += row.commissionCents;
      if (row.status === 'AVAILABLE') totals.availableCommissionCents += row.commissionCents;
      else totals.maturingCommissionCents += row.commissionCents;
    }
  }
  return totals;
}

export function summarizePackSales(rows: PackSaleRow[]): PackSummary {
  const counted = rows.filter(isCountedPackSale);
  const salesByCurrency = new Map<string, number>();
  for (const row of counted) {
    const currency = resolveEarningCurrency(row.currency);
    salesByCurrency.set(currency, (salesByCurrency.get(currency) ?? 0) + 1);
  }
  return {
    percent: PACK_COMMISSION_PERCENT,
    sales: counted.length,
    customers: countPackCustomers(rows),
    byCurrency: summarizeByCurrency(packCurrencySlices(rows)).map((totals) => ({
      currency: totals.currency,
      sales: salesByCurrency.get(totals.currency) ?? 0,
      totalRevenueCents: totals.totalRevenueCents,
      totalCommissionCents: totals.totalCommissionCents,
      pendingCommissionCents: totals.pendingCommissionCents,
      availableCommissionCents: totals.availableCommissionCents,
      maturingCommissionCents: totals.maturingCommissionCents,
      paidCommissionCents: totals.paidCommissionCents,
    })),
  };
}

/** Situação do filtro do painel → status do Pack; `all` traz todos, inclusive a cancelada. */
export function packStatusesForState(state: 'all' | 'maturing' | 'available' | 'paid'): PackSaleStatus[] | null {
  if (state === 'maturing') return ['MATURING'];
  if (state === 'available') return ['AVAILABLE'];
  if (state === 'paid') return ['PAID'];
  return null;
}

/**
 * Junta duas listas já ordenadas da mais nova para a mais antiga sem mexer na ordem interna de cada uma (a do banco)
 * e corta a página. Cada lista precisa trazer pelo menos as `page * perPage` primeiras linhas da sua fonte. Mesmo
 * instante: a da plataforma vem antes.
 */
export function mergeNewestFirstPage<A extends { createdAt: Date }, B extends { createdAt: Date }>(
  platform: A[],
  pack: B[],
  page: number,
  perPage: number,
): Array<A | B> {
  const end = page * perPage;
  const merged: Array<A | B> = [];
  let platformIndex = 0;
  let packIndex = 0;
  while (merged.length < end && (platformIndex < platform.length || packIndex < pack.length)) {
    const nextPlatform = platform[platformIndex];
    const nextPack = pack[packIndex];
    if (nextPack === undefined || (nextPlatform !== undefined && nextPlatform.createdAt.getTime() >= nextPack.createdAt.getTime())) {
      merged.push(nextPlatform);
      platformIndex += 1;
    } else {
      merged.push(nextPack);
      packIndex += 1;
    }
  }
  return merged.slice((page - 1) * perPage, end);
}

export interface AffiliatePayoutGroup {
  currency: string;
  amountCents: number;
  periodFrom: Date;
  periodTo: Date;
  paidAt: Date;
  commissions: number;
}

/** Chave do pagamento: dia UTC em que foi pago + moeda. */
export function payoutGroupKey(paidAt: Date, currency: string): string {
  return `${paidAt.toISOString().slice(0, 10)}:${currency}`;
}

/** Soma um lote pago no grupo do mesmo dia e moeda (cria o grupo se não existir). */
export function addToPayoutGroup(
  groups: Map<string, AffiliatePayoutGroup>,
  entry: AffiliatePayoutGroup,
): void {
  const key = payoutGroupKey(entry.paidAt, entry.currency);
  const group = groups.get(key);
  if (!group) {
    groups.set(key, { ...entry });
    return;
  }
  group.amountCents += entry.amountCents;
  group.commissions += entry.commissions;
  if (entry.periodFrom < group.periodFrom) group.periodFrom = entry.periodFrom;
  if (entry.periodTo > group.periodTo) group.periodTo = entry.periodTo;
  if (entry.paidAt > group.paidAt) group.paidAt = entry.paidAt;
}

/** Pack pago entra no pagamento do dia (UTC) e moeda; se a plataforma pagou no mesmo dia e moeda, soma no mesmo. */
export function addPackPayouts(groups: Map<string, AffiliatePayoutGroup>, rows: PackSaleRow[]): void {
  for (const row of rows) {
    if (row.status !== 'PAID' || !row.paidAt) continue;
    addToPayoutGroup(groups, {
      currency: resolveEarningCurrency(row.currency),
      amountCents: row.commissionCents,
      periodFrom: row.approvedAt,
      periodTo: row.approvedAt,
      paidAt: row.paidAt,
      commissions: 1,
    });
  }
}

export function sortPayoutGroups(groups: Iterable<AffiliatePayoutGroup>): AffiliatePayoutGroup[] {
  return [...groups].sort(
    (a, b) => b.paidAt.getTime() - a.paidAt.getTime() || a.currency.localeCompare(b.currency),
  );
}

/** Linhas do Pack para o relatório: ganho na rede `pack` e cliente novo pela 1ª compra do comprador. */
export function packReportRows(rows: PackSaleRow[], period: { start: Date; end: Date }) {
  const counted = rows.filter(isCountedPackSale);
  const inPeriod = (at: Date) => at >= period.start && at < period.end;
  const userIdOf = (row: PackSaleRow) => `pack:${packCustomerKey(row)}`;

  const firstPurchaseByCustomer = new Map<string, Date>();
  for (const row of counted) {
    const userId = userIdOf(row);
    const first = firstPurchaseByCustomer.get(userId);
    if (!first || row.approvedAt < first) firstPurchaseByCustomer.set(userId, row.approvedAt);
  }

  return {
    earnings: counted
      .filter((row) => inPeriod(row.approvedAt))
      .map((row) => ({
        createdAt: row.approvedAt,
        commissionCents: row.commissionCents,
        currency: row.currency,
        level: AFFILIATE_EARNING_LEVEL_DIRECT,
        userId: userIdOf(row),
        payment: null,
        user: { utmSource: 'aff', utmMedium: PACK_REPORT_SOURCE },
      })),
    newCustomers: [...firstPurchaseByCustomer]
      .filter(([, firstEarningAt]) => inPeriod(firstEarningAt))
      .map(([userId, firstEarningAt]) => ({ userId, firstEarningAt })),
  };
}

/** Item do corpo da rota admin já validado pelo DTO (formato, faixas e enum). */
export interface PackSaleInput {
  saleRef: string;
  buyerRef?: string | null;
  affiliateCode: string;
  currency: string;
  saleAmountCents: number;
  netAmountCents: number;
  commissionPercent: number;
  commissionCents: number;
  status: string;
  approvedAt: string;
  paidAt?: string | null;
}

export type PackSaleRecord = PackSaleRow & { affiliateId: string };

/** O que o DTO não confere sozinho: venda repetida no corpo e comissão ≤ líquido ≤ bruto. Null = corpo válido. */
export function findPackSalesBodyError(sales: PackSaleInput[]): string | null {
  const seen = new Set<string>();
  for (const sale of sales) {
    if (seen.has(sale.saleRef)) return `saleRef repetido no corpo: ${sale.saleRef}`;
    seen.add(sale.saleRef);
    if (sale.commissionCents > sale.netAmountCents || sale.netAmountCents > sale.saleAmountCents) {
      return `Venda ${sale.saleRef}: a comissão não pode passar do líquido, nem o líquido do bruto`;
    }
  }
  return null;
}

export function toPackSaleRecord(sale: PackSaleInput, affiliateId: string): PackSaleRecord {
  return {
    affiliateId,
    saleRef: sale.saleRef,
    buyerRef: sale.buyerRef ?? null,
    currency: sale.currency,
    saleAmountCents: sale.saleAmountCents,
    netAmountCents: sale.netAmountCents,
    commissionPercent: sale.commissionPercent,
    commissionCents: sale.commissionCents,
    status: sale.status,
    approvedAt: new Date(sale.approvedAt),
    paidAt: sale.paidAt ? new Date(sale.paidAt) : null,
  };
}

/** A sincronização de hora em hora só escreve a linha que mudou. */
export function packSaleChanged(stored: PackSaleRecord, next: PackSaleRecord): boolean {
  return (
    stored.affiliateId !== next.affiliateId ||
    stored.buyerRef !== next.buyerRef ||
    stored.currency !== next.currency ||
    stored.saleAmountCents !== next.saleAmountCents ||
    stored.netAmountCents !== next.netAmountCents ||
    stored.commissionPercent !== next.commissionPercent ||
    stored.commissionCents !== next.commissionCents ||
    stored.status !== next.status ||
    stored.approvedAt.getTime() !== next.approvedAt.getTime() ||
    (stored.paidAt?.getTime() ?? null) !== (next.paidAt?.getTime() ?? null)
  );
}
