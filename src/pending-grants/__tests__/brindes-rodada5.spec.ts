import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminService } from '../../admin/admin.service';
import { AdminController } from '../../admin/admin.controller';
import { EmailService } from '../../email/email.service';
import { FeedbackService } from '../../feedback/feedback.service';
import { RewardsService } from '../../rewards/rewards.service';
import { findPackPurchase, parsePackCodes } from '../../retencao/pack-purchase';
import { freeGenCapMaxSeconds } from '../../credits/free-gen-caps';
import { subscriptionCountsAsPaid } from '../../subscriptions/courtesy-period';
import {
  COCKPIT_ISCA_EMAILED_SOURCE,
  COCKPIT_ISCA_GRANT_SOURCE,
  claimPerfectpaySaleForManualGrant,
  recordManualSaleGrant,
} from '../pending-grants.service';

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({ emails: { send: jest.fn() } })),
}));

/** Rodada 5 da auditoria de brindes (29/11): achados da revisão da PR #90. */

const WEDNESDAY = new Date('2026-12-02T15:00:00Z');

describe('C20 · e-mail de acesso da isca segue o bundle da venda (PP_BUNDLE_LIVE_TYPES)', () => {
  function build(env: Record<string, string | undefined>) {
    const all: Record<string, string | undefined> = {
      RESEND_API_KEY: 'k',
      RESEND_FROM_EMAIL: 'noreply@theaimodelab.com',
      FRONTEND_URL: 'https://www.theaimodelab.com',
      LOGO_URL: '',
      ...env,
    };
    const service = new EmailService({ get: (key: string) => all[key] } as any);
    service.onModuleInit();
    const send = jest.fn(async () => ({ error: null }));
    (service as any).client = { emails: { send } };
    return { service, html: () => (send.mock.calls.at(-1) as any[])[0].html as string };
  }
  const ORIGINAL = process.env.PP_BUNDLE_LIVE_TYPES;
  beforeEach(() => delete process.env.PP_BUNDLE_LIVE_TYPES);
  afterAll(() => {
    if (ORIGINAL === undefined) delete process.env.PP_BUNDLE_LIVE_TYPES;
    else process.env.PP_BUNDLE_LIVE_TYPES = ORIGINAL;
  });

  it('sem a env: texto de hoje nas 3 línguas ("2 com cada modelo")', async () => {
    const { service, html } = build({});
    await service.sendPendingGrantsEmail('a@b.com', null, 'pt');
    expect(html()).toContain('2 com cada modelo');
    await service.sendPendingGrantsEmail('a@b.com', null, 'en');
    expect(html()).toContain('2 with every model');
    await service.sendPendingGrantsEmail('a@b.com', null, 'es');
    expect(html()).toContain('2 con cada modelo');
  });

  it('com PP_BUNDLE_LIVE_TYPES=on: "38 gerações grátis nos modelos" nas 3 línguas, sem "2 com cada"', async () => {
    const { service, html } = build({ PP_BUNDLE_LIVE_TYPES: 'on' });
    await service.sendPendingGrantsEmail('a@b.com', null, 'pt');
    expect(html()).toContain('<strong>38 gerações grátis</strong> nos modelos');
    expect(html()).not.toContain('2 com cada modelo');
    await service.sendPendingGrantsEmail('a@b.com', null, 'en');
    expect(html()).toContain('<strong>38 free generations</strong> across the models');
    expect(html()).not.toContain('2 with every model');
    await service.sendPendingGrantsEmail('a@b.com', null, 'es');
    expect(html()).toContain('<strong>38 generaciones gratis</strong> en los modelos');
    expect(html()).not.toContain('2 con cada modelo');
  });

  it('bundle básico (Hubla/Hotmart/CartPanda): "1 Veo 3.1 Fast" vira "1 Seedream" só com a env', async () => {
    const off = build({});
    await off.service.sendPendingGrantsEmail('a@b.com', null, 'pt', 'basic');
    expect(off.html()).toContain('1 vídeo Veo 3.1 Fast');
    const on = build({ PP_BUNDLE_LIVE_TYPES: 'on' });
    await on.service.sendPendingGrantsEmail('a@b.com', null, 'pt', 'basic');
    expect(on.html()).toContain('1 geração Seedream');
    expect(on.html()).not.toContain('Veo 3.1 Fast');
  });
});

