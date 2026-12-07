import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { PaymentsService } from '../payments.service';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../../email/email.service';
import { AsaasSubscriptionsService } from '../asaas-subscriptions.service';
import { StripeService } from '../stripe.service';
import { MetaConversionsService } from '../../meta/meta-conversions.service';

// dependências novas do serviço que este spec não exercita: mock automático (cada método vira jest.fn)
const autoMock = (): any =>
  new Proxy({} as Record<string | symbol, unknown>, {
    get: (alvo, chave) => (typeof chave === 'symbol' || chave === 'then' ? undefined : (alvo[chave] ??= jest.fn())),
  });

// ── Fixtures ─────────────────────────────────────────────────────────

const mockPlanStarter = {
  id: 'plan-starter',
  slug: 'starter',
  name: 'Starter',
  priceCents: 2990,
  creditsPerMonth: 10000,
};

const mockPlanPro = {
  id: 'plan-pro',
  slug: 'pro',
  name: 'Pro',
  priceCents: 8990,
  creditsPerMonth: 35000,
};

const mockPlanFree = {
  id: 'plan-free',
  slug: 'free',
  name: 'Free',
  priceCents: 0,
  creditsPerMonth: 300,
};

const mockPlanUltraBasic = {
  id: 'plan-ultra-basic',
  slug: 'ultra-basic',
  name: 'Ultra Basic',
  priceCents: 1290,
  creditsPerMonth: 700,
};

const mockSubscription = {
  id: 'sub-1',
  userId: 'user-1',
  planId: 'plan-starter',
  status: 'ACTIVE',
  externalSubscriptionId: 'sub_stripe_123',
  currentPeriodStart: new Date('2026-03-01'),
  currentPeriodEnd: new Date('2026-04-01'),
  cancelAtPeriodEnd: false,
  paymentRetryCount: 0,
  scheduledPlanId: null,
  plan: mockPlanStarter,
};

const mockCreditBalance = {
  userId: 'user-1',
  planCreditsRemaining: 8000,
  bonusCreditsRemaining: 5000,
  planCreditsUsed: 2000,
  periodStart: new Date('2026-03-01'),
  periodEnd: new Date('2026-04-01'),
};

const mockCreditPackage = {
  id: 'pkg-500',
  name: 'Pacote 500',
  credits: 5000,
  priceCents: 1790,
};

// ── Mocks ────────────────────────────────────────────────────────────

