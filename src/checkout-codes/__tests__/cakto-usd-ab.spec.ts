import { caktoUsdBucket, inCaktoUsdArm, resolveCaktoUsdPct } from '../cakto-usd-ab';
import { CheckoutCodesService } from '../checkout-codes.service';
import { CreditsController } from '../../credits/credits.controller';
import { CaktoWebhookService } from '../../pending-grants/cakto-webhook.service';

const ENV_KEYS = [
  'CAKTO_USD_PACKS_PCT',
  'CAKTO_USD_ACCOUNT',
  'CAKTO_USD_TEST_USERS',
  'CAKTO_USD_EXCLUDE_USERS',
  'ENTRY_PACKAGE_NAMES',
  'PACKS_SUBSCRIBERS_ONLY_PCT',
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('Cakto em US$ · sorteio', () => {
  it('desligado por padrão; valor inválido também desliga; passa de 100 vira 100', () => {
    expect(resolveCaktoUsdPct({})).toBe(0);
    expect(resolveCaktoUsdPct({ CAKTO_USD_PACKS_PCT: 'on' })).toBe(0);
    expect(resolveCaktoUsdPct({ CAKTO_USD_PACKS_PCT: '-5' })).toBe(0);
    expect(resolveCaktoUsdPct({ CAKTO_USD_PACKS_PCT: '500' })).toBe(100);
    expect(inCaktoUsdArm('user-1', 'en-US', {})).toBe(false);
  });

  it('50% divide as contas perto do meio e a mesma conta cai sempre no mesmo braço', () => {
    const ids = Array.from({ length: 4000 }, (_, i) => `user-${i}`);
    const inB = ids.filter((id) => inCaktoUsdArm(id, 'en-US', { CAKTO_USD_PACKS_PCT: '50' }));
    expect(inB.length).toBeGreaterThan(1850);
    expect(inB.length).toBeLessThan(2150);
    expect(caktoUsdBucket('user-7')).toBe(caktoUsdBucket('user-7'));
  });

  it('país sem checkout na Cakto (BR, UA, JO) fica no A; conta de teste entra com 0%; excluída nunca entra', () => {
    const all = { CAKTO_USD_PACKS_PCT: '100' };
    for (const language of ['pt-BR,pt;q=0.9', 'uk-UA,uk;q=0.9', 'uk', 'ar-JO,ar;q=0.9', 'en-US,en;q=0.9,pt-BR;q=0.8']) {
      expect(inCaktoUsdArm('user-1', language, all)).toBe(false);
    }
    for (const language of ['en-US,en;q=0.9', 'es-MX,es;q=0.9', 'pt-PT,pt;q=0.9', 'en-GB', undefined]) {
      expect(inCaktoUsdArm('user-1', language, all)).toBe(true);
    }
    expect(inCaktoUsdArm('dono', 'pt-BR', { CAKTO_USD_TEST_USERS: 'outra, dono' })).toBe(true);
    expect(inCaktoUsdArm('user-1', 'en-US', { ...all, CAKTO_USD_EXCLUDE_USERS: 'user-1' })).toBe(false);
  });
});

describe('Cakto em US$ · links do braço B', () => {
  const row = { planId: null, creditPackageId: 'pkg-mini', checkoutUrl: 'https://pay.cakto.com.br/usdMini' };
  const taml = { origin: 'https://www.theaimodelab.com', 'accept-language': 'en-US' };

  function make(findMany = jest.fn(async () => [row])) {
    return { service: new CheckoutCodesService({ checkoutCode: { findMany } } as any), findMany };
  }

  it('flag desligada ou outra moeda: não consulta nada', async () => {
    const { service, findMany } = make();
    expect((await service.caktoUsdPackageLinks('user-1', taml, 'USD')).size).toBe(0);
    process.env.CAKTO_USD_PACKS_PCT = '100';
    expect((await service.caktoUsdPackageLinks('user-1', taml, 'BRL')).size).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('ligada: só linhas taml/cakto/USD da conta da env (CNPJ por padrão)', async () => {
    process.env.CAKTO_USD_PACKS_PCT = '100';
    const { service, findMany } = make();
    expect((await service.caktoUsdPackageLinks('user-1', taml, 'usd')).get('pkg-mini')).toBe(row.checkoutUrl);
    const whereOf = (call: number) => (findMany.mock.calls as any)[call][0].where;
    expect(whereOf(0)).toMatchObject({ brand: 'taml', account: 'cakto-cnpj', gateway: 'cakto', currency: 'USD', isActive: true });
    process.env.CAKTO_USD_ACCOUNT = 'cakto-cpf';
    await service.caktoUsdPackageLinks('user-1', taml, 'USD');
    expect(whereOf(1)).toMatchObject({ account: 'cakto-cpf' });
  });

  it('banco fora do ar: lista vazia, a vitrine segue no link de sempre', async () => {
    process.env.CAKTO_USD_PACKS_PCT = '100';
    const { service } = make(jest.fn(async () => { throw new Error('timeout'); }));
    await expect(service.caktoUsdPackageLinks('user-1', taml, 'USD')).resolves.toEqual(new Map());
  });
});

describe('Cakto em US$ · vitrine de pacotes', () => {
  const PP_URL = 'https://checkout.centerpag.com/pay/PPUMINI';
  const CAKTO_URL = 'https://pay.cakto.com.br/usdMini';

  function controller() {
    const pkg = (id: string, name: string) => ({
      id, name, credits: 2000, priceCents: 500, isActive: true, sortOrder: 1, stripePriceId: null, checkoutUrl: PP_URL, createdAt: new Date(0),
    });
    const checkoutCodes = {
      storefrontLinks: jest.fn(async () => new Map()),
      caktoUsdPackageLinks: jest.fn(async () => new Map([['pkg-mini', CAKTO_URL]])),
    };
    const instance = new CreditsController(
      { getPackages: jest.fn(async () => [pkg('pkg-mini', 'Mini'), pkg('pkg-mega', 'Mega')]) } as any,
      {} as any,
      { resolvePackagePrice: jest.fn(async () => ({ priceCents: 500, currency: 'USD', matchedRequested: true, checkoutUrl: null })) } as any,
      {} as any,
      {} as any,
      {} as any,
      checkoutCodes as any,
      {} as any,
    );
    return { instance, checkoutCodes };
  }

  it('troca só o link do pacote com linha na Cakto; preço e créditos iguais', async () => {
    const list = await controller().instance.getPackages('user-1', 'USD', { headers: {} });
    expect(list.map((p) => [p.id, p.checkoutUrl, p.priceCents, p.credits])).toEqual([
      ['pkg-mini', CAKTO_URL, 500, 2000],
      ['pkg-mega', PP_URL, 500, 2000],
    ]);
  });

  it('a lista pública (sem conta) fica fora do teste', async () => {
    const { instance, checkoutCodes } = controller();
    const list = await instance.getPackagesPublic('USD', { headers: {} });
    expect(list.every((p) => p.checkoutUrl === PP_URL)).toBe(true);
    expect(checkoutCodes.caktoUsdPackageLinks).not.toHaveBeenCalled();
  });
});

describe('Cakto em US$ · webhook', () => {
  const MINI = { id: 'pkg-mini', name: 'Mini', credits: 2000 };

  function webhook(user: { id: string } | null = { id: 'user-1' }) {
    const payments = {
      processCreditPurchase: jest.fn(async () => undefined),
      refundExternalPayment: jest.fn(async () => ({ found: true, alreadyRefunded: false, creditsRevoked: 2000, creditsShortfall: 0 })),
    };
    const noAccount = { record: jest.fn(async () => undefined), cancelBeforeAccount: jest.fn(async () => undefined) };
    const service = new CaktoWebhookService(
      { get: (key: string) => (key === 'CAKTO_WEBHOOK_EXTRA_SECRETS' ? 'segredo-brl,segredo-usd' : undefined) } as any,
      { create: jest.fn(async () => ({ id: 'log-1' })) } as any,
      {
        user: { findUnique: jest.fn(async () => user) },
        plan: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
        creditPackage: { findFirst: jest.fn(async () => null) },
      } as any,
      payments as any,
      { findSaleTarget: jest.fn(async () => ({ kind: 'package', creditPackage: MINI })) } as any,
      noAccount as any,
    );
    return { service, payments, noAccount };
  }

  const event = (name: string, status: string) => ({
    secret: 'segredo-usd',
    event: name,
    data: {
      id: 'order-usd-1',
      status,
      amount: 5,
      baseAmount: 5,
      currency: 'USD',
      paymentMethod: 'credit_card',
      offer: { id: 'usdMini', name: 'Mini', price: 5, currency: 'USD' },
      customer: { email: 'Buyer@Mail.com', docNumber: null },
      address: { country: 'MX' },
      subscription: null,
    },
  });

  it('compra aprovada credita o pacote em dólar (500 centavos de USD)', async () => {
    const { service, payments } = webhook();
    await expect(service.handle(event('purchase_approved', 'paid'))).resolves.toMatchObject({ processed: true });
    expect(payments.processCreditPurchase).toHaveBeenCalledWith('user-1', 'pkg-mini', 500, 'cakto-order-usd-1', 'USD', undefined, 'cakto');
  });

  it('compra recusada não credita', async () => {
    const { service, payments } = webhook();
    await expect(service.handle(event('purchase_refused', 'refused'))).resolves.toMatchObject({ processed: false });
    expect(payments.processCreditPurchase).not.toHaveBeenCalled();
  });

  it('pedido de reembolso, reembolso e chargeback tiram o crédito pela mesma venda', async () => {
    for (const [name, status, kind] of [
      ['refund_requested', 'refund_requested', 'refund'],
      ['refund', 'refunded', 'refund'],
      ['chargeback', 'chargedback', 'chargeback'],
    ]) {
      const { service, payments } = webhook();
      await service.handle(event(name, status));
      expect(payments.refundExternalPayment).toHaveBeenCalledWith('cakto-order-usd-1', kind);
      expect(payments.processCreditPurchase).not.toHaveBeenCalled();
    }
  });

  it('compradora sem conta: idioma pelo país; dólar sem país sai em inglês, nunca em português', async () => {
    const mexico = webhook(null);
    await mexico.service.handle(event('purchase_approved', 'paid'));
    expect(mexico.noAccount.record).toHaveBeenCalledWith(expect.objectContaining({ locale: 'es' }));

    const unknown = webhook(null);
    const payload = event('purchase_approved', 'paid');
    await unknown.service.handle({ ...payload, data: { ...payload.data, address: null } });
    expect(unknown.noAccount.record).toHaveBeenCalledWith(expect.objectContaining({ locale: 'en' }));

    const brl = webhook(null);
    await brl.service.handle({ ...payload, data: { ...payload.data, currency: 'BRL', address: null } });
    expect(brl.noAccount.record).toHaveBeenCalledWith(expect.objectContaining({ locale: 'pt' }));
  });
});
