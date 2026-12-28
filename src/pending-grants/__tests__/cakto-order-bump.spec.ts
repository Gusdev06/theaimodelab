import { CaktoWebhookService } from '../cakto-webhook.service';

/**
 * Order bump na Cakto (27/12/2026): cada bump é um pedido próprio (offer_type 'orderbump') com a oferta dele, mas o
 * checkoutUrl pode ser o do produto principal. O bump nunca pode ativar o plano do checkout onde foi vendido.
 */
const SECRET = 's-principal';
const PLAN_OFFER = 'plano01';
const PACK_OFFER = 'pacote1';
const PLAN = { id: 'plan-1', slug: 'starter-30d', name: 'Starter 30 dias' };
const PACK = { id: 'pack-1', name: 'Mini', credits: 2000 };

function cakto() {
  const paymentsService = {
    processCreditPurchase: jest.fn(async () => undefined),
    activateOrRenewPerfectpaySubscription: jest.fn(async () => ({ processed: true })),
    refundExternalPayment: jest.fn(async () => ({ found: true, creditsRevoked: 2000, creditsShortfall: 0 })),
  };
  const byOffer =
    (code: string, row: unknown) =>
    async ({ where }: any) =>
      where.caktoOfferCode.in.includes(code) ? row : null;
  const prisma = {
    user: { findUnique: jest.fn(async () => ({ id: 'user-9', referredByCode: null })) },
    plan: { findFirst: jest.fn(byOffer(PLAN_OFFER, PLAN)), findUnique: jest.fn(async () => null) },
    creditPackage: { findFirst: jest.fn(byOffer(PACK_OFFER, PACK)) },
  };
  const service = new CaktoWebhookService(
    { get: jest.fn((key: string) => ({ CAKTO_WEBHOOK_SECRET: SECRET })[key]) } as any,
    { create: jest.fn(async () => ({ id: 'log-1' })) } as any,
    prisma as any,
    paymentsService as any,
    { findSaleTarget: jest.fn(async () => null) } as any,
  );
  return { service, paymentsService };
}

const order = (data: Record<string, unknown>, event = 'purchase_approved') => ({
  secret: SECRET,
  event,
  data: {
    status: 'paid',
    checkoutUrl: `https://pay.cakto.com.br/${PLAN_OFFER}?email=x`,
    customer: { email: 'ana@exemplo.com', name: 'Ana' },
    ...data,
  },
});

describe('Cakto · order bump no checkout de um plano', () => {
  it('o plano ativa pela venda principal, como hoje', async () => {
    const { service, paymentsService } = cakto();
    await service.handle(order({ id: 'o-1', offer_type: 'main', amount: 39.9, offer: { id: PLAN_OFFER } }));
    expect(paymentsService.activateOrRenewPerfectpaySubscription).toHaveBeenCalledTimes(1);
    expect(paymentsService.processCreditPurchase).not.toHaveBeenCalled();
  });

  it('o bump de créditos dá só os créditos, mesmo com o link do plano no pedido', async () => {
    const { service, paymentsService } = cakto();
    await service.handle(order({ id: 'o-2', offer_type: 'orderbump', parent_order: 'ABC', amount: 21.9, offer: { id: PACK_OFFER } }));
    expect(paymentsService.activateOrRenewPerfectpaySubscription).not.toHaveBeenCalled();
    expect(paymentsService.processCreditPurchase).toHaveBeenCalledTimes(1);
    expect((paymentsService.processCreditPurchase.mock.calls[0] as unknown[])[1]).toBe(PACK.id);
  });

  it('bump de produto de fora da plataforma (ou sem oferta) não mexe em plano nem em crédito', async () => {
    for (const offer of [{ id: 'video99' }, undefined]) {
      const { service, paymentsService } = cakto();
      const result = await service.handle(order({ id: 'o-3', offer_type: 'orderbump', amount: 19.9, offer }));
      expect(result.processed).toBe(false);
      expect(paymentsService.activateOrRenewPerfectpaySubscription).not.toHaveBeenCalled();
      expect(paymentsService.processCreditPurchase).not.toHaveBeenCalled();
    }
  });

  it('devolver o bump tira os créditos do pacote e não encosta no plano', async () => {
    const { service, paymentsService } = cakto();
    const result = await service.handle(order({ id: 'o-2', offer_type: 'orderbump', status: 'refunded', amount: 21.9, offer: { id: PACK_OFFER } }, 'refund'));
    expect(result).toMatchObject({ processed: true });
    expect(paymentsService.refundExternalPayment).toHaveBeenCalledTimes(1);
    expect(paymentsService.activateOrRenewPerfectpaySubscription).not.toHaveBeenCalled();
  });

  it('venda principal sem offer.id continua casando pelo link', async () => {
    const { service, paymentsService } = cakto();
    await service.handle(order({ id: 'o-4', amount: 39.9 }));
    expect(paymentsService.activateOrRenewPerfectpaySubscription).toHaveBeenCalledTimes(1);
  });
});
