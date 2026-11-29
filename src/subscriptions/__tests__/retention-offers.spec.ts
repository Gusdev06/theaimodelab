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
    const offers = retentionOffersFor({ paymentProvider: 'cakto' }, ON)!;
    expect(offers).toBe(NON_STRIPE_RETENTION_OFFERS);
    expect(Object.values(offers).some((offer) => offer.offerType !== 'bonus_credits')).toBe(false);
    expect(offers.expensive).toEqual({ offerType: 'bonus_credits', credits: 100 });
    expect(offers.temporary).toEqual({ offerType: 'bonus_credits', credits: 50 });
    expect(offers.other).toEqual({ offerType: 'bonus_credits', credits: 100 });
  });
});

describe('verificação 29/11 · condição paymentProvider !== stripe, admin sem oferta', () => {
  it('provedor null (mesmo com id sub_), asaas e greenn: só créditos, sem desconto nem pausa', () => {
    for (const sub of [
      { paymentProvider: null },
      { paymentProvider: '' },
      { paymentProvider: 'asaas' },
      { paymentProvider: 'greenn' },
      { paymentProvider: 'perfectpay' },
    ]) {
      const offers = retentionOffersFor(sub, ON);
      expect(offers).toBe(NON_STRIPE_RETENTION_OFFERS);
    }
    expect(NON_STRIPE_RETENTION_OFFERS.not_using).toEqual({ offerType: 'bonus_credits', credits: 50 });
    expect(NON_STRIPE_RETENTION_OFFERS.quality).toEqual({ offerType: 'bonus_credits', credits: 30 });
    expect(NON_STRIPE_RETENTION_OFFERS.competitor).toEqual({ offerType: 'bonus_credits', credits: 100 });
  });

  it('admin: nenhuma oferta com a env; sem a env, igual hoje', () => {
    expect(retentionOffersFor({ paymentProvider: 'admin' }, ON)).toBeNull();
    expect(retentionOffersFor({ paymentProvider: 'admin' }, {})).toBe(STRIPE_RETENTION_OFFERS);
  });

  it('acceptOffer: admin com a env leva 400 antes do claim e não ganha crédito', async () => {
    for (const reason of ['competitor', 'expensive', 'temporary']) {
      const { service, credits, prisma } = makeService('admin', ON);
      await expect(service.acceptOffer('u1', reason)).rejects.toBeInstanceOf(BadRequestException);
      expect(credits.addBonusCredits).not.toHaveBeenCalled();
      expect(prisma.subscription.updateMany).not.toHaveBeenCalled();
    }
  });

  it('acceptOffer: provedor null "caro" vira +100 cr (não chama o Stripe)', async () => {
    const { service, stripe, credits } = makeService(null, ON, 'sub_legacy_1');
    const result = await service.acceptOffer('u1', 'expensive');
    expect(result).toEqual({ offerType: 'bonus_credits', detail: '+100 creditos bonus adicionados' });
    expect(credits.addBonusCredits).toHaveBeenCalledWith('u1', 100, expect.any(String));
    expect(stripe.applyRetentionDiscount).not.toHaveBeenCalled();
  });

  it('acceptOffer: Cakto "concorrente" segue +100 e "sem uso" segue +50 (caminho de sempre)', async () => {
    const a = makeService('cakto', ON);
    expect(await a.service.acceptOffer('u1', 'competitor')).toEqual({ offerType: 'bonus_credits', detail: '+100 creditos bonus adicionados' });
    const b = makeService('cakto', ON);
    expect(await b.service.acceptOffer('u1', 'not_using')).toEqual({ offerType: 'bonus_credits', detail: '+50 creditos bonus adicionados' });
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
    expect(result.offersAvailable).toBe(true);
    expect(result.creditsOnly).toBe(true);
    expect((result.offers as Record<string, { offerType: string }>).expensive.offerType).toBe('bonus_credits');
  });

  it('GET de ofertas: admin com a env = offersAvailable false; Stripe = creditsOnly false', async () => {
    const admin = await makeService('admin', ON).service.getRetentionOffers('u1');
    expect(admin.offersAvailable).toBe(false);
    expect(admin.offers).toEqual({});
    const stripe = await makeService('stripe', ON).service.getRetentionOffers('u1');
    expect(stripe.offersAvailable).toBe(true);
    expect(stripe.creditsOnly).toBe(false);
  });
});