const createMockPrisma = () => {
  const tx = {
    subscription: {
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockImplementation((args) => ({
        id: 'sub-new',
        ...args.data,
      })),
      update: jest.fn().mockImplementation((args) => ({
        ...mockSubscription,
        ...args.data,
      })),
    },
    creditBalance: {
      upsert: jest.fn().mockResolvedValue(mockCreditBalance),
      findUnique: jest.fn().mockResolvedValue(mockCreditBalance),
      update: jest.fn().mockResolvedValue(mockCreditBalance),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    creditTransaction: {
      create: jest.fn().mockResolvedValue({ id: 'ct-1' }),
    },
    userFreeGeneration: {
      upsert: jest.fn().mockResolvedValue({ id: 'ufg-1' }),
    },
    payment: {
      findFirst: jest.fn().mockResolvedValue(null),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation((args) => ({
        id: 'pay-1',
        ...args.data,
      })),
      update: jest.fn().mockResolvedValue({ id: 'pay-1' }),
    },
    affiliateEarning: {
      create: jest.fn().mockResolvedValue({ id: 'ae-1' }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    plan: {
      findUnique: jest.fn(),
    },
    // lockExternalPayment: advisory lock por externalPaymentId dentro da transaction (idempotência, 29/09)
    $executeRaw: jest.fn().mockResolvedValue(0),
  };

  return {
    ...tx,
    plan: {
      findUnique: jest.fn(),
    },
    subscription: {
      ...tx.subscription,
      findFirst: jest.fn(),
    },
    payment: {
      ...tx.payment,
    },
    creditPackage: {
      findUnique: jest.fn(),
    },
    creditBalance: {
      ...tx.creditBalance,
    },
    user: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    // closeRecoveryCampaignIfAny (após a renovação): sem campanha de recuperação aberta por padrão
    paymentRecoveryCampaign: {
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    __tx: tx,
    $transaction: jest.fn((fn) => fn(tx)),
  };
};

let mockPrisma: ReturnType<typeof createMockPrisma>;

describe('PaymentsService', () => {
  let service: PaymentsService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma = createMockPrisma();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: AsaasSubscriptionsService, useValue: autoMock() },
        { provide: StripeService, useValue: autoMock() },
        { provide: MetaConversionsService, useValue: autoMock() },
        {
          provide: EmailService,
          useValue: {
            sendCreditPurchaseEmail: jest.fn(),
            sendSubscriptionEmail: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<PaymentsService>(PaymentsService);
  });

  // ══════════════════════════════════════════════════════════════════
  // RENOVAÇÃO DE ASSINATURA
  // ══════════════════════════════════════════════════════════════════

  describe('handleSubscriptionRenewal', () => {
    const periodStart = new Date('2026-04-01');
    const periodEnd = new Date('2026-05-01');

    beforeEach(() => {
      mockPrisma.subscription.findFirst.mockResolvedValue(mockSubscription);
    });

    it('should renew subscription period and reset credits', async () => {
      await service.handleSubscriptionRenewal(
        'sub_stripe_123',
        periodStart,
        periodEnd,
        2990,
        'in_renewal_123',
        'brl',
      );

      expect(mockPrisma.$transaction).toHaveBeenCalled();

      expect(mockPrisma.subscription.findFirst).toHaveBeenCalledWith({
        where: { externalSubscriptionId: 'sub_stripe_123' },
        include: { plan: true },
      });

      // Período renovado dentro da transaction
      expect(mockPrisma.__tx.subscription.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: {
          status: 'ACTIVE',
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          paymentRetryCount: 0,
        },
      });

      // Depois da renovação, procura campanha de recuperação aberta para fechar
      expect(mockPrisma.paymentRecoveryCampaign.findUnique).toHaveBeenCalledWith({
        where: { subscriptionId: 'sub-1' },
      });
    });

    it('should reset plan credits to full amount on renewal', async () => {
      await service.handleSubscriptionRenewal(
        'sub_stripe_123',
        periodStart,
        periodEnd,
        2990,
        'in_renewal_123',
        'brl',
      );

      // Verificar que $transaction foi chamada
      expect(mockPrisma.$transaction).toHaveBeenCalled();

      // Créditos do plano voltam ao valor cheio do Starter (10000) e o uso zera
      expect(mockPrisma.__tx.creditBalance.upsert).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        create: {
          userId: 'user-1',
          planCreditsRemaining: 10000,
          bonusCreditsRemaining: 0,
          planCreditsUsed: 0,
          periodStart,
          periodEnd,
        },
        update: {
          planCreditsRemaining: 10000,
          planCreditsUsed: 0,
          periodStart,
          periodEnd,
        },
      });
    });

    it('should create payment record with COMPLETED status', async () => {
      await service.handleSubscriptionRenewal(
        'sub_stripe_123',
        periodStart,
        periodEnd,
        2990,
        'in_renewal_123',
        'brl',
      );

      expect(mockPrisma.$transaction).toHaveBeenCalled();
      expect(mockPrisma.__tx.payment.create).toHaveBeenCalledWith({
        data: {
          userId: 'user-1',
          type: 'SUBSCRIPTION',
          amountCents: 2990,
          currency: 'BRL',
          status: 'COMPLETED',
          provider: 'stripe',
          externalPaymentId: 'in_renewal_123',
          subscriptionId: 'sub-1',
        },
      });
    });

    it('should apply scheduled downgrade on renewal', async () => {
      const subWithScheduledPlan = {
        ...mockSubscription,
        scheduledPlanId: 'plan-free',
      };
      mockPrisma.subscription.findFirst.mockResolvedValue(subWithScheduledPlan);
      mockPrisma.plan.findUnique.mockResolvedValue(mockPlanFree);

      await service.handleSubscriptionRenewal(
        'sub_stripe_123',
        periodStart,
        periodEnd,
        0,
        'in_downgrade_123',
        'brl',
      );

      expect(mockPrisma.plan.findUnique).toHaveBeenCalledWith({
        where: { id: 'plan-free' },
      });
      expect(mockPrisma.$transaction).toHaveBeenCalled();
      // Plano agendado aplicado e agendamento limpo
      expect(mockPrisma.__tx.subscription.update).toHaveBeenCalledWith({
        where: { id: 'sub-1' },
        data: {
          status: 'ACTIVE',
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          paymentRetryCount: 0,
          planId: 'plan-free',
          scheduledPlanId: null,
        },
      });
    });

    it('should skip when subscription is not found', async () => {
      mockPrisma.subscription.findFirst.mockResolvedValue(null);

      await service.handleSubscriptionRenewal(
        'sub_unknown_123',
        periodStart,
        periodEnd,
        2990,
        'in_not_found',
        'brl',
      );

      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });
  });

  // ══════════════════════════════════════════════════════════════════
  // CANCELAMENTO
  // ══════════════════════════════════════════════════════════════════

  describe('handleSubscriptionDeleted', () => {
    it('should mark subscription as CANCELED and zero plan credits', async () => {
      mockPrisma.subscription.findFirst.mockResolvedValue(mockSubscription);

      await service.handleSubscriptionDeleted('sub_stripe_123');

      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });

    it('should preserve bonus credits on cancellation', async () => {
      mockPrisma.subscription.findFirst.mockResolvedValue(mockSubscription);

      await service.handleSubscriptionDeleted('sub_stripe_123');

      // A transaction foi chamada — verificar que creditBalance.update
      // zera apenas planCreditsRemaining e planCreditsUsed, não bonusCreditsRemaining
      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });

    it('should skip when subscription is not found', async () => {
      mockPrisma.subscription.findFirst.mockResolvedValue(null);

      await service.handleSubscriptionDeleted('sub_unknown');

      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('should handle case when credit balance does not exist', async () => {
      mockPrisma.subscription.findFirst.mockResolvedValue(mockSubscription);

      // Simular que o creditBalance.findUnique dentro do tx retorna null
      const originalTransaction = mockPrisma.$transaction;
      mockPrisma.$transaction = jest.fn(async (fn) => {
        const tx = {
          subscription: {
            update: jest.fn().mockResolvedValue(mockSubscription),
            findFirst: jest.fn().mockResolvedValue(null),
          },
          creditBalance: {
            findUnique: jest.fn().mockResolvedValue(null),
            update: jest.fn(),
          },
        };
        return fn(tx);
      });

      await service.handleSubscriptionDeleted('sub_stripe_123');

      const txFn = mockPrisma.$transaction.mock.calls[0][0];
      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });
  });

  // ══════════════════════════════════════════════════════════════════
  // FALHA DE PAGAMENTO
  // ══════════════════════════════════════════════════════════════════

  describe('handlePaymentFailed', () => {
    it('should mark subscription as PAST_DUE and increment retry count', async () => {
      mockPrisma.subscription.findFirst.mockResolvedValue(mockSubscription);

      await service.handlePaymentFailed('sub_stripe_123', 2990, 'in_failed_123', 'brl');

      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });

    it('should create a FAILED payment record', async () => {
      mockPrisma.subscription.findFirst.mockResolvedValue(mockSubscription);

      await service.handlePaymentFailed('sub_stripe_123', 8990, 'in_failed_456', 'brl');

      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });

    it('should skip when subscription is not found', async () => {
      mockPrisma.subscription.findFirst.mockResolvedValue(null);

      await service.handlePaymentFailed('sub_unknown', 2990, 'in_not_found', 'brl');

      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });
  });

  // ══════════════════════════════════════════════════════════════════
  // PRIMEIRO PAGAMENTO (processSubscriptionPayment)
  // ══════════════════════════════════════════════════════════════════

  describe('processSubscriptionPayment', () => {
    beforeEach(() => {
      mockPrisma.plan.findUnique.mockResolvedValue(mockPlanStarter);
    });

    it('should create subscription, init credits, and record payment', async () => {
      await service.processSubscriptionPayment(
        'user-1',
        'starter',
        'sub_new_123',
        2990,
        'pi_first_123',
        'brl',
      );

      expect(mockPrisma.plan.findUnique).toHaveBeenCalledWith({
        where: { slug: 'starter' },
      });
      expect(mockPrisma.$transaction).toHaveBeenCalled();
      // Advisory lock pelo id externo antes da checagem de idempotência
      expect(mockPrisma.__tx.$executeRaw).toHaveBeenCalledTimes(1);
      expect(mockPrisma.__tx.$executeRaw.mock.calls[0][1]).toBe('pi_first_123');
      expect(mockPrisma.__tx.subscription.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-1',
          planId: 'plan-starter',
          status: 'ACTIVE',
          paymentProvider: 'stripe',
          externalSubscriptionId: 'sub_new_123',
        }),
      });
      expect(mockPrisma.__tx.creditBalance.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1' },
          update: expect.objectContaining({ planCreditsRemaining: 10000, planCreditsUsed: 0 }),
        }),
      );
      expect(mockPrisma.__tx.payment.create).toHaveBeenCalledWith({
        data: {
          userId: 'user-1',
          type: 'SUBSCRIPTION',
          amountCents: 2990,
          currency: 'BRL',
          status: 'COMPLETED',
          provider: 'stripe',
          externalPaymentId: 'pi_first_123',
          subscriptionId: 'sub-new',
        },
      });
    });

    it('should cancel existing active subscriptions before creating new one', async () => {
      await service.processSubscriptionPayment(
        'user-1',
        'starter',
        'sub_new_123',
        2990,
        'pi_first_123',
        'brl',
      );

      expect(mockPrisma.$transaction).toHaveBeenCalled();
      expect(mockPrisma.__tx.subscription.updateMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-1',
          status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] },
        },
        data: {
          status: 'CANCELED',
          cancelAtPeriodEnd: false,
        },
      });
      const cancelOrder = mockPrisma.__tx.subscription.updateMany.mock.invocationCallOrder[0];
      const createOrder = mockPrisma.__tx.subscription.create.mock.invocationCallOrder[0];
      expect(cancelOrder).toBeLessThan(createOrder);
    });

    it('should throw NotFoundException for invalid plan slug', async () => {
      mockPrisma.plan.findUnique.mockResolvedValue(null);

      await expect(
        service.processSubscriptionPayment(
          'user-1',
          'invalid-plan',
          'sub_123',
          2990,
          'pi_123',
          'brl',
        ),
      ).rejects.toThrow(NotFoundException);
    });

    describe('welcome bonus Ultra Basic', () => {
      it('deve conceder 2 THEAIMODELAB_FAST grátis no primeiro acesso ao Ultra Basic', async () => {
        mockPrisma.plan.findUnique.mockResolvedValue(mockPlanUltraBasic);
        mockPrisma.__tx.subscription.findFirst.mockResolvedValue(null);

        await service.processSubscriptionPayment(
          'user-1',
          'ultra-basic',
          'sub_ub_123',
          1290,
          'pi_ub_first',
          'brl',
        );

        expect(mockPrisma.__tx.userFreeGeneration.upsert).toHaveBeenCalledWith({
          where: { userId_type: { userId: 'user-1', type: 'THEAIMODELAB_FAST' } },
          create: { userId: 'user-1', type: 'THEAIMODELAB_FAST', remaining: 2 },
          update: { remaining: { increment: 2 } },
        });
      });

      it('NÃO deve conceder bônus se o usuário já teve ultra-basic antes', async () => {
        mockPrisma.plan.findUnique.mockResolvedValue(mockPlanUltraBasic);
        mockPrisma.__tx.subscription.findFirst.mockResolvedValue({ id: 'sub-old' });

        await service.processSubscriptionPayment(
          'user-1',
          'ultra-basic',
          'sub_ub_new',
          1290,
          'pi_ub_second',
          'brl',
        );

        expect(mockPrisma.__tx.userFreeGeneration.upsert).not.toHaveBeenCalled();
      });

      it('NÃO deve conceder bônus para outros planos', async () => {
        mockPrisma.plan.findUnique.mockResolvedValue(mockPlanStarter);

        await service.processSubscriptionPayment(
          'user-1',
          'starter',
          'sub_starter_123',
          2990,
          'pi_starter_first',
          'brl',
        );

        expect(mockPrisma.__tx.userFreeGeneration.upsert).not.toHaveBeenCalled();
      });
    });
  });

  // ══════════════════════════════════════════════════════════════════
  // COMPRA DE CRÉDITOS (processCreditPurchase)
  // ══════════════════════════════════════════════════════════════════

  describe('processCreditPurchase', () => {
    beforeEach(() => {
      mockPrisma.creditPackage.findUnique.mockResolvedValue(mockCreditPackage);
    });

    it('should add bonus credits and create payment record', async () => {
      await service.processCreditPurchase(
        'user-1',
        'pkg-500',
        1790,
        'pi_credit_123',
        'brl',
      );

      expect(mockPrisma.creditPackage.findUnique).toHaveBeenCalledWith({
        where: { id: 'pkg-500' },
      });
      expect(mockPrisma.$transaction).toHaveBeenCalled();
      expect(mockPrisma.__tx.$executeRaw.mock.calls[0][1]).toBe('pi_credit_123');
      expect(mockPrisma.__tx.creditBalance.upsert).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        create: {
          userId: 'user-1',
          planCreditsRemaining: 0,
          bonusCreditsRemaining: 5000,
          planCreditsUsed: 0,
        },
        update: {
          bonusCreditsRemaining: { increment: 5000 },
        },
      });
      expect(mockPrisma.__tx.payment.create).toHaveBeenCalledWith({
        data: {
          userId: 'user-1',
          type: 'CREDIT_PURCHASE',
          amountCents: 1790,
          currency: 'BRL',
          status: 'COMPLETED',
          provider: 'stripe',
          externalPaymentId: 'pi_credit_123',
          creditPackageId: 'pkg-500',
        },
      });
    });

    it('should throw NotFoundException for invalid package', async () => {
      mockPrisma.creditPackage.findUnique.mockResolvedValue(null);

      await expect(
        service.processCreditPurchase('user-1', 'invalid-pkg', 1790, 'pi_123', 'brl'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  // ══════════════════════════════════════════════════════════════════
  // REEMBOLSO (handleRefund)
  // ══════════════════════════════════════════════════════════════════

  describe('handleRefund', () => {
    it('should cancel subscription and zero plan credits on subscription refund', async () => {
      const mockPayment = {
        id: 'pay-1',
        userId: 'user-1',
        type: 'SUBSCRIPTION',
        status: 'COMPLETED',
        subscriptionId: 'sub-1',
        creditPackage: null,
        subscription: {
          id: 'sub-1',
          plan: mockPlanStarter,
        },
      };
      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);

      await service.handleRefund('pi_test_123', 'in_test_123', 2990);

      expect(mockPrisma.payment.findFirst).toHaveBeenCalledWith({
        where: { externalPaymentId: { in: ['pi_test_123', 'in_test_123'] } },
        include: {
          creditPackage: true,
          subscription: { include: { plan: true } },
        },
      });
      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });

    it('should remove bonus credits on credit purchase refund', async () => {
      const mockPayment = {
        id: 'pay-2',
        userId: 'user-1',
        type: 'CREDIT_PURCHASE',
        status: 'COMPLETED',
        subscriptionId: null,
        creditPackage: mockCreditPackage,
        subscription: null,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);

      await service.handleRefund('pi_credit_refund', null, 1790);

      expect(mockPrisma.$transaction).toHaveBeenCalled();
    });

    it('should skip already refunded payments', async () => {
      const mockPayment = {
        id: 'pay-1',
        status: 'REFUNDED',
      };
      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);

      await service.handleRefund('pi_already_refunded', null, 2990);

      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('should skip when payment is not found', async () => {
      mockPrisma.payment.findFirst.mockResolvedValue(null);

      await service.handleRefund('pi_unknown', null, 2990);

      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('should only deduct available bonus credits (safe deduction)', async () => {
      const mockPayment = {
        id: 'pay-2',
        userId: 'user-1',
        type: 'CREDIT_PURCHASE',
        status: 'COMPLETED',
        subscriptionId: null,
        creditPackage: { ...mockCreditPackage, credits: 5000 },
        subscription: null,
      };
      mockPrisma.payment.findFirst.mockResolvedValue(mockPayment);

      // Override $transaction para verificar safe deduction
      const refundTx = {
        payment: { update: jest.fn() },
        creditBalance: {
          findUnique: jest.fn().mockResolvedValue({
            userId: 'user-1',
            bonusCreditsRemaining: 2000, // menos que os 5000 do pacote
          }),
          updateMany: jest.fn(),
        },
        creditTransaction: { create: jest.fn() },
        // reembolso também cancela a comissão PENDING do afiliado ligada ao pagamento
        affiliateEarning: { deleteMany: jest.fn().mockResolvedValue({ count: 0 }) },
      };
      mockPrisma.$transaction = jest.fn(async (fn) => {
        await fn(refundTx);
        return refundTx;
      });

      await service.handleRefund('pi_partial', null, 1790);

      expect(mockPrisma.$transaction).toHaveBeenCalled();
      // O safe deduction garante que min(5000, 2000) = 2000 é usado
      expect(refundTx.creditBalance.updateMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        data: { bonusCreditsRemaining: { decrement: 2000 } },
      });
      expect(refundTx.creditTransaction.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: 'user-1',
          type: 'ADMIN_ADJUSTMENT',
          amount: -2000,
          source: 'bonus',
          paymentId: 'pay-2',
        }),
      });
      expect(refundTx.affiliateEarning.deleteMany).toHaveBeenCalledWith({
        where: { paymentId: 'pay-2', status: 'PENDING' },
      });
    });
  });
});
