import { ForbiddenException } from '@nestjs/common';
import { DailyCreditsService } from '../daily-credits.service';
import { dailyPaidWindowDays, isDailyPaidOnly, isPayingCustomer } from '../paying-customer';

/** candy-retencao L26: créditos de hoje só para quem já pagou (DAILY_CREDITS_PAID_ONLY, padrão desligado). */
describe('DailyCreditsService · trava paidOnly (L26)', () => {
  const NOW = new Date('2026-11-28T15:00:00.000Z');

  function setup(env: Record<string, string>, paying: { sub?: boolean; payment?: boolean; pack?: boolean } = {}) {
    const tx = {
      $executeRaw: jest.fn(async () => 1),
      creditTransaction: { findFirst: jest.fn(async () => null), create: jest.fn(async () => ({ id: 'ct' })) },
      creditBalance: { upsert: jest.fn(async () => ({})) },
    };
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ isActive: true, emailVerified: true })) },
      creditTransaction: { findFirst: jest.fn(async () => null) },
      subscription: { findFirst: jest.fn(async () => (paying.sub ? { id: 's' } : null)) },
      payment: { findFirst: jest.fn(async () => (paying.payment ? { id: 'p' } : null)) },
      pendingFreeGenerationGrant: { findFirst: jest.fn(async () => (paying.pack ? { id: 'g' } : null)) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const config = { get: jest.fn((key: string) => env[key]) } as any;
    const credits = { getBalance: jest.fn(async () => ({ bonusCreditsRemaining: 30, totalCreditsAvailable: 30 })) };
    return { service: new DailyCreditsService(prisma as any, config, credits as any), prisma, tx };
  }

  it('trava desligada (padrão): status igual ao de hoje (sem o campo eligible) e não consulta pagamento', async () => {
    const { service, prisma } = setup({ DAILY_CREDITS_AMOUNT: '30' });
    await expect(service.getStatus('u1', NOW)).resolves.toEqual({
      enabled: true,
      amount: 30,
      claimedToday: false,
      streakDays: 0,
    });
    await expect(service.claim('u1', NOW)).resolves.toMatchObject({ granted: 30 });
    expect(prisma.subscription.findFirst).not.toHaveBeenCalled();
  });

  it('trava ligada + não pagou: eligible=false no status e claim 403 DAILY_NOT_PAYING sem crédito', async () => {
    const { service, tx } = setup({ DAILY_CREDITS_AMOUNT: '30', DAILY_CREDITS_PAID_ONLY: 'true' });
    await expect(service.getStatus('u1', NOW)).resolves.toMatchObject({ enabled: true, eligible: false });
    const error = await service.claim('u1', NOW).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toMatchObject({ code: 'DAILY_NOT_PAYING' });
    expect(tx.creditBalance.upsert).not.toHaveBeenCalled();
  });

  it('trava ligada + pagante (plano, pagamento ou pack nos 30 dias): eligible=true e o claim credita', async () => {
    for (const paying of [{ sub: true }, { payment: true }, { pack: true }]) {
      const { service, tx } = setup({ DAILY_CREDITS_AMOUNT: '30', DAILY_CREDITS_PAID_ONLY: 'on' }, paying);
      await expect(service.getStatus('u1', NOW)).resolves.toMatchObject({ eligible: true });
      await expect(service.claim('u1', NOW)).resolves.toMatchObject({ granted: 30 });
      expect(tx.creditBalance.upsert).toHaveBeenCalled();
    }
  });

  it('janela de pagante: padrão 30, teto 90; flag só com true/on/1', async () => {
    expect(dailyPaidWindowDays({})).toBe(30);
    expect(dailyPaidWindowDays({ DAILY_CREDITS_PAID_WINDOW_DAYS: '400' })).toBe(90);
    expect(isDailyPaidOnly({})).toBe(false);
    expect(isDailyPaidOnly({ DAILY_CREDITS_PAID_ONLY: 'false' })).toBe(false);
    const client = {
      subscription: { findFirst: jest.fn(async () => null) },
      payment: { findFirst: jest.fn(async () => null) },
      pendingFreeGenerationGrant: { findFirst: jest.fn(async () => null) },
    };
    await expect(isPayingCustomer(client as any, 'u1', NOW)).resolves.toBe(false);
    const since = (client.payment.findFirst.mock.calls[0] as any[])[0].where.createdAt.gte as Date;
    expect(NOW.getTime() - since.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
  });
});
