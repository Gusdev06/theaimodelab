import { FeedbackService, resolveFeedbackRewardCredits } from '../feedback.service';

/** C6 (auditoria de brindes 29/11): o feedback paga FEEDBACK_REWARD_CREDITS (padrão 500), não mais 2.500 fixos. */

function makeService(env: Record<string, string | undefined>) {
  const tx = {
    feedback: { create: jest.fn(async () => ({})) },
    creditBalance: {
      findUnique: jest.fn(async () => ({ userId: 'u1' })),
      create: jest.fn(async () => ({})),
      update: jest.fn(async () => ({})),
    },
    creditTransaction: { create: jest.fn(async () => ({})) },
  };
  const prisma = {
    user: { findUnique: jest.fn(async () => ({ id: 'u1' })) },
    subscription: { findFirst: jest.fn(async () => ({ plan: { slug: 'pro' } })) },
    feedback: { findUnique: jest.fn(async () => null) },
    $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const config = { get: jest.fn((key: string) => env[key]) };
  return { service: new FeedbackService(prisma as any, config as any), tx };
}

const DTO = {
  nps: 9,
  rating: 5,
  goal: 'vender',
  features: [],
  highlight: 'a',
  improve: 'b',
  wishlist: 'c',
} as any;

describe('C6 · recompensa do feedback', () => {
  it('sem env: 500 créditos (antes 2.500)', async () => {
    expect(resolveFeedbackRewardCredits(undefined)).toBe(500);
    const { service, tx } = makeService({});
    const result = await service.submit('u1', DTO);
    expect(result.creditsAwarded).toBe(500);
    expect(tx.creditBalance.update).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      data: { bonusCreditsRemaining: { increment: 500 } },
    });
    expect(tx.creditTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 500, type: 'FEEDBACK_REWARD' }),
    });
  });

  it('a env manda, com teto no valor antigo; lixo cai no padrão', () => {
    expect(resolveFeedbackRewardCredits('300')).toBe(300);
    expect(resolveFeedbackRewardCredits('0')).toBe(0);
    expect(resolveFeedbackRewardCredits('99999')).toBe(2500);
    expect(resolveFeedbackRewardCredits('abc')).toBe(500);
    expect(resolveFeedbackRewardCredits('-10')).toBe(500);
  });

  it('o valor que o site mostra vem do mesmo lugar que a cobrança', () => {
    const { service } = makeService({ FEEDBACK_REWARD_CREDITS: '750' });
    expect(service.rewardCredits()).toBe(750);
  });
});
