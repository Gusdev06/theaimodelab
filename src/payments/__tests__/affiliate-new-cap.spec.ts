import { PaymentsService } from '../payments.service';
import { resetAffiliateGatewayFeeWarnings } from '../../affiliates/affiliate-net';
import {
  isNewAffiliateForCap,
  newAffiliatePlanCapPercent,
  parseAffiliateCapNewSince,
} from '../../affiliates/affiliate-percent-by-plan';

/**
 * C25 (auditoria de brindes 29/11, verificação): teto que desconta os brindes da indicada (US$ 1,73), só para
 * afiliado criado a partir de AFFILIATE_CAP_NEW_SINCE. Quem já é afiliado não muda.
 */

const SINCE = '2026-12-01T03:00:00Z';

describe('newAffiliatePlanCapPercent · (margem do plano − 1,73) ÷ líquido', () => {
  it('Creator US$ 19,90 (12.000 cr, líquido 18,72) = 20; Pro US$ 39,90 (30.000 cr, líquido 37,92) = 16', () => {
    expect(newAffiliatePlanCapPercent('creator', { amountCents: 1990, netCents: 1872, planCredits: 12000, currency: 'USD' })).toBe(20);
    expect(newAffiliatePlanCapPercent('pro', { amountCents: 3990, netCents: 3792, planCredits: 30000, currency: 'USD' })).toBe(16);
  });

  it('Advanced e Studio = 0; produto fora da tabela (pack, anual) = null (não muda)', () => {
    expect(newAffiliatePlanCapPercent('advanced', { amountCents: 5490, netCents: 5232, planCredits: 50000, currency: 'USD' })).toBe(0);
    expect(newAffiliatePlanCapPercent('studio', { amountCents: 7990, netCents: 7633, planCredits: 80000, currency: 'USD' })).toBe(0);
    expect(newAffiliatePlanCapPercent('pack', { amountCents: 1299, netCents: 1208, planCredits: 2000, currency: 'USD' })).toBeNull();
    expect(newAffiliatePlanCapPercent('pro:year', { amountCents: 39900, netCents: 38270, planCredits: 30000, currency: 'USD' })).toBeNull();
    expect(newAffiliatePlanCapPercent(null, { amountCents: 1990, netCents: 1872, planCredits: 12000, currency: 'USD' })).toBeNull();
  });

  it('em real a conta da venda dá menos que a tabela: Creator R$ 89,90 fica em 6', () => {
    const cap = newAffiliatePlanCapPercent('creator', {
      amountCents: 8990,
      netCents: 8592,
      planCredits: 12000,
      currency: 'BRL',
      fxUsdBrl: 5.4,
    });
    expect(cap).toBe(6);
  });

  it('dado faltando ou moeda desconhecida: vale a tabela', () => {
    expect(newAffiliatePlanCapPercent('creator', { amountCents: 0, netCents: 0, planCredits: 12000, currency: 'USD' })).toBe(20);
    expect(newAffiliatePlanCapPercent('pro', { amountCents: 3990, netCents: 3792, planCredits: 30000, currency: 'JPY' })).toBe(16);
  });

  it('corte: só afiliado criado a partir da data; sem a env ou sem data, ninguém', () => {
    const since = parseAffiliateCapNewSince(SINCE);
    expect(isNewAffiliateForCap(new Date('2026-12-01T03:00:00Z'), since)).toBe(true);
    expect(isNewAffiliateForCap(new Date('2026-11-30T23:00:00Z'), since)).toBe(false);
    expect(isNewAffiliateForCap(new Date('2026-12-05'), null)).toBe(false);
    expect(isNewAffiliateForCap(undefined, since)).toBe(false);
    expect(parseAffiliateCapNewSince('')).toBeNull();
    expect(parseAffiliateCapNewSince('lixo')).toBeNull();
  });
});

