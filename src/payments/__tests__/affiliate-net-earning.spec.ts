import { Logger } from '@nestjs/common';
import { PaymentsService } from '../payments.service';
import { resetAffiliateGatewayFeeWarnings } from '../../affiliates/affiliate-net';

/**
 * Comissão de afiliado sobre o líquido de cada gateway. Sem a env
 * AFFILIATE_GATEWAY_FEE_PERCENT a conta é a de sempre (taxa da Stripe em toda venda);
 * com ela, só o gateway citado muda. A comissão passa a guardar moeda e gateway.
 */
describe('PaymentsService · base líquida da comissão por gateway', () => {
  const ORIGINAL_FEES = process.env.AFFILIATE_GATEWAY_FEE_PERCENT;
  const ORIGINAL_RECURRING = process.env.AFFILIATE_RECURRING_MONTHS;
  const plan = { id: 'plan-pro', slug: 'pro', name: 'Pro', creditsPerMonth: 30000, billingInterval: 'month' };

  beforeEach(() => {
    delete process.env.AFFILIATE_RECURRING_MONTHS;
    resetAffiliateGatewayFeeWarnings();
  });

  afterEach(() => {
    if (ORIGINAL_FEES === undefined) delete process.env.AFFILIATE_GATEWAY_FEE_PERCENT;
    else process.env.AFFILIATE_GATEWAY_FEE_PERCENT = ORIGINAL_FEES;
    if (ORIGINAL_RECURRING === undefined) delete process.env.AFFILIATE_RECURRING_MONTHS;
    else process.env.AFFILIATE_RECURRING_MONTHS = ORIGINAL_RECURRING;
  });

  function setup(affiliate: Record<string, unknown> | null = { id: 'aff-1', isActive: true, commissionPercent: 30 }) {
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      payment: {
        findFirst: jest.fn(async () => null),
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
      affiliate: { findUnique: jest.fn(async () => affiliate) },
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
    return { service, tx, earningData };
  }

  const sale = {
    userId: 'user-1',
    planId: 'plan-pro',
    saleCode: 'PPCPMTB999',
    subscriptionCode: 'PPSUB1',
    amountCents: 3990,
    currency: 'usd',
    referredByCode: 'PARCEIRA',
  };

  it('sem a env: taxa da Stripe, como sempre, e a comissão guarda moeda e gateway', async () => {
    delete process.env.AFFILIATE_GATEWAY_FEE_PERCENT;
    const { service, earningData } = setup();

    await service.activateOrRenewPerfectpaySubscription(sale);

    expect(earningData()).toEqual({
      affiliateId: 'aff-1',
      paymentId: 'pay-1',
      userId: 'user-1',
      amountCents: 3792,
      commissionCents: 1138,
      currency: 'USD',
      provider: 'perfectpay',
      status: 'PENDING',
      level: 1,
    });
  });

  it('com a env: Perfect Pay desconta a taxa dela (20%)', async () => {
    process.env.AFFILIATE_GATEWAY_FEE_PERCENT = 'perfectpay:20,cakto:6';
    const { service, earningData } = setup();

    await service.activateOrRenewPerfectpaySubscription(sale);

    expect(earningData()).toMatchObject({
      amountCents: 3192,
      commissionCents: 958,
      currency: 'USD',
      provider: 'perfectpay',
    });
  });

  it('com a env: Cakto em real usa a taxa da Cakto', async () => {
    process.env.AFFILIATE_GATEWAY_FEE_PERCENT = 'perfectpay:20,cakto:6';
    const { service, earningData } = setup();

    await service.activateOrRenewPerfectpaySubscription({
      ...sale,
      saleCode: 'cakto-1',
      amountCents: 9990,
      currency: 'brl',
      provider: 'cakto',
    });

    // 9990 − 6% (599) = 9391; 30% = 2817
    expect(earningData()).toMatchObject({
      amountCents: 9391,
      commissionCents: 2817,
      currency: 'BRL',
      provider: 'cakto',
    });
  });

  it('gateway fora da env fica na fórmula de sempre', async () => {
    process.env.AFFILIATE_GATEWAY_FEE_PERCENT = 'perfectpay:20';
    const { service, earningData } = setup();

    await service.activateOrRenewPerfectpaySubscription({ ...sale, provider: 'cakto', currency: 'brl' });

    expect(earningData()).toMatchObject({ amountCents: 3792, commissionCents: 1138, provider: 'cakto' });
  });

  it('env com lixo não muda a conta', async () => {
    process.env.AFFILIATE_GATEWAY_FEE_PERCENT = 'perfectpay:abc,cakto:99';
    const { service, earningData } = setup();

    await service.activateOrRenewPerfectpaySubscription(sale);

    expect(earningData()).toMatchObject({ amountCents: 3792, commissionCents: 1138 });
  });

  it('env com lixo: um aviso no log por valor da env, não um por venda', async () => {
    process.env.AFFILIATE_GATEWAY_FEE_PERCENT = 'perfectpay:20%,cakto:6';
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      for (const saleCode of ['PP-1', 'PP-2', 'PP-3']) {
        const { service } = setup();
        await service.activateOrRenewPerfectpaySubscription({ ...sale, saleCode });
      }

      const feeWarnings = warn.mock.calls.filter(([message]) =>
        String(message).includes('AFFILIATE_GATEWAY_FEE_PERCENT'),
      );
      expect(feeWarnings).toHaveLength(1);
      expect(String(feeWarnings[0][0])).toContain('"perfectpay:20%"');
    } finally {
      warn.mockRestore();
    }
  });

  it('autoindicação: afiliado que paga com o próprio código não recebe comissão', async () => {
    const own = setup({ id: 'aff-1', userId: 'user-1', isActive: true, commissionPercent: 30 });
    await own.service.activateOrRenewPerfectpaySubscription(sale);
    expect(own.tx.affiliateEarning.create).not.toHaveBeenCalled();
    expect((own.tx.affiliate.findUnique.mock.calls as any[][])[0][0].select).toMatchObject({ userId: true });

    // Afiliado de outra pessoa (ou sem conta ligada) segue recebendo.
    const other = setup({ id: 'aff-1', userId: 'user-9', isActive: true, commissionPercent: 30 });
    await other.service.activateOrRenewPerfectpaySubscription(sale);
    expect(other.tx.affiliateEarning.create).toHaveBeenCalledTimes(1);

    const unlinked = setup({ id: 'aff-1', userId: null, isActive: true, commissionPercent: 30 });
    await unlinked.service.activateOrRenewPerfectpaySubscription(sale);
    expect(unlinked.tx.affiliateEarning.create).toHaveBeenCalledTimes(1);
  });

  it('afiliado inativo ou inexistente não gera comissão', async () => {
    process.env.AFFILIATE_GATEWAY_FEE_PERCENT = 'perfectpay:20';

    const inactive = setup({ id: 'aff-1', isActive: false, commissionPercent: 30 });
    await inactive.service.activateOrRenewPerfectpaySubscription(sale);
    expect(inactive.tx.affiliateEarning.create).not.toHaveBeenCalled();

    const missing = setup(null);
    await missing.service.activateOrRenewPerfectpaySubscription(sale);
    expect(missing.tx.affiliateEarning.create).not.toHaveBeenCalled();
  });

  describe('AFFILIATE_PAYOUT_CAPS=on: grava o que o fechamento paga', () => {
    beforeEach(() => {
      delete process.env.AFFILIATE_GATEWAY_FEE_PERCENT;
      process.env.AFFILIATE_PAYOUT_CAPS = 'on';
    });
    afterEach(() => {
      delete process.env.AFFILIATE_PAYOUT_CAPS;
    });

    it('Pro em dólar: 10% do valor sem os 20% do gateway', async () => {
      const { service, earningData } = setup();
      await service.activateOrRenewPerfectpaySubscription(sale);
      expect(earningData()).toMatchObject({ amountCents: 3192, commissionCents: 319 });
    });

    it('Pro em real: 4% do valor sem os 6% da Cakto', async () => {
      const { service, earningData } = setup();
      await service.activateOrRenewPerfectpaySubscription({ ...sale, amountCents: 17990, currency: 'brl', provider: 'cakto' });
      // a fórmula de sempre dá 17233 de líquido; a da casa dá 16911
      expect(earningData()).toMatchObject({ amountCents: 16911, commissionCents: 676, currency: 'BRL' });
    });

    it('plano que não comissiona fica gravado com 0: o cliente conta no painel e o presente sai', async () => {
      const { service, earningData } = setup();
      await service.activateOrRenewPerfectpaySubscription({ ...sale, amountCents: 5490 });
      expect(earningData()).toMatchObject({ commissionCents: 0, status: 'PENDING', level: 1 });
    });

    it('o % do afiliado segue valendo quando é menor que o teto; afiliado a 0% não grava nada', async () => {
      const low = setup({ id: 'aff-1', isActive: true, commissionPercent: 1 });
      await low.service.activateOrRenewPerfectpaySubscription(sale);
      expect(low.earningData()).toMatchObject({ commissionCents: 32 });

      const zero = setup({ id: 'aff-1', isActive: true, commissionPercent: 0 });
      await zero.service.activateOrRenewPerfectpaySubscription(sale);
      expect(zero.tx.affiliateEarning.create).not.toHaveBeenCalled();
    });
  });
});
