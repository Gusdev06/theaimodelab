import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RewardsService } from '../rewards.service';
import { planMatchesExcluded, resolveWeeklyEligibility, weeklyEligibilityRules } from '../weekly-eligibility';

/** C5 e C19 (auditoria de brindes 29/11, com os ajustes da verificação): bônus de quarta só para plano com margem. */

const WEDNESDAY = new Date('2026-12-02T15:00:00Z'); // quarta 02/12/2026 12:00 em Brasília
const DEPLOY = '2026-12-01T03:00:00Z';
const PRODUCTION = {
  WEEKLY_CLAIM_MIN_PLAN_CREDITS: '4000',
  WEEKLY_CLAIM_GRANDFATHER_BEFORE: DEPLOY,
  WEEKLY_CLAIM_EXCLUDE_PLANS: 'studio',
  WEEKLY_CLAIM_EXCLUDE_FROM: DEPLOY,
};

const sub = (
  slug: string,
  creditsPerMonth: number,
  periodStart: string,
  periodEnd: string,
  basePlanSlug: string | null = null,
) => ({
  currentPeriodStart: new Date(periodStart),
  currentPeriodEnd: new Date(periodEnd),
  plan: { slug, creditsPerMonth, basePlanSlug },
});

describe('resolveWeeklyEligibility', () => {
  it('sem as envs: todo assinante pago é elegível (igual hoje)', () => {
    const rules = weeklyEligibilityRules({});
    expect(resolveWeeklyEligibility(sub('ultra-basic', 700, '2026-12-01', '2026-12-31'), rules, WEDNESDAY)).toEqual({
      weeklyEligible: true, excludedByPlan: false, reason: null, grandfatheredUntil: null,
    });
    expect(resolveWeeklyEligibility(sub('studio', 80000, '2026-12-01', '2026-12-31'), rules, WEDNESDAY).weeklyEligible).toBe(true);
    expect(resolveWeeklyEligibility(null, rules, WEDNESDAY)).toEqual({
      weeklyEligible: false, excludedByPlan: false, reason: 'not_subscriber', grandfatheredUntil: null,
    });
  });

  it('C5 piso 4000: só o Ultra Basic (700) sai; Starter (4000), Basic (7000) e Creator seguem', () => {
    const rules = weeklyEligibilityRules(PRODUCTION);
    const nova = (slug: string, credits: number) => sub(slug, credits, '2026-12-01T12:00:00Z', '2026-12-31');
    expect(resolveWeeklyEligibility(nova('ultra-basic', 700), rules, WEDNESDAY)).toEqual({
      weeklyEligible: false, excludedByPlan: false, reason: 'plan_below_minimum', grandfatheredUntil: null,
    });
    for (const [slug, credits] of [['starter', 4000], ['basic', 7000], ['creator', 12000], ['pro', 30000]] as const) {
      expect(resolveWeeklyEligibility(nova(slug, credits), rules, WEDNESDAY).weeklyEligible).toBe(true);
    }
  });

  it('C5 carência: período que começou antes do corte recebe até currentPeriodEnd; renovou depois, perde', () => {
    const rules = weeklyEligibilityRules(PRODUCTION);
    const antiga = sub('ultra-basic', 700, '2026-11-20', '2026-12-20');
    expect(resolveWeeklyEligibility(antiga, rules, WEDNESDAY)).toEqual({
      weeklyEligible: true, excludedByPlan: false, reason: null, grandfatheredUntil: '2026-12-20T00:00:00.000Z',
    });
    // período já vencido (renovação ainda não processada): sem carência
    expect(resolveWeeklyEligibility(antiga, rules, new Date('2026-12-23T15:00:00Z')).weeklyEligible).toBe(false);
    // a renovação move currentPeriodStart para depois do corte (mesma linha)
    const renovada = sub('ultra-basic', 700, '2026-12-20', '2027-01-20');
    expect(resolveWeeklyEligibility(renovada, rules, new Date('2026-12-23T15:00:00Z')).reason).toBe('plan_below_minimum');
  });

  it('C5 sem WEEKLY_CLAIM_GRANDFATHER_BEFORE: sem carência', () => {
    const rules = weeklyEligibilityRules({ WEEKLY_CLAIM_MIN_PLAN_CREDITS: '4000' });
    expect(resolveWeeklyEligibility(sub('ultra-basic', 700, '2026-11-20', '2026-12-20'), rules, WEDNESDAY).weeklyEligible).toBe(false);
  });

  it('C19: studio casa o slug, as variações e o plano-base', () => {
    expect(planMatchesExcluded({ slug: 'studio' }, ['studio'])).toBe(true);
    expect(planMatchesExcluded({ slug: 'Studio-30d' }, ['studio'])).toBe(true);
    expect(planMatchesExcluded({ slug: 'studio-90d' }, ['studio'])).toBe(true);
    expect(planMatchesExcluded({ slug: 'studio-anual' }, ['studio'])).toBe(true);
    expect(planMatchesExcluded({ slug: 'plano-x', basePlanSlug: 'studio' }, ['studio'])).toBe(true);
    expect(planMatchesExcluded({ slug: 'studios' }, ['studio'])).toBe(false);
    expect(planMatchesExcluded({ slug: 'pro' }, ['studio'])).toBe(false);
  });

  it('C19: Studio novo (período a partir do corte) fica fora com excludedByPlan', () => {
    const rules = weeklyEligibilityRules(PRODUCTION);
    expect(resolveWeeklyEligibility(sub('studio', 80000, '2026-12-01T12:00:00Z', '2026-12-31'), rules, WEDNESDAY)).toEqual({
      weeklyEligible: false, excludedByPlan: true, reason: 'plan_excluded', grandfatheredUntil: null,
    });
    expect(resolveWeeklyEligibility(sub('studio-30d', 80000, '2026-12-01T12:00:00Z', '2026-12-31'), rules, WEDNESDAY).excludedByPlan).toBe(true);
  });

  it('C19: Studio que já assina mantém até a renovação (currentPeriodStart antes do corte)', () => {
    const rules = weeklyEligibilityRules(PRODUCTION);
    const antiga = sub('studio', 80000, '2026-11-15', '2026-12-15');
    expect(resolveWeeklyEligibility(antiga, rules, WEDNESDAY)).toEqual({
      weeklyEligible: true, excludedByPlan: false, reason: null, grandfatheredUntil: '2026-12-15T00:00:00.000Z',
    });
    const renovada = sub('studio', 80000, '2026-12-15', '2027-01-15');
    expect(resolveWeeklyEligibility(renovada, rules, new Date('2026-12-16T15:00:00Z')).excludedByPlan).toBe(true);
  });

  it('C19 sem WEEKLY_CLAIM_EXCLUDE_FROM: sai na hora', () => {
    const rules = weeklyEligibilityRules({ WEEKLY_CLAIM_EXCLUDE_PLANS: 'studio' });
    expect(resolveWeeklyEligibility(sub('studio', 80000, '2026-11-15', '2026-12-15'), rules, WEDNESDAY).excludedByPlan).toBe(true);
  });
});