describe('PaymentsService · teto do afiliado novo na venda de verdade', () => {
  const ORIGINAL = {
    since: process.env.AFFILIATE_CAP_NEW_SINCE,
    byPlan: process.env.AFFILIATE_PERCENT_BY_PLAN,
    fees: process.env.AFFILIATE_GATEWAY_FEE_PERCENT,
    recurring: process.env.AFFILIATE_RECURRING_MONTHS,
    level2: process.env.AFFILIATE_SECOND_LEVEL_PERCENT,
  };

  beforeEach(() => {
    for (const key of [
      'AFFILIATE_CAP_NEW_SINCE',
      'AFFILIATE_PERCENT_BY_PLAN',
      'AFFILIATE_GATEWAY_FEE_PERCENT',
      'AFFILIATE_RECURRING_MONTHS',
      'AFFILIATE_SECOND_LEVEL_PERCENT',
    ]) {
      delete process.env[key];
    }
    resetAffiliateGatewayFeeWarnings();
  });

  afterEach(() => {
    for (const [key, value] of [
      ['AFFILIATE_CAP_NEW_SINCE', ORIGINAL.since],
      ['AFFILIATE_PERCENT_BY_PLAN', ORIGINAL.byPlan],
      ['AFFILIATE_GATEWAY_FEE_PERCENT', ORIGINAL.fees],
      ['AFFILIATE_RECURRING_MONTHS', ORIGINAL.recurring],
      ['AFFILIATE_SECOND_LEVEL_PERCENT', ORIGINAL.level2],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function setup(opts: { slug: string; credits: number; affiliateCreatedAt: string; commissionPercent?: number }) {
    const plan = { id: `plan-${opts.slug}`, slug: opts.slug, name: opts.slug, creditsPerMonth: opts.credits, billingInterval: 'month' };
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      payment: {
        findFirst: jest.fn(async () => null),
        findUnique: jest.fn(async () => ({
          type: 'SUBSCRIPTION',
          subscription: {
            plan: { slug: opts.slug, basePlanSlug: null, billingInterval: 'month', creditsPerMonth: opts.credits },
          },
        })),
        create: jest.fn(async ({ data }: any) => ({ id: 'pay-1', ...data })),
      },
      subscription: {
        findFirst: jest.fn(async () => null),
        update: jest.fn(async ({ data }: any) => ({ id: 'sub-1', ...data })),
        updateMany: jest.fn(async () => ({ count: 0 })),
        create: jest.fn(async ({ data }: any) => ({ id: 'sub-1', ...data })),
      },
      creditBalance: { upsert: jest.fn(async () => ({})) },
      creditTransaction: { create: jest.fn(async () => ({})) },
      affiliate: {
        findUnique: jest.fn(async () => ({
          id: 'aff-1',
          isActive: true,
          commissionPercent: opts.commissionPercent ?? 30,
          parentAffiliateId: null,
          createdAt: new Date(opts.affiliateCreatedAt),
        })),
      },
      affiliateEarning: {
        findFirst: jest.fn(async () => null),
        create: jest.fn(async () => ({ id: 'ae-1' })),
      },
    };
    const prisma = {
      plan: { findUnique: jest.fn(async () => plan) },
      user: { findUnique: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const service = new PaymentsService(prisma as any, {} as any, {} as any, {} as any, {} as any);
    const earningData = () => (tx.affiliateEarning.create.mock.calls as any[][])[0]?.[0]?.data;
    return { service, tx, earningData, plan };
  }

  const sale = (planId: string, amountCents: number) => ({
    userId: 'user-1',
    planId,
    saleCode: 'PPCPMTB999',
    subscriptionCode: 'PPSUB1',
    amountCents,
    currency: 'usd',
    referredByCode: 'PARCEIRA',
  });

  it('sem a env: afiliado novo a 30% no Creator recebe 30% (igual hoje)', async () => {
    const { service, earningData } = setup({ slug: 'creator', credits: 12000, affiliateCreatedAt: '2026-12-05' });
    await service.activateOrRenewPerfectpaySubscription(sale('plan-creator', 1990));
    expect(earningData()).toEqual(expect.objectContaining({ amountCents: 1872, commissionCents: 562 }));
  });

  it('com a env: afiliado novo no Creator cai para 20%; no Pro para 16%', async () => {
    process.env.AFFILIATE_CAP_NEW_SINCE = SINCE;
    const creator = setup({ slug: 'creator', credits: 12000, affiliateCreatedAt: '2026-12-05' });
    await creator.service.activateOrRenewPerfectpaySubscription(sale('plan-creator', 1990));
    expect(creator.earningData()).toEqual(expect.objectContaining({ amountCents: 1872, commissionCents: 374 }));
    const pro = setup({ slug: 'pro', credits: 30000, affiliateCreatedAt: '2026-12-05' });
    await pro.service.activateOrRenewPerfectpaySubscription(sale('plan-pro', 3990));
    expect(pro.earningData()).toEqual(expect.objectContaining({ amountCents: 3792, commissionCents: 607 }));
  });

  it('com a env: afiliado novo no Studio não recebe comissão (teto 0)', async () => {
    process.env.AFFILIATE_CAP_NEW_SINCE = SINCE;
    const { service, tx } = setup({ slug: 'studio', credits: 80000, affiliateCreatedAt: '2026-12-05' });
    await service.activateOrRenewPerfectpaySubscription(sale('plan-studio', 7990));
    expect(tx.affiliateEarning.create).not.toHaveBeenCalled();
  });

  it('com a env: afiliado de antes da data segue a 30% (não muda quem já é afiliado)', async () => {
    process.env.AFFILIATE_CAP_NEW_SINCE = SINCE;
    const { service, earningData } = setup({ slug: 'creator', credits: 12000, affiliateCreatedAt: '2026-10-01' });
    await service.activateOrRenewPerfectpaySubscription(sale('plan-creator', 1990));
    expect(earningData()).toEqual(expect.objectContaining({ commissionCents: 562 }));
  });

  it('com a env: afiliado novo a 10% (abaixo do teto) segue a 10%', async () => {
    process.env.AFFILIATE_CAP_NEW_SINCE = SINCE;
    const { service, earningData } = setup({ slug: 'creator', credits: 12000, affiliateCreatedAt: '2026-12-05', commissionPercent: 10 });
    await service.activateOrRenewPerfectpaySubscription(sale('plan-creator', 1990));
    expect(earningData()).toEqual(expect.objectContaining({ commissionCents: 187 }));
  });
});
