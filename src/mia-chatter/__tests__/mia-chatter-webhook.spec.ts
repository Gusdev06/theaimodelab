import { Prisma } from '@prisma/client';
import { PerfectpayWebhookService } from '../../pending-grants/perfectpay-webhook.service';
import { NO_ACCOUNT_PROVIDER, NoAccountPurchasesService } from '../../pending-grants/no-account-purchases.service';
import { NoAccountPurchasesClaimer } from '../../pending-grants/no-account-purchases.claimer';
import { MiaChatterService } from '../mia-chatter.service';

/**
 * Assinatura US$ 39 do Mia Chatter paga com um e-mail que ainda não tem conta (revisão 28/11): a venda é guardada
 * como no fluxo padrão (B-01) e o cadastro/login reaplica pelo mesmo webhook; nunca estende 2× a mesma venda.
 */
type Row = Record<string, any>;

const same = (a: any, b: any) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : (a ?? null) === (b ?? null));
const matches = (row: Row, where: Row = {}) => Object.entries(where).every(([key, value]) => same(row[key], value));

const ENV_ON: Record<string, string> = { MIA_CHATTER_ENABLED: 'on', MIA_CHATTER_PP_PLAN_CODES: 'PPMIACHAT' };

function setup(chatterEnv: Record<string, string | undefined> = ENV_ON) {
  const logs: Row[] = [];
  const users: Row[] = [];
  const accounts: Row[] = [];
  let seq = 0;
  const prisma = {
    webhookLog: {
      create: jest.fn(async ({ data }: { data: Row }) => {
        const row = { id: `log-${++seq}`, processed: false, error: null, createdAt: new Date(Date.now() + seq), ...data };
        logs.push(row);
        return row;
      }),
      findFirst: jest.fn(async ({ where }: { where: Row }) => logs.find((row) => matches(row, where)) ?? null),
      findMany: jest.fn(async ({ where }: { where: Row }) => logs.filter((row) => matches(row, where))),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => Object.assign(logs.find((row) => row.id === where.id)!, data)),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const rows = logs.filter((row) => matches(row, where));
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      }),
    },
    user: { findUnique: jest.fn(async ({ where }: { where: Row }) => users.find((u) => u.email === where.email || u.id === where.id) ?? null) },
    checkoutCode: { findFirst: jest.fn(async () => null) },
    plan: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    creditPackage: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
    miaChatterAccount: {
      findUnique: jest.fn(async ({ where }: { where: Row }) => accounts.find((row) => matches(row, where)) ?? null),
      create: jest.fn(async ({ data }: { data: Row }) => {
        if (accounts.some((row) => row.userId === data.userId)) throw new Prisma.PrismaClientKnownRequestError('unique', { code: 'P2002', clientVersion: 'test' });
        const row = { id: `acc-${++seq}`, paidUntil: null, lastSaleCode: null, appliedSaleCodes: null, ...data };
        accounts.push(row);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const rows = accounts.filter((row) => matches(row, where));
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      }),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => Object.assign(accounts.find((row) => matches(row, where))!, data)),
    },
  };
  const emailService = { sendPurchaseWithoutAccountEmail: jest.fn(async () => true), sendPendingGrantsEmail: jest.fn(async () => undefined) };
  const webhookLogs = {
    create: jest.fn(async (provider: string, eventType: string, externalId: string | null, payload: unknown) =>
      prisma.webhookLog.create({ data: { provider, eventType, externalId, payload } }),
    ),
  };
  const paymentsService = {
    activateOrRenewPerfectpaySubscription: jest.fn(async () => ({ processed: true })),
    processCreditPurchase: jest.fn(async () => undefined),
    refundExternalPayment: jest.fn(async () => ({ found: false })),
    revokePerfectpaySubscription: jest.fn(async () => ({ processed: false, reason: 'no subscription' })),
  };
  const purchases = new NoAccountPurchasesService(prisma as any, emailService as any);
  const miaChatter = new MiaChatterService(prisma as any, { get: (key: string) => chatterEnv[key] } as any, { create: jest.fn() } as any);
  const perfectpay = new PerfectpayWebhookService(
    { get: jest.fn((key: string) => (key === 'PERFECTPAY_WEBHOOK_TOKEN' ? 'tok' : undefined)) } as any,
    { createPending: jest.fn(async () => ({ created: true })) } as any,
    webhookLogs as any,
    emailService as any,
    prisma as any,
    paymentsService as any,
    { findSaleTarget: jest.fn(async () => null) } as any,
    purchases,
    undefined,
    miaChatter,
  );
  const claimer = new NoAccountPurchasesClaimer(purchases, perfectpay, { replayPaidSale: jest.fn() } as any);
  return { logs, users, accounts, perfectpay, claimer, emailService, paymentsService };
}

const chatterSale = (status: 'approved' | 'completed', code = 'PPCHAT1') => ({
  token: 'tok',
  code,
  sale_amount: 39,
  sale_status_enum: status === 'approved' ? 2 : 4,
  sale_status_enum_key: status,
  sale_status_detail: status,
  customer: { email: 'Outro@Mail.com', country: 'US' },
  plan: { code: 'PPMIACHAT', name: 'Mia Chatter' },
  subscription: { code: 'PPSUBCHAT', status: 'active', status_event: 'subscription_started' },
});

describe('Mia Chatter · assinatura paga sem conta (revisão 28/11)', () => {
  it('guarda a venda (B-01), avisa a compradora 1 vez e o cadastro ativa a assinatura sem estender 2×', async () => {
    const { logs, users, accounts, perfectpay, claimer, emailService, paymentsService } = setup();

    const first = await perfectpay.handle(chatterSale('approved'));
    await perfectpay.handle(chatterSale('completed'));
    expect(first.processed).toBe(false);
    expect(accounts).toHaveLength(0);
    const markers = logs.filter((row) => row.provider === NO_ACCOUNT_PROVIDER);
    expect(markers).toHaveLength(1);
    expect(markers[0]).toMatchObject({ externalId: 'outro@mail.com', eventType: 'perfectpay:perfectpay-PPCHAT1' });
    expect(emailService.sendPurchaseWithoutAccountEmail).toHaveBeenCalledTimes(1);
    // nunca cai no fluxo de plano da plataforma
    expect(paymentsService.activateOrRenewPerfectpaySubscription).not.toHaveBeenCalled();

    // a compradora cria a conta com o e-mail da compra: a venda é reaplicada pelo mesmo webhook
    users.push({ id: 'u9', email: 'outro@mail.com' });
    expect(await claimer.claimForUser({ id: 'u9', email: 'outro@mail.com' })).toEqual({ applied: 1, failed: 0 });
    expect(accounts).toHaveLength(1);
    const paidUntil = (accounts[0].paidUntil as Date).getTime();
    expect(paidUntil).toBeGreaterThan(Date.now() + 30 * 24 * 60 * 60 * 1000);

    // reentrega do postback da mesma venda depois do cadastro: não estende de novo
    const again = await perfectpay.handle(chatterSale('completed'));
    expect(again.reason).toContain('duplicate');
    expect((accounts[0].paidUntil as Date).getTime()).toBe(paidUntil);
  });

  it('flag desligada: a venda segue o fluxo de sempre (o Mia Chatter não intercepta)', async () => {
    const { accounts, perfectpay } = setup({ MIA_CHATTER_ENABLED: 'off', MIA_CHATTER_PP_PLAN_CODES: 'PPMIACHAT' });
    const result = await perfectpay.handle(chatterSale('approved'));
    expect(accounts).toHaveLength(0);
    expect(result.reason ?? '').not.toContain('mia-chatter');
  });
});
