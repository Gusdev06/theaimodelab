import { FEEDBACK_REWARD_CREDITS, FeedbackService, resolveFeedbackRewardCredits } from '../feedback.service';

/** C6 (auditoria de brindes 29/11): o feedback paga FEEDBACK_REWARD_CREDITS (1 a 2.500); ausente ou inválida = 500. Produção: 300. */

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
  const ORIGINAL = process.env.FEEDBACK_REWARD_CREDITS;
  beforeEach(() => {
    delete process.env.FEEDBACK_REWARD_CREDITS;
  });
  afterAll(() => {
    if (ORIGINAL === undefined) delete process.env.FEEDBACK_REWARD_CREDITS;
    else process.env.FEEDBACK_REWARD_CREDITS = ORIGINAL;
  });

  it('sem env: 500 créditos (padrão da verificação), gravados iguais no feedback, saldo, transação e retorno', async () => {
    expect(resolveFeedbackRewardCredits(undefined)).toBe(500);
    expect(FEEDBACK_REWARD_CREDITS).toBe(500);
    const { service, tx } = makeService({});
    const result = await service.submit('u1', DTO);
    expect(result.creditsAwarded).toBe(500);
    expect(tx.feedback.create).toHaveBeenCalledWith({ data: expect.objectContaining({ creditsAwarded: 500 }) });
    expect(tx.creditBalance.update).toHaveBeenCalledWith({
      where: { userId: 'u1' },
      data: { bonusCreditsRemaining: { increment: 500 } },
    });
    expect(tx.creditTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 500, type: 'FEEDBACK_REWARD' }),
    });
  });

  it('produção com FEEDBACK_REWARD_CREDITS=300: 300 créditos', async () => {
    const { service, tx } = makeService({ FEEDBACK_REWARD_CREDITS: '300' });
    const result = await service.submit('u1', DTO);
    expect(result.creditsAwarded).toBe(300);
    expect(tx.creditTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 300, type: 'FEEDBACK_REWARD' }),
    });
  });

  it('só 1 a 2.500 vale; 0, negativo, acima do teto e lixo caem no padrão 500', () => {
    expect(resolveFeedbackRewardCredits('300')).toBe(300);
    expect(resolveFeedbackRewardCredits('1')).toBe(1);
    expect(resolveFeedbackRewardCredits('2500')).toBe(2500);
    expect(resolveFeedbackRewardCredits('0')).toBe(500);
    expect(resolveFeedbackRewardCredits('-10')).toBe(500);
    expect(resolveFeedbackRewardCredits('99999')).toBe(500);
    expect(resolveFeedbackRewardCredits('abc')).toBe(500);
    expect(resolveFeedbackRewardCredits('')).toBe(500);
  });

  it('o valor que o site mostra vem do mesmo lugar que a cobrança', () => {
    const { service } = makeService({ FEEDBACK_REWARD_CREDITS: '750' });
    expect(service.rewardCredits()).toBe(750);
  });
});
