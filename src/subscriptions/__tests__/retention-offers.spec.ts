import { BadRequestException } from '@nestjs/common';
import { SubscriptionsService } from '../subscriptions.service';
import {
  NON_STRIPE_RETENTION_OFFERS,
  STRIPE_RETENTION_OFFERS,
  retentionOffersFor,
} from '../retention-offers';

/** C14 (auditoria de brindes 29/11): fora do Stripe, o fluxo de cancelar só oferece o que funciona. */

function makeService(
  paymentProvider: string | null,
  env: Record<string, string | undefined>,
  externalSubscriptionId?: string | null,
) {
  const subscription = {
    id: 'sub-1',
    userId: 'u1',
    status: 'ACTIVE',
    paymentProvider,
    externalSubscriptionId:
      externalSubscriptionId !== undefined ? externalSubscriptionId : paymentProvider === 'stripe' ? 'sub_stripe_1' : 'PPSUB123',
    cancelAtPeriodEnd: false,
    pausedUntil: null,
    retentionOfferAcceptedAt: null,
    plan: { slug: 'pro' },
  };
  const prisma = {
    subscription: {
      findFirst: jest.fn(async () => subscription),
      updateMany: jest.fn(async () => ({ count: 1 })),
      update: jest.fn(async () => subscription),
    },
  };
  const stripe = { applyRetentionDiscount: jest.fn(async () => undefined), pauseSubscription: jest.fn() };
  const credits = { addBonusCredits: jest.fn(async () => undefined) };
  const config = { get: jest.fn((key: string) => env[key]) };
  const service = new SubscriptionsService(
    prisma as any,
    {} as any,
    stripe as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    credits as any,
    config as any,
    {} as any,
  );
  return { service, prisma, stripe, credits };
}

const ON = { RETENTION_OFFERS_BY_PROVIDER: 'on' };

describe('retentionOffersFor', () => {
  it('sem a env: as ofertas de sempre para todo meio de pagamento', () => {
    expect(retentionOffersFor({ paymentProvider: 'perfectpay' }, {})).toBe(STRIPE_RETENTION_OFFERS);
    expect(retentionOffersFor({ paymentProvider: 'cakto' }, {})).toBe(STRIPE_RETENTION_OFFERS);
  });

  it('com a env: Stripe igual; Perfect Pay e Cakto sem desconto nem pausa', () => {
    expect(retentionOffersFor({ paymentProvider: 'stripe' }, ON)).toBe(STRIPE_RETENTION_OFFERS);
    const offers = retentionOffersFor({ paymentProvider: 'cakto' }, ON);
    expect(offers).toBe(NON_STRIPE_RETENTION_OFFERS);
    expect(Object.values(offers).some((offer) => offer.offerType !== 'bonus_credits')).toBe(false);
    expect(offers.expensive).toEqual({ offerType: 'bonus_credits', credits: 100 });
    expect(offers.temporary).toEqual({ offerType: 'bonus_credits', credits: 50 });
    expect(offers.other).toEqual({ offerType: 'bonus_credits', credits: 100 });
  });
});

