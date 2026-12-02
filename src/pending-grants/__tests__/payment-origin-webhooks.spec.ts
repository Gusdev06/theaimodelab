import { PerfectpayWebhookService } from '../perfectpay-webhook.service';
import { CaktoWebhookService } from '../cakto-webhook.service';

/** R06: com PAYMENT_ORIGIN_CAPTURE=on o Payment da PP e da Cakto leva metadata.origin; sem a flag, chamada igual à de antes. */
const PRO = { id: 'plan-pro', slug: 'pro', name: 'Pro' };
const MEGA = { id: 'pkg-mega', name: 'Mega', credits: 25000 };

function perfectpay(extraTarget: unknown, env: Record<string, string | undefined>) {
  const paymentsService = {
    activateOrRenewPerfectpaySubscription: jest.fn(async () => ({ processed: true })),
    processCreditPurchase: jest.fn(async () => undefined),
  };
  const prisma = {
    user: { findUnique: jest.fn(async () => ({ id: 'user-1', referredByCode: null })) },
    plan: { findFirst: jest.fn(async () => null) },
    creditPackage: { findFirst: jest.fn(async () => null) },
  };
  const config = { get: jest.fn((key: string) => ({ PERFECTPAY_WEBHOOK_TOKEN: 'tok', ...env })[key]) };
  const service = new PerfectpayWebhookService(
    config as any,
    { createPending: jest.fn(async () => ({ created: true })) } as any,
    { create: jest.fn(async () => ({})) } as any,
    { sendPendingGrantsEmail: jest.fn(async () => undefined) } as any,
    prisma as any,
    paymentsService as any,
    { findSaleTarget: jest.fn(async () => extraTarget) } as any,
  );
  return { service, paymentsService };
}

const ppSale = (extra: Record<string, unknown> = {}) => ({
  token: 'tok',
  code: 'PPSALE1',
  sale_amount: 39.9,
  sale_status_enum: 2,
  sale_status_detail: 'approved',
  customer: { email: 'buyer@mail.com', full_name: 'Ana' },
  plan: { code: 'PPPRO', name: 'Pro' },
  metadata: { utm_source: 'FB', utm_campaign: 'C1|120', src: 'aff_X', _fbc: 'fb.1.2.IwAR' },
  ...extra,
});

describe('Perfect Pay · origem no Payment (R06)', () => {
  it('flag desligada: assinatura sem metadata (como sempre)', async () => {
    const { service, paymentsService } = perfectpay({ kind: 'plan', plan: PRO }, {});
    await service.handle(ppSale({ subscription: { code: 'PPSUB1' } }));
    const params = (paymentsService.activateOrRenewPerfectpaySubscription.mock.calls[0] as unknown[])[0];
    expect(params).not.toHaveProperty('metadata');
  });

  it('flag ligada: assinatura leva metadata.origin, sem e-mail', async () => {
    const { service, paymentsService } = perfectpay({ kind: 'plan', plan: PRO }, { PAYMENT_ORIGIN_CAPTURE: 'on' });
    await service.handle(ppSale({ subscription: { code: 'PPSUB1' } }));
    const params = (paymentsService.activateOrRenewPerfectpaySubscription.mock.calls[0] as unknown[])[0] as {
      metadata: unknown;
    };
    expect(params.metadata).toEqual({
      origin: { gateway: 'perfectpay', utmSource: 'FB', utmCampaign: 'C1|120', src: 'aff_X', fbc: 'fb.1.2.IwAR' },
    });
    expect(JSON.stringify(params.metadata)).not.toContain('buyer@mail.com');
  });

  it('pacote: flag desligada = 7 argumentos; ligada = 8º argumento com a origem', async () => {
    const off = perfectpay({ kind: 'package', creditPackage: MEGA }, {});
    await off.service.handle(ppSale());
    expect(off.paymentsService.processCreditPurchase.mock.calls[0]).toHaveLength(7);

    const on = perfectpay({ kind: 'package', creditPackage: MEGA }, { PAYMENT_ORIGIN_CAPTURE: 'on' });
    await on.service.handle(ppSale());
    const args = on.paymentsService.processCreditPurchase.mock.calls[0] as unknown[];
    expect(args).toHaveLength(8);
    expect(args[7]).toEqual({ origin: expect.objectContaining({ gateway: 'perfectpay', utmSource: 'FB' }) });
  });

  it('flag ligada sem origem no payload: nada a mais', async () => {
    const { service, paymentsService } = perfectpay({ kind: 'package', creditPackage: MEGA }, { PAYMENT_ORIGIN_CAPTURE: 'on' });
    await service.handle(ppSale({ metadata: {} }));
    expect(paymentsService.processCreditPurchase.mock.calls[0]).toHaveLength(7);
  });

  it('reprocesso da compra sem conta (replayPaidSale) leva a origem junto', async () => {
    const { service, paymentsService } = perfectpay({ kind: 'plan', plan: PRO }, { PAYMENT_ORIGIN_CAPTURE: 'on' });
    await service.replayPaidSale(ppSale({ subscription: { code: 'PPSUB1' } }));
    const params = (paymentsService.activateOrRenewPerfectpaySubscription.mock.calls[0] as unknown[])[0] as {
      metadata: { origin: { utmSource: string } };
    };
    expect(params.metadata.origin.utmSource).toBe('FB');
  });
});

function cakto(extraTarget: unknown, env: Record<string, string | undefined>) {
  const paymentsService = {
    activateOrRenewPerfectpaySubscription: jest.fn(async () => ({ processed: true })),
    processCreditPurchase: jest.fn(async () => undefined),
  };
  const prisma = {
    user: { findUnique: jest.fn(async () => ({ id: 'user-2', referredByCode: null })) },
    plan: { findFirst: jest.fn(async () => null) },
    creditPackage: { findFirst: jest.fn(async () => null) },
  };
  const config = { get: jest.fn((key: string) => ({ CAKTO_WEBHOOK_SECRET: 's', ...env })[key]) };
  const service = new CaktoWebhookService(
    config as any,
    { create: jest.fn(async () => ({})) } as any,
    prisma as any,
    paymentsService as any,
    { findSaleTarget: jest.fn(async () => extraTarget) } as any,
  );
  return { service, paymentsService };
}

const caktoSale = () => ({
  secret: 's',
  event: 'purchase_approved',
  data: {
    id: 'order-77',
    status: 'paid',
    amount: 109.9,
    offer: { id: 'fvm4ega', name: 'Mega' },
    customer: { email: 'b@x.com' },
    utm_source: 'ig',
    sck: 'sck-1',
    affiliate: { id: 'af_9', email: 'af@x.com' },
  },
});

describe('Cakto · origem no Payment (R06)', () => {
  it('pacote: desligada = 7 argumentos; ligada = origem com afiliado só pelo id', async () => {
    const off = cakto({ kind: 'package', creditPackage: MEGA }, {});
    await off.service.handle(caktoSale());
    expect(off.paymentsService.processCreditPurchase.mock.calls[0]).toHaveLength(7);

    const on = cakto({ kind: 'package', creditPackage: MEGA }, { PAYMENT_ORIGIN_CAPTURE: 'on' });
    await on.service.handle(caktoSale());
    const args = on.paymentsService.processCreditPurchase.mock.calls[0] as unknown[];
    expect(args[7]).toEqual({ origin: { gateway: 'cakto', utmSource: 'ig', sck: 'sck-1', affiliate: 'af_9' } });
  });
});