describe('Semanal · nome do plano mínimo, tipo antigo e cortesia vencida', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    jest.setSystemTime(WEDNESDAY);
  });
  afterEach(() => jest.useRealTimers());

  function makeService(subscription: unknown, env: Record<string, string>, current: number | null = null) {
    const tx = {
      weeklyClaim: { create: jest.fn(async () => ({})) },
      creditBalance: { upsert: jest.fn(async () => ({})) },
      creditTransaction: { create: jest.fn(async () => ({})) },
      userFreeGeneration: {
        upsert: jest.fn(async () => ({})),
        findUnique: jest.fn(async () => (current === null ? null : { remaining: current })),
      },
    };
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ id: 'u1' })) },
      subscription: { findFirst: jest.fn(async () => subscription) },
      plan: { findFirst: jest.fn(async () => ({ name: 'Starter' })) },
      weeklyClaim: { findUnique: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    };
    const config = { get: jest.fn((key: string) => env[key]) } as unknown as ConfigService;
    return { service: new RewardsService(prisma as never, config), prisma, tx };
  }
  const ultraBasic = {
    paymentProvider: 'perfectpay',
    currentPeriodStart: new Date('2026-12-01T12:00:00Z'),
    currentPeriodEnd: new Date('2026-12-31'),
    plan: { slug: 'ultra-basic', creditsPerMonth: 700, basePlanSlug: null },
  };

  it('plano mínimo: a consulta NÃO filtra isActive (Starter está isActive=false no seed)', async () => {
    const { service, prisma } = makeService(ultraBasic, { WEEKLY_CLAIM_MIN_PLAN_CREDITS: '4000' });
    const status = await service.getWeeklyClaimStatus('u1');
    expect(status.weeklyMinPlanName).toBe('Starter');
    const args = (prisma.plan.findFirst.mock.calls[0] as any[])[0];
    expect(args.where).toEqual({ creditsPerMonth: { gte: 4000 }, slug: { not: 'free' }, basePlanSlug: null });
    expect(args.where).not.toHaveProperty('isActive');
  });

  it('WEEKLY_CLAIM_MIN_PLAN_NAME fixa o nome sem ler o banco (403 e status)', async () => {
    const env = { WEEKLY_CLAIM_MIN_PLAN_CREDITS: '4000', WEEKLY_CLAIM_MIN_PLAN_NAME: 'Starter' };
    const { service, prisma } = makeService(ultraBasic, env);
    expect((await service.getWeeklyClaimStatus('u1')).weeklyMinPlanName).toBe('Starter');
    const error = await service.claimWeekly('u1').catch((e: unknown) => e);
    expect((error as ForbiddenException).getResponse()).toMatchObject({
      code: 'WEEKLY_CLAIM_PLAN_BELOW_MINIMUM',
      message: 'Bônus de quarta nos planos Starter ou acima.',
    });
    expect(prisma.plan.findFirst).not.toHaveBeenCalled();
  });

  const pro = {
    paymentProvider: 'perfectpay',
    currentPeriodStart: new Date('2026-12-01'),
    currentPeriodEnd: new Date('2026-12-31'),
    plan: { slug: 'pro', creditsPerMonth: 30000, basePlanSlug: null },
  };

  it('bônus antigo (WEEKLY_CLAIM_CREDITS=0) sem PP_BUNDLE_LIVE_TYPES: THEAIMODELAB_FAST fixo, igual hoje', async () => {
    const { service, tx } = makeService(pro, { WEEKLY_CLAIM_CREDITS: '0' });
    await service.claimWeekly('u1');
    const call = (tx.userFreeGeneration.upsert.mock.calls[0] as any[])[0];
    expect(call.where.userId_type.type).toBe('THEAIMODELAB_FAST');
    expect(call.update).toEqual({ remaining: 4 });
  });

  it('bônus antigo com PP_BUNDLE_LIVE_TYPES=on: vira SEEDREAM_LITE e nunca DESCE o saldo do Pack', async () => {
    const env = { WEEKLY_CLAIM_CREDITS: '0', PP_BUNDLE_LIVE_TYPES: 'on' };
    const packBuyer = makeService(pro, env, 6);
    await packBuyer.service.claimWeekly('u1');
    const call = (packBuyer.tx.userFreeGeneration.upsert.mock.calls[0] as any[])[0];
    expect(call.where.userId_type.type).toBe('SEEDREAM_LITE');
    expect(call.update).toEqual({ remaining: 6 });
    const empty = makeService(pro, env, 1);
    await empty.service.claimWeekly('u1');
    expect(((empty.tx.userFreeGeneration.upsert.mock.calls[0] as any[])[0]).update).toEqual({ remaining: 4 });
  });

  const courtesy = (end: string) => ({
    paymentProvider: 'admin',
    currentPeriodStart: new Date('2026-10-01'),
    currentPeriodEnd: new Date(end),
    plan: { slug: 'creator', creditsPerMonth: 12000, basePlanSlug: null },
  });

  it('C24 (a): cortesia vencida resgata sem a env (igual hoje) e não resgata com COURTESY_REQUIRE_PERIOD_END=on', async () => {
    const today = makeService(courtesy('2026-11-24'), {});
    expect((await today.service.getWeeklyClaimStatus('u1')).isPaying).toBe(true);
    const on = makeService(courtesy('2026-11-24'), { COURTESY_REQUIRE_PERIOD_END: 'on' });
    expect((await on.service.getWeeklyClaimStatus('u1')).isPaying).toBe(false);
    await expect(on.service.claimWeekly('u1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(on.prisma.$transaction).not.toHaveBeenCalled();
    // cortesia dentro da data e assinatura de gateway vencida (renovação a processar) não mudam
    const valid = makeService(courtesy('2026-12-20'), { COURTESY_REQUIRE_PERIOD_END: 'on' });
    expect((await valid.service.getWeeklyClaimStatus('u1')).isPaying).toBe(true);
    const gateway = makeService({ ...pro, currentPeriodEnd: new Date('2026-11-24') }, { COURTESY_REQUIRE_PERIOD_END: 'on' });
    expect((await gateway.service.getWeeklyClaimStatus('u1')).isPaying).toBe(true);
  });

  it('C24 (a): regra pura', () => {
    const now = new Date('2026-12-02T00:00:00Z');
    expect(subscriptionCountsAsPaid(null, now, { COURTESY_REQUIRE_PERIOD_END: 'on' })).toBe(false);
    expect(subscriptionCountsAsPaid({ plan: { slug: 'free' } }, now, {})).toBe(false);
    expect(subscriptionCountsAsPaid({ paymentProvider: 'ADMIN', currentPeriodEnd: null, plan: { slug: 'pro' } }, now, { COURTESY_REQUIRE_PERIOD_END: 'on' })).toBe(false);
    expect(subscriptionCountsAsPaid({ paymentProvider: null, currentPeriodEnd: null, plan: { slug: 'pro' } }, now, { COURTESY_REQUIRE_PERIOD_END: 'on' })).toBe(true);
  });
});

