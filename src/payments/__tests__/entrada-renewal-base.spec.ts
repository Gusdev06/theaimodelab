import { PaymentsService } from '../payments.service';
import { firstMonthRenewsOnBaseEnabled } from '../../plans/candy-vitrine';

/**
 * 1º mês de entrada do Creator (US$ 14,90 com 8.000 cr, depois US$ 19,90 com 12.000): na Perfect Pay é UM plano com
 * "valor da 1ª cobrança" menor, então toda renovação volta com o código e o PPSUB da entrada. Com
 * FIRST_MONTH_RENEWS_ON_BASE=on a 1ª renovação passa a assinatura para o plano cheio (basePlanSlug) e ela fica lá.
 */
describe('Entrada renova no plano cheio (FIRST_MONTH_RENEWS_ON_BASE)', () => {
  const ORIGINAL_ENV = { ...process.env };
  const DAY = 24 * 60 * 60 * 1000;

  const entrada = {
    id: 'plan-entrada',
    slug: 'creator-entrada',
    name: 'Creator 1st month',
    creditsPerMonth: 12000,
    billingInterval: 'month',
    basePlanSlug: 'creator',
  };
  const creator = { id: 'plan-creator', slug: 'creator', name: 'Creator', creditsPerMonth: 12000, billingInterval: 'month', basePlanSlug: null };

  type Sub = Record<string, unknown> | null;

  function setup(opts: {
    postbackPlan?: Record<string, unknown>;
    active?: Sub;
    lapsed?: Sub;
    base?: Record<string, unknown> | null;
    existingPayment?: Record<string, unknown> | null;
    affiliatePercent?: number;
    user?: Record<string, unknown> | null;
  } = {}) {
    const postbackPlan = opts.postbackPlan ?? entrada;
    const base = opts.base === undefined ? creator : opts.base;
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      payment: {
        findFirst: jest.fn(async ({ where }: any) =>
          where?.externalPaymentId !== undefined ? (opts.existingPayment ?? null) : null,
        ),
        findUnique: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => ({ id: 'pay-1', ...data })),
      },
      subscription: {
        findFirst: jest.fn(async ({ where }: any) => (where.status === 'CANCELED' ? (opts.lapsed ?? null) : (opts.active ?? null))),
        update: jest.fn(async ({ where, data }: any) => ({ id: where.id, ...data })),
        updateMany: jest.fn(async () => ({ count: 0 })),
        create: jest.fn(async ({ data }: any) => ({ id: 'sub-nova', ...data })),
      },
      creditBalance: { upsert: jest.fn(async () => ({})), update: jest.fn(async () => ({})) },
      creditTransaction: { findFirst: jest.fn(async () => null), create: jest.fn(async () => ({})) },
      affiliate: {
        findUnique: jest.fn(async () =>
          opts.affiliatePercent !== undefined
            ? { id: 'aff-1', userId: 'aff-user', isActive: true, commissionPercent: opts.affiliatePercent, parentAffiliateId: null, createdAt: new Date('2026-01-01') }
            : null,
        ),
      },
      affiliateEarning: { findFirst: jest.fn(async () => null), create: jest.fn(async () => ({ id: 'ae-1' })) },
      plan: {
        findUnique: jest.fn(async ({ where }: any) => (where.slug && base && where.slug === base.slug ? base : null)),
      },
    };
    const prisma = {
      plan: { findUnique: jest.fn(async () => postbackPlan) },
      planPrice: { findFirst: jest.fn(async () => ({ priceCents: 1990 })) },
      user: { findUnique: jest.fn(async () => opts.user ?? null) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const emailService = { sendSubscriptionEmail: jest.fn(async () => undefined) };
    const meta = { trackPurchase: jest.fn(async () => undefined) };
    const service = new PaymentsService(prisma as any, emailService as any, {} as any, {} as any, meta as any);
    const logSpy = jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    return { service, tx, prisma, emailService, meta, logSpy, warnSpy };
  }

  const sale = {
    userId: 'user-1',
    planId: 'plan-entrada',
    saleCode: 'PPCPMT-RENOVA',
    subscriptionCode: 'PPSUB1',
    amountCents: 1990,
    currency: 'usd',
  };
  const subOn = (planId: string, extra: Record<string, unknown> = {}) => ({
    id: 'sub-1',
    userId: 'user-1',
    planId,
    status: 'ACTIVE',
    externalSubscriptionId: 'PPSUB1',
    currentPeriodEnd: new Date(Date.now() + 1 * DAY),
    cancelAtPeriodEnd: false,
    ...extra,
  });
  const updateData = (tx: ReturnType<typeof setup>['tx']) => (tx.subscription.update.mock.calls as any[][])[0][0].data;
  const upsertArgs = (tx: ReturnType<typeof setup>['tx']) => (tx.creditBalance.upsert.mock.calls as any[][])[0][0];
  const statementDescription = (tx: ReturnType<typeof setup>['tx']) =>
    String((tx.creditTransaction.create.mock.calls as any[][])[0][0].data.description);
  const logged = (spy: jest.SpyInstance, tag: string) => spy.mock.calls.some((call) => String(call[0]).includes(tag));

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, FIRST_MONTH_RENEWS_ON_BASE: 'on' };
    delete process.env.FIRST_MONTH_CREDITS;
    delete process.env.AFFILIATE_RECURRING_MONTHS;
    delete process.env.AFFILIATE_PERCENT_BY_PLAN;
    delete process.env.AFFILIATE_CAP_NEW_SINCE;
    delete process.env.AFFILIATE_SECOND_LEVEL_PERCENT;
    delete process.env.CANDY_AFFILIATE_MAX_PCT;
    delete process.env.AFFILIATE_GATEWAY_FEE_PERCENT;
  });
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('chave: só "on" liga; vazia ou outro valor = desligada', () => {
    expect(firstMonthRenewsOnBaseEnabled({})).toBe(false);
    expect(firstMonthRenewsOnBaseEnabled({ FIRST_MONTH_RENEWS_ON_BASE: 'off' })).toBe(false);
    expect(firstMonthRenewsOnBaseEnabled({ FIRST_MONTH_RENEWS_ON_BASE: ' ON ' })).toBe(true);
  });

  it('1ª cobrança da entrada: 8.000 cr, assinatura nasce na entrada, e-mail e CAPI com o slug da entrada', async () => {
    const user = { id: 'user-1', email: 'a@b.com', name: 'A', signupBrand: null };
    const { service, tx, emailService, meta } = setup({ user });

    const result = await service.activateOrRenewPerfectpaySubscription({ ...sale, amountCents: 1490 });

    expect(result.processed).toBe(true);
    expect(tx.plan.findUnique).not.toHaveBeenCalled();
    expect((tx.subscription.create.mock.calls as any[][])[0][0].data.planId).toBe('plan-entrada');
    expect(upsertArgs(tx).create.planCreditsRemaining).toBe(8000);
    expect(statementDescription(tx)).toBe('Assinatura criada — plano Creator 1st month');
    expect((emailService.sendSubscriptionEmail.mock.calls as any[][])[0][3]).toBe(8000);
    expect((meta.trackPurchase.mock.calls as any[][])[0][0]).toMatchObject({ contentId: 'creator-entrada', valueCents: 1490 });
    // plano vendido gravado no pagamento: a renovação move a assinatura e os relatórios não perdem a venda de entrada
    expect((tx.payment.create.mock.calls as any[][])[0][0].data.metadata).toEqual({ planSlug: 'creator-entrada' });
  });

  it('1ª cobrança da entrada com metadata de origem: soma o planSlug sem perder a origem', async () => {
    const { service, tx } = setup();

    await service.activateOrRenewPerfectpaySubscription({ ...sale, amountCents: 1490, metadata: { origin: { src: 'meta' } } });

    expect((tx.payment.create.mock.calls as any[][])[0][0].data.metadata).toEqual({ origin: { src: 'meta' }, planSlug: 'creator-entrada' });
  });

  it('renovação não grava planSlug (metadata segue como veio)', async () => {
    const { service, tx } = setup({ active: subOn('plan-entrada') });

    await service.activateOrRenewPerfectpaySubscription(sale);

    expect((tx.payment.create.mock.calls as any[][])[0][0].data.metadata).toBeUndefined();
  });

  it('1ª renovação (mesmo PPSUB): assinatura vai para o Creator com 12.000 cr e extrato do Creator; teto de afiliado = o mais restritivo (18% da entrada)', async () => {
    process.env.AFFILIATE_RECURRING_MONTHS = 'all';
    const { service, tx, prisma, logSpy } = setup({ active: subOn('plan-entrada'), affiliatePercent: 30 });

    const result = await service.activateOrRenewPerfectpaySubscription({ ...sale, referredByCode: 'PARCEIRA' });

    expect(result.processed).toBe(true);
    expect(tx.subscription.create).not.toHaveBeenCalled();
    expect(tx.plan.findUnique).toHaveBeenCalledWith({ where: { slug: 'creator' } });
    const data = updateData(tx);
    expect(data).toMatchObject({ planId: 'plan-creator', status: 'ACTIVE', externalSubscriptionId: 'PPSUB1', cancelAtPeriodEnd: false });
    // período estende do fim do vigente, +1 mês
    const expectedEnd = new Date(subOn('plan-entrada').currentPeriodEnd);
    expectedEnd.setMonth(expectedEnd.getMonth() + 1);
    expect(Math.abs(data.currentPeriodEnd.getTime() - expectedEnd.getTime())).toBeLessThan(5000);
    expect(upsertArgs(tx).update.planCreditsRemaining).toBe(12000);
    expect(statementDescription(tx)).toBe('Renovação do plano Creator — 12000 créditos');
    // postback da entrada: o teto da entrada (18%) segue valendo, mesmo no plano cheio (30% × 1,2 de 19,90 com 12.000 cr fecha negativo)
    const earning = (tx.affiliateEarning.create.mock.calls as any[][])[0][0].data;
    expect(earning.commissionCents).toBe(Math.round((earning.amountCents * 18) / 100));
    expect(logged(logSpy, '[ENTRADA_RENOVA_NO_BASE]')).toBe(true);
    expect(logged(logSpy, 'plano creator (12000 créditos)')).toBe(true);
    // renovação não manda e-mail nem Purchase
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('a mesma renovação sem a chave: segue no plano do postback (entrada) e com o teto de 18% (como antes)', async () => {
    delete process.env.FIRST_MONTH_RENEWS_ON_BASE;
    process.env.AFFILIATE_RECURRING_MONTHS = 'all';
    const { service, tx } = setup({ active: subOn('plan-entrada'), affiliatePercent: 30 });

    await service.activateOrRenewPerfectpaySubscription({ ...sale, referredByCode: 'PARCEIRA' });

    expect(updateData(tx).planId).toBe('plan-entrada');
    const earning = (tx.affiliateEarning.create.mock.calls as any[][])[0][0].data;
    expect(earning.commissionCents).toBe(Math.round((earning.amountCents * 18) / 100));
  });

  it('2ª renovação com o código da entrada: fica no Creator e não cria assinatura nova', async () => {
    const { service, tx, logSpy } = setup({ active: subOn('plan-creator') });

    await service.activateOrRenewPerfectpaySubscription({ ...sale, saleCode: 'PPCPMT-RENOVA-2' });

    expect(tx.subscription.create).not.toHaveBeenCalled();
    expect(tx.subscription.updateMany).not.toHaveBeenCalled();
    expect(updateData(tx).planId).toBe('plan-creator');
    expect(upsertArgs(tx).update.planCreditsRemaining).toBe(12000);
    // já estava no Creator: não loga a troca de novo
    expect(logged(logSpy, '[ENTRADA_RENOVA_NO_BASE]')).toBe(false);
  });

  it('renovação legada sem PPSUB com a assinatura já no Creator: casa como renovação (não vira compra nova)', async () => {
    const { service, tx } = setup({ active: subOn('plan-creator') });

    await service.activateOrRenewPerfectpaySubscription({ ...sale, subscriptionCode: undefined });

    expect(tx.subscription.create).not.toHaveBeenCalled();
    expect(updateData(tx)).toMatchObject({ planId: 'plan-creator', externalSubscriptionId: 'PPSUB1' });
    expect(upsertArgs(tx).update.planCreditsRemaining).toBe(12000);
  });

  it('chave DESLIGADA: postback da entrada sem PPSUB com Creator comum ativo continua sendo troca (idêntico à main)', async () => {
    delete process.env.FIRST_MONTH_RENEWS_ON_BASE;
    const { service, tx } = setup({ active: subOn('plan-creator') });

    await service.activateOrRenewPerfectpaySubscription({ ...sale, subscriptionCode: undefined });

    expect(tx.subscription.create).toHaveBeenCalledTimes(1);
    expect((tx.subscription.create.mock.calls as any[][])[0][0].data.planId).toBe('plan-entrada');
  });

  it('renovação legada sem PPSUB, assinatura em OUTRO plano: continua sendo troca (cria nova, como antes)', async () => {
    const { service, tx } = setup({ active: subOn('plan-pro') });

    await service.activateOrRenewPerfectpaySubscription({ ...sale, subscriptionCode: undefined });

    expect(tx.subscription.create).toHaveBeenCalledTimes(1);
    expect((tx.subscription.create.mock.calls as any[][])[0][0].data.planId).toBe('plan-entrada');
  });

  it('reabertura (lapsed) da entrada: reabre a mesma assinatura já no Creator', async () => {
    const lapsed = subOn('plan-entrada', { status: 'CANCELED', currentPeriodEnd: new Date(Date.now() - 10 * DAY) });
    const { service, tx, prisma } = setup({ lapsed });

    await service.activateOrRenewPerfectpaySubscription(sale);

    expect(tx.subscription.create).not.toHaveBeenCalled();
    const call = (tx.subscription.update.mock.calls as any[][])[0][0];
    expect(call.where.id).toBe('sub-1');
    expect(call.data).toMatchObject({ planId: 'plan-creator', status: 'ACTIVE' });
    expect(upsertArgs(tx).update.planCreditsRemaining).toBe(12000);
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('Cakto reusa o método: renovação da entrada também vai para o Creator', async () => {
    const { service, tx } = setup({ active: subOn('plan-entrada', { paymentProvider: 'cakto' }) });

    await service.activateOrRenewPerfectpaySubscription({ ...sale, provider: 'cakto', currency: 'brl', amountCents: 9990 });

    expect((tx.subscription.findFirst.mock.calls as any[][])[0][0].where.paymentProvider).toBe('cakto');
    expect(updateData(tx).planId).toBe('plan-creator');
  });

  it('plano base ausente: pagamento processado, fica na entrada e loga [ENTRADA_SEM_BASE]', async () => {
    const { service, tx, warnSpy } = setup({ active: subOn('plan-entrada'), base: null });

    const result = await service.activateOrRenewPerfectpaySubscription(sale);

    expect(result.processed).toBe(true);
    expect(updateData(tx).planId).toBe('plan-entrada');
    expect(tx.payment.create).toHaveBeenCalledTimes(1);
    expect(upsertArgs(tx).update.planCreditsRemaining).toBe(12000);
    expect(logged(warnSpy, '[ENTRADA_SEM_BASE]')).toBe(true);
  });

  it('plano base com outro intervalo: não troca, fica na entrada e loga [ENTRADA_SEM_BASE]', async () => {
    const { service, tx, warnSpy } = setup({ active: subOn('plan-entrada'), base: { ...creator, billingInterval: 'year' } });

    await service.activateOrRenewPerfectpaySubscription(sale);

    expect(updateData(tx).planId).toBe('plan-entrada');
    expect(logged(warnSpy, '[ENTRADA_SEM_BASE]')).toBe(true);
  });

  it('plano comum (Creator mensal): renovação igual a antes, sem ler plano base', async () => {
    const { service, tx, warnSpy } = setup({ postbackPlan: creator, active: subOn('plan-creator') });

    await service.activateOrRenewPerfectpaySubscription({ ...sale, planId: 'plan-creator' });

    expect(tx.plan.findUnique).not.toHaveBeenCalled();
    expect(updateData(tx).planId).toBe('plan-creator');
    expect(statementDescription(tx)).toBe('Renovação do plano Creator — 12000 créditos');
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('retry do mesmo código de venda: skip, nada muda', async () => {
    const { service, tx } = setup({ active: subOn('plan-entrada'), existingPayment: { id: 'pay-antigo' } });

    const result = await service.activateOrRenewPerfectpaySubscription(sale);

    expect(result).toEqual({ processed: false, reason: 'duplicate sale' });
    expect(tx.subscription.update).not.toHaveBeenCalled();
    expect(tx.subscription.create).not.toHaveBeenCalled();
    expect(tx.creditBalance.upsert).not.toHaveBeenCalled();
    expect(tx.plan.findUnique).not.toHaveBeenCalled();
  });
});
