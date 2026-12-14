import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { affiliateClickWhere } from './affiliate-clicks.service';
import {
  resolveEarningCurrency,
  summarizeByCurrency,
} from './affiliate-currency';
import {
  AFFILIATE_REPORT_MAX_DAYS,
  AffiliateReportPeriod,
  AffiliateReportRows,
  affiliateLinkNet,
  affiliateReportDates,
  buildAffiliateReport,
  parseAffiliateReportPeriod,
} from './affiliate-report';
import { DIRECT_LEVEL_WHERE } from './affiliate-second-level';
import {
  AffiliatePayoutGroup,
  addPackPayouts,
  addToPayoutGroup,
  countPackCustomers,
  mergeNewestFirstPage,
  packCurrencySlices,
  packEarningView,
  packReportRows,
  packStatusesForState,
  sortPayoutGroups,
} from './affiliate-pack-sales';
import { AffiliatesService } from './affiliates.service';
import { maskCustomerName, maskEmail } from './mask-email';
import {
  AffiliateCommissionsQueryDto,
  AffiliateCommissionState,
  AffiliateReferralsQueryDto,
  AffiliateReferralState,
  AffiliateReportsQueryDto,
} from './dto/affiliate-portal-query.dto';

export const NOT_AFFILIATE_CODE = 'not_affiliate';
export const INVALID_PERIOD_CODE = 'invalid_period';

/** Linhas lidas por vez no relatório. */
const REPORT_BATCH_SIZE = 5000;

/** Todo cadastro nasce com uma assinatura ACTIVE do plano free: ela não faz da pessoa um cliente. */
const PAID_PLAN_ACTIVE_WHERE: Prisma.SubscriptionWhereInput = {
  status: 'ACTIVE',
  plan: { slug: { not: 'free' } },
};
const HAS_ACTIVE_PLAN: Prisma.UserWhereInput = {
  subscriptions: { some: PAID_PLAN_ACTIVE_WHERE },
};
/** Assinatura em que entrou dinheiro, mesmo que depois reembolsada (o reembolso volta o plano para o free). */
const HAD_PAID_PLAN: Prisma.UserWhereInput = {
  payments: {
    some: {
      type: 'SUBSCRIPTION',
      status: { in: ['COMPLETED', 'REFUNDED'] },
      amountCents: { gt: 0 },
    },
  },
};
const HAS_BOUGHT: Prisma.UserWhereInput = {
  payments: { some: { status: 'COMPLETED', amountCents: { gt: 0 } } },
};

/** Cada indicado cai em exatamente um destes; resolveReferralState é a mesma regra em memória. */
const REFERRAL_STATE_WHERE: Record<
  AffiliateReferralState,
  Prisma.UserWhereInput
> = {
  active: {
    OR: [HAS_ACTIVE_PLAN, { AND: [HAS_BOUGHT, { NOT: HAD_PAID_PLAN }] }],
  },
  cancelled: { AND: [HAD_PAID_PLAN, { NOT: HAS_ACTIVE_PLAN }] },
  signup: {
    AND: [
      { NOT: HAS_ACTIVE_PLAN },
      { NOT: HAD_PAID_PLAN },
      { NOT: HAS_BOUGHT },
    ],
  },
};

/** `payments` já vem só com o que entrou dinheiro (COMPLETED ou REFUNDED, valor maior que zero). */
function resolveReferralState(
  hasActivePlan: boolean,
  payments: Array<{ type: string; status: string }>,
): AffiliateReferralState {
  if (hasActivePlan) return 'active';
  if (payments.some((payment) => payment.type === 'SUBSCRIPTION'))
    return 'cancelled';
  return payments.some((payment) => payment.status === 'COMPLETED')
    ? 'active'
    : 'signup';
}

/** Chave estável para a lista da tela, sem entregar id interno. */
function opaqueKey(...parts: string[]): string {
  return createHash('sha256')
    .update(parts.join(':'))
    .digest('hex')
    .slice(0, 24);
}

interface PaidEarningsRow {
  paidAt: Date | null;
  _sum: { commissionCents: number | null };
  _count: { _all: number };
  _min: { createdAt: Date | null };
  _max: { createdAt: Date | null };
}

/**
 * Telas do painel do afiliado. Consultas em sequência, como no AffiliatesService: em paralelo estouram o pool do
 * Supabase em session mode.
 */
