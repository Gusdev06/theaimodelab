import { Test, TestingModule } from '@nestjs/testing';
import { PlansController } from '../plans.controller';
import { PlansService } from '../plans.service';
import { CheckoutCodesService } from '../../checkout-codes/checkout-codes.service';

const mockPlansService = {
  findAllPlans: jest.fn(),
  findBrlPublicPlans: jest.fn(),
  resolvePlanPrice: jest.fn(),
  hasRecurringPerfectpaySubscription: jest.fn(),
  findCandyOfferPlans: jest.fn(async () => []),
};

const basePlan = {
  description: null,
  creditsPerMonth: 1000,
  maxConcurrentGenerations: 2,
  hasWatermark: false,
  galleryRetentionDays: 30,
  hasApiAccess: false,
  billingInterval: 'month',
  basePlanSlug: null,
};

describe('PlansController', () => {
  let controller: PlansController;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [PlansController],
      providers: [
        { provide: PlansService, useValue: mockPlansService },
        { provide: CheckoutCodesService, useValue: { storefrontLinks: jest.fn(async () => new Map()) } },
      ],
    }).compile();

    controller = module.get<PlansController>(PlansController);
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('findAll', () => {
    // A listagem vazia ("planos ocultos") saiu: a monetização voltou a ser assinatura
    // mensal (Perfect Pay em USD, Cakto em BRL). Sem moeda e sem token, a vitrine
    // pública é a USD: planos ativos com preço de plan_prices(USD) e, sem linha USD,
    // o fallback fixo em USD (nunca o preço em BRL do plano).
    it('should list the public USD plans with plan_prices(USD) and the fixed USD fallback', async () => {
      mockPlansService.findAllPlans.mockResolvedValue([
        { ...basePlan, id: 'plan-pro', slug: 'pro', name: 'Pro', priceCents: 9990, sortOrder: 1, checkoutUrl: 'https://go.perfectpay.com.br/PPU-PRO' },
        { ...basePlan, id: 'plan-studio', slug: 'studio', name: 'Studio', priceCents: 29990, sortOrder: 2, checkoutUrl: 'https://go.perfectpay.com.br/PPU-STUDIO' },
      ]);
      mockPlansService.resolvePlanPrice.mockImplementation(async (planId: string) => {
        if (planId === 'plan-pro') return { priceCents: 3990, currency: 'USD', stripePriceId: 'price_pro_usd' };
        throw new Error('sem linha USD em plan_prices');
      });

      const result = await controller.findAll();

      expect(result).toEqual([
        {
          ...basePlan,
          id: 'plan-pro',
          slug: 'pro',
          name: 'Pro',
          priceCents: 3990,
          currency: 'USD',
          sortOrder: 1,
          checkoutUrl: 'https://go.perfectpay.com.br/PPU-PRO',
        },
        {
          ...basePlan,
          id: 'plan-studio',
          slug: 'studio',
          name: 'Studio',
          priceCents: 7990,
          currency: 'USD',
          sortOrder: 2,
          checkoutUrl: 'https://go.perfectpay.com.br/PPU-STUDIO',
        },
      ]);
      expect(mockPlansService.resolvePlanPrice).toHaveBeenCalledWith('plan-pro', 'USD');
      expect(mockPlansService.resolvePlanPrice).toHaveBeenCalledWith('plan-studio', 'USD');
      expect(mockPlansService.findBrlPublicPlans).not.toHaveBeenCalled();
      expect(mockPlansService.hasRecurringPerfectpaySubscription).not.toHaveBeenCalled();
    });
  });
});
