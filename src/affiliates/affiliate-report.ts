import { resolveEarningCurrency } from './affiliate-currency';
import { AFFILIATE_EARNING_LEVEL_PARENT } from './affiliate-second-level';
import { normalizeUtmSource } from '../common/utils/referrer-source';
import type { AffiliateReportGroup } from './dto/affiliate-portal-query.dto';

/** Contas do relatório do afiliado, sem banco: período em UTC, baldes por dia ou mês e quebra por rede do link. */
export const AFFILIATE_REPORT_MAX_DAYS = 366;

/** Indicado que entrou sem a rede do link gravada (convite antigo, ou outra origem por cima). */
export const AFFILIATE_SOURCE_OTHER = 'other';
/** Comissão de 2º nível: não veio de um link deste afiliado, veio de um afiliado que ele trouxe. */
export const AFFILIATE_SOURCE_SECOND_LEVEL = 'level2';

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NET_RE = /^[a-z0-9_-]{1,20}$/;

export interface AffiliateReportPeriod {
  start: Date;
  /** Primeiro instante fora do período (o dia `to` entra inteiro). */
  end: Date;
  groupBy: AffiliateReportGroup;
}

interface UserOrigin {
  utmSource: string | null;
  utmMedium: string | null;
}

export interface AffiliateReportRows {
  clicks: Array<{ createdAt: Date; action: string | null }>;
  referrals: Array<{ createdAt: Date } & UserOrigin>;
  earnings: Array<{
    createdAt: Date;
    commissionCents: number;
    currency: string | null;
    level: number | null;
    userId: string;
    payment: { currency: string } | null;
    user: UserOrigin | null;
  }>;
  /** Clientes cuja 1ª comissão caiu no período. */
  newCustomers: Array<{ userId: string; firstEarningAt: Date }>;
}

export interface AffiliateReportMetrics {
  clicks: number;
  referrals: number;
  customers: number;
  earnings: Array<{ currency: string; cents: number }>;
}

export interface AffiliateReport {
  totals: AffiliateReportMetrics;
  series: Array<{ date: string } & AffiliateReportMetrics>;
  sources: Array<{ source: string } & AffiliateReportMetrics>;
}

/** Meia-noite UTC da data, ou null se ela não existe no calendário (2026-02-30). */
function parseUtcDate(value: string): Date | null {
  if (!DATE_RE.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) &&
    date.toISOString().slice(0, 10) === value
    ? date
    : null;
}

/** Período válido, ou null: data inexistente, começo depois do fim ou mais de 366 dias. */
export function parseAffiliateReportPeriod(
  from: string,
  to: string,
  groupBy: AffiliateReportGroup,
): AffiliateReportPeriod | null {
  const start = parseUtcDate(from);
  const lastDay = parseUtcDate(to);
  if (!start || !lastDay) return null;

  const days = (lastDay.getTime() - start.getTime()) / DAY_MS + 1;
  if (days < 1 || days > AFFILIATE_REPORT_MAX_DAYS) return null;
  return { start, end: new Date(lastDay.getTime() + DAY_MS), groupBy };
}

/** Rede do link de onde o indicado veio; null quando o cadastro não traz a marca do link de afiliado. */
export function affiliateLinkNet(
  origin: UserOrigin | null | undefined,
): string | null {
  if (normalizeUtmSource(origin?.utmSource) !== 'aff') return null;
  const net = normalizeUtmSource(origin?.utmMedium);
  return net && NET_RE.test(net) ? net : null;
}

class MetricsBucket {
  clicks = 0;
  referrals = 0;
  customers = 0;
  private readonly centsByCurrency = new Map<string, number>();

  addMoney(currency: string, cents: number): void {
    this.centsByCurrency.set(
      currency,
      (this.centsByCurrency.get(currency) ?? 0) + cents,
    );
  }

  currencies(): string[] {
    return [...this.centsByCurrency.keys()].sort();
  }

  /** Com as moedas do período inteiro, dia sem ganho sai com zero em cada uma. */
  toMetrics(currencies: string[]): AffiliateReportMetrics {
    return {
      clicks: this.clicks,
      referrals: this.referrals,
      customers: this.customers,
      earnings: currencies.map((currency) => ({
        currency,
        cents: this.centsByCurrency.get(currency) ?? 0,
      })),
    };
  }
}

export function buildAffiliateReport(
  period: AffiliateReportPeriod,
  rows: AffiliateReportRows,
): AffiliateReport {
  const dateLength =
    period.groupBy === 'month' ? 'YYYY-MM'.length : 'YYYY-MM-DD'.length;
  const dateKey = (at: Date) => at.toISOString().slice(0, dateLength);

  const totals = new MetricsBucket();
  const byDate = new Map<string, MetricsBucket>();
  const bySource = new Map<string, MetricsBucket>();
  for (
    let at = period.start.getTime();
    at < period.end.getTime();
    at += DAY_MS
  ) {
    const key = dateKey(new Date(at));
    if (!byDate.has(key)) byDate.set(key, new MetricsBucket());
  }

  const bucketsFor = (at: Date, source: string): MetricsBucket[] => {
    const dateBucket = byDate.get(dateKey(at));
    const sourceBucket = bySource.get(source) ?? new MetricsBucket();
    bySource.set(source, sourceBucket);
    return dateBucket
      ? [totals, dateBucket, sourceBucket]
      : [totals, sourceBucket];
  };

  for (const click of rows.clicks) {
    const source =
      click.action && NET_RE.test(click.action)
        ? click.action
        : AFFILIATE_SOURCE_OTHER;
    for (const bucket of bucketsFor(click.createdAt, source))
      bucket.clicks += 1;
  }

  for (const referral of rows.referrals) {
    const source = affiliateLinkNet(referral) ?? AFFILIATE_SOURCE_OTHER;
    for (const bucket of bucketsFor(referral.createdAt, source))
      bucket.referrals += 1;
  }

  const sourceByCustomer = new Map<string, string>();
  for (const earning of rows.earnings) {
    const isSecondLevel = earning.level === AFFILIATE_EARNING_LEVEL_PARENT;
    const source = isSecondLevel
      ? AFFILIATE_SOURCE_SECOND_LEVEL
      : (affiliateLinkNet(earning.user) ?? AFFILIATE_SOURCE_OTHER);
    if (!isSecondLevel) sourceByCustomer.set(earning.userId, source);

    const currency = resolveEarningCurrency(
      earning.currency,
      earning.payment?.currency,
    );
    for (const bucket of bucketsFor(earning.createdAt, source))
      bucket.addMoney(currency, earning.commissionCents);
  }

  for (const customer of rows.newCustomers) {
    const source =
      sourceByCustomer.get(customer.userId) ?? AFFILIATE_SOURCE_OTHER;
    for (const bucket of bucketsFor(customer.firstEarningAt, source))
      bucket.customers += 1;
  }

  const currencies = totals.currencies();
  return {
    totals: totals.toMetrics(currencies),
    series: [...byDate].map(([date, bucket]) => ({
      date,
      ...bucket.toMetrics(currencies),
    })),
    sources: [...bySource]
      .map(([source, bucket]) => ({
        source,
        ...bucket.toMetrics(bucket.currencies()),
      }))
      .sort(
        (a, b) =>
          b.customers - a.customers ||
          b.referrals - a.referrals ||
          b.clicks - a.clicks ||
          a.source.localeCompare(b.source),
      ),
  };
}