describe('RewardsService com as regras de produção', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    jest.setSystemTime(WEDNESDAY);
  });
  afterEach(() => jest.useRealTimers());

  function makeService(subscription: unknown, env: Record<string, string> = PRODUCTION) {
    const tx = {
      weeklyClaim: { create: jest.fn(async () => ({})) },
      creditBalance: { upsert: jest.fn(async () => ({})) },
      creditTransaction: { create: jest.fn(async () => ({})) },
      userFreeGeneration: { upsert: jest.fn(async () => ({})) },
    };
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ id: 'u1' })) },
      subscription: { findFirst: jest.fn(async () => subscription) },
      plan: { findFirst: jest.fn(async () => ({ name: 'Starter' })) },
      weeklyClaim: { findUnique: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const config = { get: jest.fn((key: string) => env[key]) } as unknown as ConfigService;
    return { service: new RewardsService(prisma as never, config), prisma };
  }

  it('Ultra Basic novo: isPaying segue true, weeklyEligible false, canClaim false, plano mínimo Starter', async () => {
    const { service, prisma } = makeService(sub('ultra-basic', 700, '2026-12-01T12:00:00Z', '2026-12-31'));
    const status = await service.getWeeklyClaimStatus('u1');
    expect(status).toMatchObject({
      isPaying: true, weeklyEligible: false, excludedByPlan: false, weeklyMinPlanName: 'Starter', canClaim: false,
    });
    expect(prisma.plan.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ creditsPerMonth: { gte: 4000 } }) }),
    );
  });

  it('Ultra Basic novo resgatando: 403 com o texto do piso, sem tocar no saldo', async () => {
    const { service, prisma } = makeService(sub('ultra-basic', 700, '2026-12-01T12:00:00Z', '2026-12-31'));
    const error = await service.claimWeekly('u1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toMatchObject({
      code: 'WEEKLY_CLAIM_PLAN_BELOW_MINIMUM',
      message: 'Bônus de quarta nos planos Starter ou acima.',
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('Studio novo: status com excludedByPlan e 403 próprio, sem tocar no saldo', async () => {
    const { service, prisma } = makeService(sub('studio', 80000, '2026-12-01T12:00:00Z', '2026-12-31'));
    const status = await service.getWeeklyClaimStatus('u1');
    expect(status).toMatchObject({ isPaying: true, weeklyEligible: false, excludedByPlan: true, canClaim: false });
    const error = await service.claimWeekly('u1').catch((e: unknown) => e);
    expect((error as ForbiddenException).getResponse()).toMatchObject({ code: 'WEEKLY_CLAIM_PLAN_EXCLUDED', excludedByPlan: true });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('Starter novo e Studio antigo (carência) resgatam', async () => {
    const starter = makeService(sub('starter', 4000, '2026-12-01T12:00:00Z', '2026-12-31'));
    expect((await starter.service.claimWeekly('u1')).weeklyEligible).toBe(true);
    expect(starter.prisma.$transaction).toHaveBeenCalled();
    const studio = makeService(sub('studio', 80000, '2026-11-15', '2026-12-15'));
    const status = await studio.service.claimWeekly('u1');
    expect(studio.prisma.$transaction).toHaveBeenCalled();
    expect(status.grandfatheredUntil).toBe('2026-12-15T00:00:00.000Z');
  });

  it('sem as envs: campos novos neutros (weeklyEligible = isPaying, sem plano mínimo, sem exclusão)', async () => {
    const { service, prisma } = makeService(sub('ultra-basic', 700, '2026-12-01', '2026-12-31'), {});
    const status = await service.getWeeklyClaimStatus('u1');
    expect(status).toMatchObject({
      isPaying: true, weeklyEligible: true, weeklyMinPlanName: null, excludedByPlan: false, canClaim: true,
    });
    expect(prisma.plan.findFirst).not.toHaveBeenCalled();
  });
});