describe('C24 (a) · feedback da cortesia vencida', () => {
  function makeFeedback(sub: unknown, env: Record<string, string | undefined>) {
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ id: 'u1' })) },
      subscription: { findFirst: jest.fn(async () => sub) },
      feedback: { findUnique: jest.fn(async () => null) },
      $transaction: jest.fn(async () => ({})),
    };
    return { service: new FeedbackService(prisma as any, { get: (key: string) => env[key] } as any), prisma };
  }
  const DTO = { nps: 9, rating: 5, goal: 'vender', features: [], highlight: 'a', improve: 'b', wishlist: 'c' } as any;
  const expired = { paymentProvider: 'admin', currentPeriodEnd: new Date('2026-11-24'), plan: { slug: 'creator' } };

  it('sem a env: cortesia vencida envia (igual hoje); com a env: 403 sem transação', async () => {
    const today = makeFeedback(expired, {});
    await today.service.submit('u1', DTO).catch(() => undefined);
    expect(today.prisma.feedback.findUnique).toHaveBeenCalled();
    const on = makeFeedback(expired, { COURTESY_REQUIRE_PERIOD_END: 'on' });
    await expect(on.service.submit('u1', DTO)).rejects.toBeInstanceOf(ForbiddenException);
    expect(on.prisma.feedback.findUnique).not.toHaveBeenCalled();
    expect(on.prisma.$transaction).not.toHaveBeenCalled();
  });
});

