import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RewardsService } from '../rewards.service';
import { resolveWeeklyEligibility, weeklyEligibilityRules } from '../weekly-eligibility';

/** C5 e C19 (auditoria de brindes 29/11): bônus de quarta só para plano com margem. */

const WEDNESDAY = new Date('2026-12-02T15:00:00Z'); // quarta 02/12/2026 12:00 em Brasília
const RULES_ON = {
  WEEKLY_CLAIM_MIN_PLAN_CREDITS: '12000',
  WEEKLY_CLAIM_EXCLUDE_PLANS: 'studio,studio-30d',
  WEEKLY_CLAIM_RULES_SINCE: '2026-11-30T03:00:00Z',
};

const sub = (slug: string, creditsPerMonth: number, createdAt: string, periodStart?: string, periodEnd?: string) => ({
  createdAt: new Date(createdAt),
  currentPeriodStart: periodStart ? new Date(periodStart) : null,
  currentPeriodEnd: periodEnd ? new Date(periodEnd) : null,
  plan: { slug, creditsPerMonth },
});

describe('resolveWeeklyEligibility', () => {
  it('revisão: regra ligada sem a data usa o corte de reserva (quem já assinava não perde na hora)', () => {
    const boot = new Date('2026-12-01T10:00:00Z');
    const rules = weeklyEligibilityRules({ WEEKLY_CLAIM_MIN_PLAN_CREDITS: '12000' }, boot);
    expect(rules.rulesSince).toEqual(boot);
    expect(rules.rulesSinceFromFallback).toBe(true);
    const antiga = sub('ultra-basic', 700, '2026-11-20', '2026-11-20', '2026-12-20');
    expect(resolveWeeklyEligibility(antiga, rules, WEDNESDAY)).toEqual({
      eligible: true, reason: null, grandfatheredUntil: '2026-12-20T00:00:00.000Z',
    });
    const nova = sub('ultra-basic', 700, '2026-12-01T12:00:00Z', '2026-12-01T12:00:00Z', '2026-12-31');
    expect(resolveWeeklyEligibility(nova, rules, WEDNESDAY).reason).toBe('plan_below_minimum');
  });

  it('revisão: sem regra ligada o corte de reserva não entra; data na env tem preferência', () => {
    const boot = new Date('2026-12-01T10:00:00Z');
    expect(weeklyEligibilityRules({}, boot)).toEqual(expect.objectContaining({ rulesSince: null, rulesSinceFromFallback: false }));
    const withDate = weeklyEligibilityRules(RULES_ON, boot);
    expect(withDate.rulesSince).toEqual(new Date('2026-11-30T03:00:00Z'));
    expect(withDate.rulesSinceFromFallback).toBe(false);
  });

  it('sem as envs: todo assinante pago é elegível (igual hoje)', () => {
    const rules = weeklyEligibilityRules({});
    expect(resolveWeeklyEligibility(sub('ultra-basic', 700, '2026-12-01'), rules, WEDNESDAY)).toEqual({
      eligible: true, reason: null, grandfatheredUntil: null,
    });
    expect(resolveWeeklyEligibility(sub('studio', 40000, '2026-12-01'), rules, WEDNESDAY).eligible).toBe(true);
    expect(resolveWeeklyEligibility(null, rules, WEDNESDAY).reason).toBe('not_subscriber');
  });

  it('com o piso: plano abaixo de 12.000 cr/mês fica de fora; Creator e acima seguem', () => {
    const rules = weeklyEligibilityRules(RULES_ON);
    expect(resolveWeeklyEligibility(sub('ultra-basic', 700, '2026-12-01'), rules, WEDNESDAY)).toEqual({
      eligible: false, reason: 'plan_below_minimum', grandfatheredUntil: null,
    });
    expect(resolveWeeklyEligibility(sub('creator', 12000, '2026-12-01'), rules, WEDNESDAY).eligible).toBe(true);
  });

  it('Studio (e o avulso de 30 d) fica de fora para assinatura nova', () => {
    const rules = weeklyEligibilityRules(RULES_ON);
    expect(resolveWeeklyEligibility(sub('studio', 40000, '2026-12-01'), rules, WEDNESDAY).reason).toBe('plan_excluded');
    expect(resolveWeeklyEligibility(sub('Studio-30d', 40000, '2026-12-01'), rules, WEDNESDAY).reason).toBe('plan_excluded');
  });

  it('quem já assinava antes das regras recebe até o fim do período que corria', () => {
    const rules = weeklyEligibilityRules(RULES_ON);
    const antiga = sub('ultra-basic', 700, '2026-11-10', '2026-11-10', '2026-12-10');
    expect(resolveWeeklyEligibility(antiga, rules, WEDNESDAY)).toEqual({
      eligible: true, reason: null, grandfatheredUntil: '2026-12-10T00:00:00.000Z',
    });
    // depois do fim do período: regra nova
    expect(resolveWeeklyEligibility(antiga, rules, new Date('2026-12-16T15:00:00Z')).eligible).toBe(false);
  });

  it('renovou depois das regras (período novo): regra nova, mesmo sendo assinante antiga', () => {
    const rules = weeklyEligibilityRules(RULES_ON);
    const renovada = sub('studio', 40000, '2026-10-05', '2026-12-01', '2026-12-31');
    expect(resolveWeeklyEligibility(renovada, rules, WEDNESDAY).reason).toBe('plan_excluded');
  });
});

describe('RewardsService com as regras ligadas', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    jest.setSystemTime(WEDNESDAY);
  });
  afterEach(() => jest.useRealTimers());

  function makeService(subscription: unknown) {
    const tx = {
      weeklyClaim: { create: jest.fn(async () => ({})) },
      creditBalance: { upsert: jest.fn(async () => ({})) },
      creditTransaction: { create: jest.fn(async () => ({})) },
      userFreeGeneration: { upsert: jest.fn(async () => ({})) },
    };
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ id: 'u1' })) },
      subscription: { findFirst: jest.fn(async () => subscription) },
      weeklyClaim: { findUnique: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const env: Record<string, string> = RULES_ON;
    const config = { get: jest.fn((key: string) => env[key]) } as unknown as ConfigService;
    return { service: new RewardsService(prisma as never, config), prisma };
  }

  it('status devolve eligible=false com o motivo e canClaim=false (o site esconde a pílula)', async () => {
    const { service } = makeService(sub('ultra-basic', 700, '2026-12-01', '2026-12-01', '2026-12-31'));
    const status = await service.getWeeklyClaimStatus('u1');
    expect(status).toMatchObject({ isPaying: true, eligible: false, ineligibleReason: 'plan_below_minimum', canClaim: false });
  });

  it('resgate de plano fora da regra: 403 com eligible=false e motivo, sem tocar no saldo', async () => {
    const { service, prisma } = makeService(sub('studio', 40000, '2026-12-01', '2026-12-01', '2026-12-31'));
    const error = await service.claimWeekly('u1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toMatchObject({
      code: 'WEEKLY_CLAIM_NOT_ELIGIBLE', reason: 'plan_excluded', eligible: false,
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('Pro novo continua resgatando', async () => {
    const { service, prisma } = makeService(sub('pro', 25000, '2026-12-01', '2026-12-01', '2026-12-31'));
    const status = await service.claimWeekly('u1');
    expect(prisma.$transaction).toHaveBeenCalled();
    expect(status.eligible).toBe(true);
  });
});