@Injectable()
export class AffiliatePortalService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly affiliatesService: AffiliatesService,
  ) {}

  async getStats(userId: string) {
    const affiliate = await this.requireAffiliate(userId);
    const clickWhere = affiliateClickWhere(affiliate.code);

    const clicks = await this.prisma.analyticsEvent.count({
      where: clickWhere,
    });
    // Sem clique, a busca do primeiro leria os cliques de todos os afiliados para não achar nada.
    const firstClick =
      clicks === 0
        ? null
        : await this.prisma.analyticsEvent.findFirst({
            where: clickWhere,
            orderBy: { createdAt: 'asc' },
            select: { createdAt: true },
          });
    const referrals = await this.prisma.user.count({
      where: { referredByCode: affiliate.code },
    });
    const customerRows = await this.prisma.affiliateEarning.groupBy({
      by: ['userId'],
      where: { affiliateId: affiliate.id, ...DIRECT_LEVEL_WHERE },
    });
    const packSales = await this.affiliatesService.loadPackSales({
      affiliateId: affiliate.id,
    });

    return {
      clicks,
      referrals,
      customers: customerRows.length + countPackCustomers(packSales),
      clicksSince: firstClick?.createdAt.toISOString() ?? null,
    };
  }

  async getReferrals(userId: string, query: AffiliateReferralsQueryDto) {
    const affiliate = await this.requireAffiliate(userId);
    const where: Prisma.UserWhereInput = {
      referredByCode: affiliate.code,
      ...(query.state !== 'all' && REFERRAL_STATE_WHERE[query.state]),
    };

    const total = await this.prisma.user.count({ where });
    const users = await this.prisma.user.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (query.page - 1) * query.perPage,
      take: query.perPage,
      select: {
        id: true,
        name: true,
        email: true,
        country: true,
        utmSource: true,
        utmMedium: true,
        createdAt: true,
        subscriptions: {
          where: PAID_PLAN_ACTIVE_WHERE,
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { plan: { select: { name: true } } },
        },
        payments: {
          where: {
            status: { in: ['COMPLETED', 'REFUNDED'] },
            amountCents: { gt: 0 },
          },
          orderBy: { createdAt: 'asc' },
          select: { type: true, status: true, createdAt: true },
        },
      },
    });

    const items = users.map((user) => {
      const state = resolveReferralState(
        user.subscriptions.length > 0,
        user.payments,
      );
      return {
        key: opaqueKey('referral', affiliate.id, user.id),
        state,
        customer:
          maskCustomerName(user.name, user.email) ?? maskEmail(user.email),
        country: user.country,
        plan: user.subscriptions[0]?.plan.name ?? null,
        customerSince:
          state === 'signup'
            ? null
            : (user.payments[0]?.createdAt.toISOString() ?? null),
        source: affiliateLinkNet(user),
        createdAt: user.createdAt.toISOString(),
      };
    });

    return { items, total, page: query.page, perPage: query.perPage };
  }

  async getCommissions(userId: string, query: AffiliateCommissionsQueryDto) {
    const affiliate = await this.requireAffiliate(userId);
    const where: Prisma.AffiliateEarningWhereInput = {
      affiliateId: affiliate.id,
      ...(query.state !== 'all' && this.commissionStateWhere(query.state)),
    };

    const packStatuses = packStatusesForState(query.state);
    const packWhere: Prisma.AffiliatePackSaleWhereInput = {
      affiliateId: affiliate.id,
      ...(packStatuses && { status: { in: packStatuses } }),
    };

    const platformTotal = await this.prisma.affiliateEarning.count({ where });
    const packTotal = await this.prisma.affiliatePackSale.count({
      where: packWhere,
    });
    // Sem venda do Pack no filtro, a página sai direto do banco, como sempre. Com Pack, cada fonte traz as primeiras
    // `page * perPage` linhas e a junção corta a página.
    const end = query.page * query.perPage;
    const earnings = await this.affiliatesService.listEarningViews(
      where,
      packTotal === 0
        ? { skip: (query.page - 1) * query.perPage, take: query.perPage }
        : { take: end },
    );
    const platformItems = earnings.map((earning) => ({
      ...earning,
      // `amountCents` é a base líquida da comissão; este é o preço que o cliente pagou.
      saleAmountCents: earning.payment?.amountCents ?? earning.amountCents,
    }));
    const items =
      packTotal === 0
        ? platformItems
        : mergeNewestFirstPage(
            platformItems,
            (
              await this.affiliatesService.loadPackSales(packWhere, {
                take: end,
              })
            ).map(packEarningView),
            query.page,
            query.perPage,
          );

    return {
      items,
      total: platformTotal + packTotal,
      page: query.page,
      perPage: query.perPage,
    };
  }

  async getPayouts(userId: string) {
    const affiliate = await this.requireAffiliate(userId);
    const packSales = await this.affiliatesService.loadPackSales({
      affiliateId: affiliate.id,
    });
    const payouts = await this.loadPayoutGroups(affiliate.id, (groups) =>
      addPackPayouts(groups, packSales),
    );
    const balances = summarizeByCurrency([
      ...(await this.affiliatesService.loadCurrencySlices({
        affiliateId: affiliate.id,
      })),
      ...packCurrencySlices(packSales),
    ]);

    return {
      items: payouts.map((payout) => ({
        key: opaqueKey(
          'payout',
          affiliate.id,
          payout.paidAt.toISOString().slice(0, 10),
          payout.currency,
        ),
        status: 'paid' as const,
        amountCents: payout.amountCents,
        currency: payout.currency,
        periodFrom: payout.periodFrom.toISOString(),
        periodTo: payout.periodTo.toISOString(),
        paidAt: payout.paidAt.toISOString(),
        commissions: payout.commissions,
      })),
      next: balances
        .filter((balance) => balance.pendingCommissionCents > 0)
        .map((balance) => ({
          currency: balance.currency,
          dueCents: balance.availableCommissionCents,
          maturingCents: balance.maturingCommissionCents,
        })),
    };
  }

  async getReports(userId: string, query: AffiliateReportsQueryDto) {
    const affiliate = await this.requireAffiliate(userId);
    const period = parseAffiliateReportPeriod(
      query.from,
      query.to,
      query.groupBy,
    );
    if (!period) {
      throw new BadRequestException({
        statusCode: 400,
        message: `Período inválido: datas AAAA-MM-DD, do início ao fim, no máximo ${AFFILIATE_REPORT_MAX_DAYS} dias`,
        error: 'Bad Request',
        code: INVALID_PERIOD_CODE,
      });
    }
    const inPeriod = { gte: period.start, lt: period.end };

    const clicks = await this.countClicks(affiliate.code, period);
    const referrals = await this.readInBatches((page) =>
      this.prisma.user.findMany({
        where: { referredByCode: affiliate.code, createdAt: inPeriod },
        select: { id: true, createdAt: true, utmSource: true, utmMedium: true },
        ...page,
      }),
    );
    const earnings = await this.readInBatches((page) =>
      this.prisma.affiliateEarning.findMany({
        where: { affiliateId: affiliate.id, createdAt: inPeriod },
        select: {
          id: true,
          createdAt: true,
          commissionCents: true,
          currency: true,
          level: true,
          userId: true,
          payment: { select: { currency: true } },
          user: { select: { utmSource: true, utmMedium: true } },
        },
        ...page,
      }),
    );
    // Cliente novo = a 1ª comissão da vida dele caiu no período (quem só renovou não conta de novo).
    const customerRows = await this.prisma.affiliateEarning.groupBy({
      by: ['userId'],
      where: { affiliateId: affiliate.id, ...DIRECT_LEVEL_WHERE },
      _min: { createdAt: true },
      having: { createdAt: { _min: inPeriod } },
    });
    // Pack 300+ Prompts: ganho na rede `pack`; o comprador entra como cliente novo na 1ª compra.
    const pack = packReportRows(
      await this.affiliatesService.loadPackSales({ affiliateId: affiliate.id }),
      period,
    );

    return buildAffiliateReport(period, {
      ...clicks,
      referrals,
      earnings: [...earnings, ...pack.earnings],
      newCustomers: [
        ...customerRows.flatMap((row) =>
          row._min.createdAt
            ? [{ userId: row.userId, firstEarningAt: row._min.createdAt }]
            : [],
        ),
        ...pack.newCustomers,
      ],
    });
  }

  private async requireAffiliate(
    userId: string,
  ): Promise<{ id: string; code: string }> {
    const affiliate = await this.prisma.affiliate.findFirst({
      where: { userId },
      select: { id: true, code: true },
    });
    if (!affiliate) {
      throw new NotFoundException({
        statusCode: 404,
        message: 'Você ainda não é afiliado',
        error: 'Not Found',
        code: NOT_AFFILIATE_CODE,
      });
    }
    return affiliate;
  }

  private commissionStateWhere(
    state: AffiliateCommissionState,
  ): Prisma.AffiliateEarningWhereInput {
    if (state === 'paid') return { status: 'PAID' };
    const cutoff = this.affiliatesService.maturationCutoff();
    return {
      status: 'PENDING',
      createdAt: state === 'available' ? { lte: cutoff } : { gt: cutoff },
    };
  }

  /**
   * Pagamentos já feitos: não existe tabela de saque, então é o dia em que as comissões foram marcadas como pagas, por
   * moeda. Comissão antiga (sem moeda gravada) usa a moeda do pagamento ligado, como em loadCurrencySlices.
   * `addExtra` põe nos mesmos grupos o que foi pago fora das comissões da plataforma (Pack 300+ Prompts).
   */
  private async loadPayoutGroups(
    affiliateId: string,
    addExtra: (groups: Map<string, AffiliatePayoutGroup>) => void = () => {},
  ): Promise<AffiliatePayoutGroup[]> {
    const paidWhere: Prisma.AffiliateEarningWhereInput = {
      affiliateId,
      status: 'PAID',
      paidAt: { not: null },
    };
    const aggregates = {
      _sum: { commissionCents: true },
      _count: { _all: true },
      _min: { createdAt: true },
      _max: { createdAt: true },
    } as const;
    const payoutsByDayAndCurrency = new Map<string, AffiliatePayoutGroup>();

    const add = (row: PaidEarningsRow, currency: string) => {
      if (!row.paidAt) return;
      addToPayoutGroup(payoutsByDayAndCurrency, {
        currency,
        amountCents: row._sum.commissionCents ?? 0,
        periodFrom: row._min.createdAt ?? row.paidAt,
        periodTo: row._max.createdAt ?? row.paidAt,
        paidAt: row.paidAt,
        commissions: row._count._all,
      });
    };

    const rows = await this.prisma.affiliateEarning.groupBy({
      by: ['paidAt', 'currency'],
      where: { ...paidWhere, currency: { not: null } },
      ...aggregates,
    });
    for (const row of rows) add(row, resolveEarningCurrency(row.currency));

    const legacyWhere: Prisma.AffiliateEarningWhereInput = {
      ...paidWhere,
      currency: null,
    };
    const legacyPaymentCurrencies = await this.prisma.payment.groupBy({
      by: ['currency'],
      where: { affiliateEarnings: { some: legacyWhere } },
    });
    for (const { currency: paymentCurrency } of legacyPaymentCurrencies) {
      const legacyRows = await this.prisma.affiliateEarning.groupBy({
        by: ['paidAt'],
        where: { ...legacyWhere, payment: { currency: paymentCurrency } },
        ...aggregates,
      });
      for (const row of legacyRows)
        add(row, resolveEarningCurrency(null, paymentCurrency));
    }

    addExtra(payoutsByDayAndCurrency);
    return sortPayoutGroups(payoutsByDayAndCurrency.values());
  }

  /**
   * Cliques do período contados pelo banco: um link viral não traz um milhão de linhas para a memória. Até um lote, lê só
   * as datas, numa consulta; acima disso, uma contagem por dia (ou mês).
   */
  private async countClicks(
    code: string,
    period: AffiliateReportPeriod,
  ): Promise<Pick<AffiliateReportRows, 'clicksBySource' | 'clicksByDate'>> {
    const whereIn = (start: Date, end: Date) => ({
      ...affiliateClickWhere(code),
      createdAt: { gte: start, lt: end },
    });

    const groups = await this.prisma.analyticsEvent.groupBy({
      by: ['action'],
      where: whereIn(period.start, period.end),
      _count: { _all: true },
    });
    const clicksBySource = groups.map((group) => ({
      action: group.action,
      count: group._count._all,
    }));
    const total = clicksBySource.reduce((sum, { count }) => sum + count, 0);
    if (total === 0) return { clicksBySource, clicksByDate: [] };

    if (total <= REPORT_BATCH_SIZE) {
      const rows = await this.prisma.analyticsEvent.findMany({
        where: whereIn(period.start, period.end),
        select: { createdAt: true },
        take: REPORT_BATCH_SIZE,
      });
      return {
        clicksBySource,
        clicksByDate: rows.map((row) => ({ at: row.createdAt, count: 1 })),
      };
    }

    const clicksByDate: AffiliateReportRows['clicksByDate'] = [];
    for (const { start, end } of affiliateReportDates(period)) {
      const count = await this.prisma.analyticsEvent.count({
        where: whereIn(start, end),
      });
      clicksByDate.push({ at: start, count });
    }
    return { clicksBySource, clicksByDate };
  }

  /** Lê tudo em lotes, do mais antigo para o mais novo: um afiliado com muita venda não vira uma consulta gigante. */
  private async readInBatches<T extends { id: string }>(
    readPage: (page: {
      take: number;
      orderBy: Array<{ createdAt: 'asc' } | { id: 'asc' }>;
      cursor?: { id: string };
      skip?: number;
    }) => Promise<T[]>,
  ): Promise<T[]> {
    const all: T[] = [];
    for (;;) {
      const last = all[all.length - 1];
      const batch = await readPage({
        take: REPORT_BATCH_SIZE,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        ...(last && { cursor: { id: last.id }, skip: 1 }),
      });
      // Um a um: o push(...lote) estoura a pilha com lote grande.
      for (const row of batch) all.push(row);
      if (batch.length < REPORT_BATCH_SIZE) return all;
    }
  }
}