describe('C3 · a marca do cockpit conta como compra do Pack (cartão e crédito diário)', () => {
  const PACK = parsePackCodes('');
  function client(grants: any[], logs: Record<string, string | null> = {}) {
    return {
      pendingFreeGenerationGrant: {
        findMany: jest.fn(async ({ where }: any) =>
          grants.filter((g) => where.source.in.includes(g.source) && g.consumedByUserId === where.consumedByUserId),
        ),
      },
      webhookLog: {
        findFirst: jest.fn(async ({ where }: any) => {
          const id = where.externalId.startsWith.replace(/-$/, '');
          const code = logs[id];
          return code ? { payload: { product: { code } } } : null;
        }),
      },
    } as any;
  }
  const at = new Date('2026-11-20T10:00:00Z');
  const opts = { since: new Date('2026-11-01'), packCodes: PACK };

  it('marca do cockpit sem postback (webhook nunca chegou): conta, com o código gravado na marca', async () => {
    const grants = [{ externalEventId: 'perfectpay-sale-S1', createdAt: at, source: COCKPIT_ISCA_GRANT_SOURCE, bundle: { _productCode: 'PPPBFJAR', NB2: 2 }, consumedByUserId: 'u1' }];
    await expect(findPackPurchase(client(grants), 'u1', opts)).resolves.toEqual({ productCode: 'PPPBFJAR', purchasedAt: at });
  });

  it('marca do cockpit com e-mail já enviado e webhook que chegou depois: conta pelo postback', async () => {
    const grants = [{ externalEventId: 'perfectpay-sale-S2', createdAt: at, source: COCKPIT_ISCA_EMAILED_SOURCE, bundle: {}, consumedByUserId: 'u1' }];
    await expect(findPackPurchase(client(grants, { 'perfectpay-sale-S2': 'PPPBFM1J' }), 'u1', opts)).resolves.toEqual({ productCode: 'PPPBFM1J', purchasedAt: at });
  });

  it('marca do cockpit sem código nenhum: conta como Pack (o reforço só roda nas vendas do Pack)', async () => {
    const grants = [{ externalEventId: 'perfectpay-sale-S3', createdAt: at, source: COCKPIT_ISCA_GRANT_SOURCE, bundle: {}, consumedByUserId: 'u1' }];
    expect(await findPackPurchase(client(grants), 'u1', opts)).toEqual({ productCode: 'PACK', purchasedAt: at });
  });

  it('marca do cockpit de produto que não é Pack não conta; estornada fica fora da consulta', async () => {
    const other = [{ externalEventId: 'perfectpay-sale-S4', createdAt: at, source: COCKPIT_ISCA_GRANT_SOURCE, bundle: { _productCode: 'PPU38CQDTOD' }, consumedByUserId: 'u1' }];
    expect(await findPackPurchase(client(other), 'u1', opts)).toBeNull();
    const refunded = [{ externalEventId: 'perfectpay-sale-S5', createdAt: at, source: `${COCKPIT_ISCA_GRANT_SOURCE}:refunded`, bundle: {}, consumedByUserId: 'u1' }];
    const c = client(refunded);
    expect(await findPackPurchase(c, 'u1', opts)).toBeNull();
    const where = (c.pendingFreeGenerationGrant.findMany.mock.calls[0] as any[])[0].where;
    expect(where.source).toEqual({ in: ['perfectpay', 'perfectpay:cockpit', 'perfectpay:cockpit:emailed'] });
  });

  it('webhook da PP de sempre (source perfectpay) continua igual', async () => {
    const grants = [{ externalEventId: 'perfectpay-sale-S6', createdAt: at, source: 'perfectpay', bundle: { NB2: 2 }, consumedByUserId: 'u1' }];
    expect(await findPackPurchase(client(grants, { 'perfectpay-sale-S6': 'PPPBFJAQ' }), 'u1', opts)).toEqual({ productCode: 'PPPBFJAQ', purchasedAt: at });
    expect(await findPackPurchase(client(grants), 'u1', opts)).toBeNull();
  });
});