describe('revisão · Stripe antiga sem provedor gravado e provedores sem desconto', () => {
  it('provedor null com id sub_ (Stripe antiga): desconto continua; pausa (que exige stripe) vira +50', () => {
    const offers = retentionOffersFor({ paymentProvider: null, externalSubscriptionId: 'sub_legacy_1' }, ON);
    expect(offers.expensive).toEqual(STRIPE_RETENTION_OFFERS.expensive);
    expect(offers.other).toEqual(STRIPE_RETENTION_OFFERS.other);
    expect(offers.temporary).toEqual({ offerType: 'bonus_credits', credits: 50 });
    expect(retentionOffersFor({ paymentProvider: '', externalSubscriptionId: 'sub_legacy_1' }, ON).expensive.offerType).toBe('discount');
  });

  it('provedor null sem id Stripe, asaas, admin e greenn: sem desconto nem pausa', () => {
    for (const sub of [
      { paymentProvider: null, externalSubscriptionId: null },
      { paymentProvider: null, externalSubscriptionId: 'PPSUB1' },
      { paymentProvider: 'asaas', externalSubscriptionId: 'sub_asaas_parecido' },
      { paymentProvider: 'admin' },
      { paymentProvider: 'greenn' },
    ]) {
      const offers = retentionOffersFor(sub, ON);
      expect(Object.values(offers).every((offer) => offer.offerType === 'bonus_credits')).toBe(true);
    }
  });

  it('acceptOffer: Stripe antiga sem provedor segue com o desconto (igual hoje)', async () => {
    const { service, stripe, credits } = makeService(null, ON, 'sub_legacy_1');
    const result = await service.acceptOffer('u1', 'expensive');
    expect(result.offerType).toBe('discount');
    expect(stripe.applyRetentionDiscount).toHaveBeenCalledWith('sub_legacy_1', 15, 2, 'u1', 'expensive');
    expect(credits.addBonusCredits).not.toHaveBeenCalled();
  });
});

describe('SubscriptionsService · ofertas de cancelar por meio de pagamento', () => {
  it('flag desligada: Cakto aceitando "caro" continua no caminho do Stripe (igual hoje)', async () => {
    const { service, stripe, credits } = makeService('cakto', {});
    await service.acceptOffer('u1', 'expensive');
    expect(stripe.applyRetentionDiscount).toHaveBeenCalled();
    expect(credits.addBonusCredits).not.toHaveBeenCalled();
  });

  it('flag ligada: Cakto "caro" e "outros" recebem +100 cr, sem chamar o Stripe', async () => {
    for (const reason of ['expensive', 'other']) {
      const { service, stripe, credits } = makeService('cakto', ON);
      const result = await service.acceptOffer('u1', reason);
      expect(result).toEqual({ offerType: 'bonus_credits', detail: '+100 creditos bonus adicionados' });
      expect(credits.addBonusCredits).toHaveBeenCalledWith('u1', 100, expect.any(String));
      expect(stripe.applyRetentionDiscount).not.toHaveBeenCalled();
    }
  });

  it('flag ligada: Perfect Pay "temporário" recebe +50 cr no lugar da pausa que não existe lá', async () => {
    const { service, stripe, credits } = makeService('perfectpay', ON);
    const result = await service.acceptOffer('u1', 'temporary');
    expect(result).toEqual({ offerType: 'bonus_credits', detail: '+50 creditos bonus adicionados' });
    expect(credits.addBonusCredits).toHaveBeenCalledWith('u1', 50, expect.any(String));
    expect(stripe.pauseSubscription).not.toHaveBeenCalled();
  });

  it('flag ligada: Stripe segue com o desconto', async () => {
    const { service, stripe, credits } = makeService('stripe', ON);
    const result = await service.acceptOffer('u1', 'expensive');
    expect(result.offerType).toBe('discount');
    expect(stripe.applyRetentionDiscount).toHaveBeenCalledWith('sub_stripe_1', 15, 2, 'u1', 'expensive');
    expect(credits.addBonusCredits).not.toHaveBeenCalled();
  });

  it('falha ao creditar devolve a vez (rollback do claim)', async () => {
    const { service, credits, prisma } = makeService('cakto', ON);
    credits.addBonusCredits.mockRejectedValueOnce(new BadRequestException('x'));
    await expect(service.acceptOffer('u1', 'expensive')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.subscription.update).toHaveBeenCalledWith({ where: { id: 'sub-1' }, data: { retentionOfferAcceptedAt: null } });
  });

  it('GET de ofertas devolve só as aplicáveis', async () => {
    const { service } = makeService('cakto', ON);
    const result = await service.getRetentionOffers('u1');
    expect(result.paymentProvider).toBe('cakto');
    expect(result.offers.expensive.offerType).toBe('bonus_credits');
  });
});
