import { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import * as request from 'supertest';
import { AnalyticsController } from '../../analytics/analytics.controller';
import { AnalyticsService } from '../../analytics/analytics.service';
import { RESERVED_EVENTS } from '../../analytics/reserved-events';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { CustomThrottlerGuard } from '../../common/guards/throttle.guard';
import { CodedValidationPipe } from '../../common/i18n/coded-validation';
import { PrismaService } from '../../prisma/prisma.service';
import { affiliateClickKeyMatches } from '../affiliate-click-key.guard';
import { AffiliateClicksController } from '../affiliate-clicks.controller';
import { AffiliateClicksService, MAX_CLICKS_PER_CODE_PER_MINUTE } from '../affiliate-clicks.service';

/**
 * POST /api/v1/affiliates/clicks no pipeline real: guarda JWT global (a rota é pública, sem ela seria 401), limite
 * global de 2 por minuto (mais apertado que o da API) e a validação da API. Todos os pedidos saem do mesmo IP, como os
 * do servidor dos funis.
 */
describe('POST /api/v1/affiliates/clicks (HTTP)', () => {
  const KEY = 'chave-de-teste-dos-funis';
  const ORIGINAL_KEY = process.env.AFFILIATE_CLICK_KEY;
  let app: INestApplication;
  const prisma = {
    affiliate: {
      findUnique: jest.fn(async ({ where }: { where: { code: string } }) =>
        ['ALFA', 'MARIA_30', 'BIA-VIP', 'JO'].includes(where.code) ? { isActive: true } : where.code === 'PAUSADA' ? { isActive: false } : null,
      ),
    },
    analyticsEvent: { create: jest.fn(async (_args: { data: Record<string, unknown> }) => ({ id: 'ev' })) },
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    process.env.AFFILIATE_CLICK_KEY = KEY;
    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule, ThrottlerModule.forRoot({ throttlers: [{ name: 'default', ttl: 60_000, limit: 2 }] })],
      controllers: [AffiliateClicksController, AnalyticsController],
      providers: [
        AffiliateClicksService,
        AnalyticsService,
        { provide: PrismaService, useValue: prisma },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: CustomThrottlerGuard },
      ],
    })
      .overrideGuard(OptionalJwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new CodedValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
  });
  afterEach(() => app.close());
  afterAll(() => {
    if (ORIGINAL_KEY === undefined) delete process.env.AFFILIATE_CLICK_KEY;
    else process.env.AFFILIATE_CLICK_KEY = ORIGINAL_KEY;
  });

  const post = (body: object, key?: string) => {
    const req = request(app.getHttpServer()).post('/api/v1/affiliates/clicks');
    return (key === undefined ? req : req.set('x-affiliate-click-key', key)).send(body);
  };

  it('grava o clique em analytics_events, sem usuário, IP nem user agent', async () => {
    await post({ code: 'ALFA', net: 'x', lang: 'pt', country: 'br' }, KEY).expect(204);
    expect(prisma.analyticsEvent.create.mock.calls).toEqual([
      [
        {
          data: {
            userId: null,
            eventName: 'affiliate_click',
            action: 'x',
            payload: { code: 'ALFA', lang: 'pt', country: 'BR' },
          },
        },
      ],
    ]);
  });

  it('sem rede = "link"; idioma ou país ilegível fica em branco, mas o clique conta', async () => {
    await post({ code: 'ALFA', net: null, lang: '<b>', country: 'Brasil' }, KEY).expect(204);
    expect(prisma.analyticsEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'link',
      payload: { code: 'ALFA', lang: null, country: null },
    });
  });

  it('não cai no limite por IP: 40 cliques seguidos do mesmo servidor entram todos', async () => {
    for (let i = 0; i < 40; i++) await post({ code: 'ALFA' }, KEY).expect(204);
    expect(prisma.analyticsEvent.create).toHaveBeenCalledTimes(40);
  });

  it.each(['MARIA_30', 'BIA-VIP', 'JO'])('código %s (o cadastro do admin aceita) também grava', async (code) => {
    await post({ code }, KEY).expect(204);
    expect(prisma.analyticsEvent.create).toHaveBeenCalledTimes(1);
  });

  it('teto por código: passou, 429 sem tocar no banco; outro código e o minuto seguinte seguem contando', async () => {
    const service = app.get(AffiliateClicksService);
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 11, 12, 0, 0));
    try {
      for (let i = 0; i < MAX_CLICKS_PER_CODE_PER_MINUTE; i++) await service.record({ code: 'ALFA' });
      jest.clearAllMocks();
      await expect(service.record({ code: 'ALFA' })).rejects.toMatchObject({ status: 429 });
      expect(prisma.affiliate.findUnique).not.toHaveBeenCalled();
      expect(prisma.analyticsEvent.create).not.toHaveBeenCalled();

      await service.record({ code: 'JO' });
      now.mockReturnValue(Date.UTC(2026, 11, 11, 12, 1, 0));
      await service.record({ code: 'ALFA' });
      expect(prisma.analyticsEvent.create).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('o limite do teste está valendo (a rota de eventos, com teto próprio, é a prova de que a guarda roda)', async () => {
    const headers = (await request(app.getHttpServer()).post('/api/v1/analytics/events').send({ eventName: 'x' })).headers;
    expect(headers['x-ratelimit-limit']).toBe('120');
    expect((await post({ code: 'ALFA' }, KEY)).headers['x-ratelimit-limit']).toBeUndefined();
  });

  it.each(['PAUSADA', 'NAOEXISTE'])('código %s (sem afiliado ativo) = 204 sem gravar', async (code) => {
    await post({ code }, KEY).expect(204);
    expect(prisma.analyticsEvent.create).not.toHaveBeenCalled();
  });

  it.each([
    ['ausente', undefined],
    ['vazia', ''],
    ['errada', 'outra-chave'],
    ['certa com sobra', `${KEY}x`],
  ])('chave %s = 404', async (_label, key) => {
    await post({ code: 'ALFA' }, key).expect(404);
    // corpo inválido também é 404: o erro de validação entregaria que a rota existe
    await post({ lixo: 1 }, key).expect(404);
    expect(prisma.affiliate.findUnique).not.toHaveBeenCalled();
    expect(prisma.analyticsEvent.create).not.toHaveBeenCalled();
  });

  it.each([undefined, '', '   '])('env %p = 404 sempre, mesmo com a chave vazia ou igual', async (value) => {
    if (value === undefined) delete process.env.AFFILIATE_CLICK_KEY;
    else process.env.AFFILIATE_CLICK_KEY = value;
    await post({ code: 'ALFA' }).expect(404);
    await post({ code: 'ALFA' }, '').expect(404);
    await post({ code: 'ALFA' }, KEY).expect(404);
    expect(affiliateClickKeyMatches(value, value)).toBe(false);
    expect(prisma.analyticsEvent.create).not.toHaveBeenCalled();
  });

  it.each([
    [{}],
    [{ code: 'alfa' }],
    [{ code: 'A' }],
    [{ code: 'A'.repeat(25) }],
    [{ code: { contains: 'A' } }],
    [{ code: 'ALFA', net: 'X' }],
    [{ code: 'ALFA', net: 'a'.repeat(21) }],
    [{ code: 'ALFA', ip: '1.2.3.4' }],
  ])('corpo inválido %j = 400', async (body) => {
    await post(body, KEY).expect(400);
    expect(prisma.analyticsEvent.create).not.toHaveBeenCalled();
  });

  it('a rota pública de eventos recusa os nomes reservados e segue aceitando os outros', async () => {
    expect([...RESERVED_EVENTS].sort()).toEqual(['admin_audit', 'affiliate_click']);
    for (const eventName of RESERVED_EVENTS) {
      await request(app.getHttpServer()).post('/api/v1/analytics/events').send({ eventName, action: 'x' }).expect(400);
    }
    expect(prisma.analyticsEvent.create).not.toHaveBeenCalled();

    await request(app.getHttpServer()).post('/api/v1/analytics/events').send({ eventName: 'paywall' }).expect(204);
    expect(prisma.analyticsEvent.create).toHaveBeenCalledTimes(1);
  });
});