describe('C3 · a marca guarda o código do produto e o PATCH aceita sale_code e saleCode', () => {
  function memory() {
    const grants: any[] = [];
    const prisma: any = {
      pendingFreeGenerationGrant: {
        findMany: jest.fn(async ({ where }: any) =>
          grants.filter((g) => (where.OR ? where.OR.some((w: any) => typeof w.externalEventId === 'string' && w.externalEventId === g.externalEventId) : g.externalEventId === where.externalEventId)),
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `g${grants.length + 1}`, ...data };
          grants.push(row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => Object.assign(grants.find((g) => g.id === where.id), data)),
      },
    };
    return { prisma, grants };
  }

  it('a marca nasce com perfectpay:cockpit e o código; recordManualSaleGrant soma o tipo sem perder o código', async () => {
    const { prisma, grants } = memory();
    expect(await claimPerfectpaySaleForManualGrant(prisma, { userId: 'u1', email: 'B@m.com', saleCode: 'S9', productCode: 'pppbfjaq' })).toBe('apply');
    expect(grants[0]).toMatchObject({ source: 'perfectpay:cockpit', bundle: { _productCode: 'PPPBFJAQ' }, consumedByUserId: 'u1' });
    await recordManualSaleGrant(prisma, { userId: 'u1', saleCode: 'S9', type: 'NB2' as any, added: 2 });
    await recordManualSaleGrant(prisma, { userId: 'u1', saleCode: 'S9', type: 'NB2' as any, added: 1 });
    expect(grants[0].bundle).toEqual({ _productCode: 'PPPBFJAQ', NB2: 3 });
  });

  it('controller: saleCode (camelCase) e productCode chegam ao serviço; sale_code tem preferência', async () => {
    const adminService = { adjustFreeGenerations: jest.fn(async () => 'apply') };
    const controller = new AdminController(adminService as unknown as AdminService, {} as any);
    await (controller as any).adjustFreeGenerations('u1', { type: 'NB2', amount: 2, saleCode: 'S1', productCode: 'PPPBFJAQ' });
    expect(adminService.adjustFreeGenerations).toHaveBeenLastCalledWith('u1', 'NB2', 2, 'S1', 'PPPBFJAQ');
    await (controller as any).adjustFreeGenerations('u1', { type: 'NB2', amount: 2, sale_code: 'S2', saleCode: 'S1', product_code: 'PPPBFJAR' });
    expect(adminService.adjustFreeGenerations).toHaveBeenLastCalledWith('u1', 'NB2', 2, 'S2', 'PPPBFJAR');
  });
});

describe('C4 · duração máxima da grátis para a tela (Motion Control antes do upload)', () => {
  it('Motion Control e Kling: 5 s (FREE_GEN_MAX_SECONDS afina); Grok 6; Veo 8; imagem sem teto; off = null', () => {
    expect(freeGenCapMaxSeconds('MOTION_CONTROL' as any, {})).toBe(5);
    expect(freeGenCapMaxSeconds('KLING_V3_TURBO' as any, { FREE_GEN_MAX_SECONDS: '4' })).toBe(4);
    expect(freeGenCapMaxSeconds('GROK_IMAGINE' as any, {})).toBe(6);
    expect(freeGenCapMaxSeconds('VEO_MAX' as any, {})).toBe(8);
    expect(freeGenCapMaxSeconds('NB2' as any, {})).toBeNull();
    expect(freeGenCapMaxSeconds('MOTION_CONTROL' as any, { FREE_GEN_CAP: 'off' })).toBeNull();
  });
});
