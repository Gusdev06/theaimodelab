import { INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AccountAccess, ActiveUserCache, JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { httpCompression } from '../../http-compression';
import { ModelsController } from '../../models/models.controller';
import { ModelsService } from '../../models/models.service';
import { PromptPostsPublicController } from '../../prompt-posts/prompt-posts.controller';
import { PromptPostsService } from '../../prompt-posts/prompt-posts.service';
import { PrismaService } from '../../prisma/prisma.service';
import { SceneSeriesController } from '../../scene-series/scene-series.controller';
import { SceneSeriesService } from '../../scene-series/scene-series.service';
import { PromptsController } from '../prompts.controller';
import { PromptsService } from '../prompts.service';

/**
 * Rotas públicas do catálogo no pipeline real do Nest (JwtAuthGuard global + @Public, estratégia JWT da API e a
 * compressão do main.ts): sem token, com token inválido, vencido ou de conta desativada = anônimo (nunca 401); token
 * válido = texto inteiro. Desligado, nada muda.
 */
describe('catálogo público · privacidade (HTTP)', () => {
  let app: INestApplication;
  const JWT_SECRET = 'segredo-jwt-de-teste';
  const LONG = 'Candid smartphone photo of an adult woman on a rooftop at noon, linen shirt, visible pores, hard sun, tilted framing, '.repeat(3);
  const prompt = (id: string) => ({ id, title: `T ${id}`, type: 'text_to_image', prompt: `${LONG}${id}`, imageUrl: `https://cdn.exemplo.com/${id}.jpg` });
  const cachedSections = [
    {
      id: 's1',
      slug: 'secao-um',
      title: 'Seção um',
      categories: [
        { id: 'c1', title: 'Cat 1', prompts: [prompt('a1'), prompt('a2')] },
        { id: 'c2', title: 'Cat 2', prompts: [prompt('a3'), prompt('a4')] },
      ],
    },
  ];
  const promptsService = {
    getAllSections: jest.fn(async () => cachedSections),
    getSectionBySlug: jest.fn(async () => cachedSections[0]),
    searchPrompts: jest.fn(async () => [prompt('a1')]),
  };
  const aiModels = [
    { slug: 'modelo-a', label: 'A', description: 'nota interna', provider: 'KIE', isActive: true, statusMessage: null, sortOrder: 0 },
  ];
  const modelsService = {
    listVideoModels: jest.fn(async () => aiModels),
    listImageModels: jest.fn(async () => aiModels),
    listAudioModels: jest.fn(async () => aiModels),
  };
  const postsService = {
    findBySlug: jest.fn(async () => ({
      id: 'p1',
      slug: 'post-1',
      slides: [1, 2, 3, 4].map((n) => ({ id: `sl${n}`, order: n, prompt: `${LONG}${n}`, imageUrl: `i${n}` })),
    })),
    trackEvent: jest.fn(),
  };
  const seriesService = {
    listPublic: jest.fn(async () => ({
      enabled: true,
      unlocked: false,
      series: [{ id: 'serie', episodes: [{ number: 1, locked: false, scene: { id: 'cena', prompt: LONG } }] }],
    })),
  };
  const prisma = {
    user: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
        where.id === 'user-ativo' || where.id === 'admin-1' ? { isActive: true } : where.id === 'user-bloqueado' ? { isActive: false } : null,
      ),
    },
  };
  const config = {
    get: (key: string) => (key === 'JWT_ACCESS_SECRET' ? JWT_SECRET : undefined),
    getOrThrow: (key: string) => {
      if (key !== 'JWT_ACCESS_SECRET') throw new Error(`${key} ausente`);
      return JWT_SECRET;
    },
  };
  const jwt = new JwtService({});
  const token = (sub: string, opts: { role?: string; secret?: string; expired?: boolean } = {}) => {
    const iat = Math.floor(Date.now() / 1000) - (opts.expired ? 3_600 : 0);
    return jwt.sign(
      { sub, email: `${sub}@exemplo.com`, role: opts.role ?? 'USER', iat, exp: iat + (opts.expired ? 60 : 900) },
      { secret: opts.secret ?? JWT_SECRET },
    );
  };
  const get = (path: string, authorization?: string) => {
    const req = request(app.getHttpServer()).get(path).set('accept-encoding', 'gzip');
    return authorization ? req.set('authorization', authorization) : req;
  };
  const lockedFlags = (body: { sections: Array<{ categories: Array<{ prompts: Array<{ locked?: boolean }> }> }> }) =>
    body.sections[0].categories.flatMap((c) => c.prompts.map((p) => p.locked));
  const ENV_KEYS = ['PROMPTS_TEXT_GATE', 'PROMPTS_ANON_FULL_PER_SECTION', 'MODELS_HIDE_PROVIDER'];
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [PromptsController, ModelsController, PromptPostsPublicController, SceneSeriesController],
      providers: [
        JwtStrategy,
        { provide: ActiveUserCache, useValue: new ActiveUserCache<AccountAccess>() },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: config },
        { provide: PromptsService, useValue: promptsService },
        { provide: ModelsService, useValue: modelsService },
        { provide: PromptPostsService, useValue: postsService },
        { provide: SceneSeriesService, useValue: seriesService },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use(httpCompression());
    await app.init();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  afterAll(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  it('desligado: resposta idêntica à do serviço, sem Cache-Control/Vary: Authorization, token nem é lido', async () => {
    delete process.env.PROMPTS_TEXT_GATE;
    prisma.user.findUnique.mockClear();
    const res = await get('/api/v1/prompts', `Bearer ${token('user-ativo')}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sections: cachedSections });
    expect(res.headers['cache-control']).toBeUndefined();
    expect(String(res.headers.vary ?? '')).not.toMatch(/authorization/i);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
  });

  it('ligado: sem token, token inválido, vencido ou de conta desativada = anônimo (200, nunca 401)', async () => {
    process.env.PROMPTS_TEXT_GATE = 'on';
    const variants = [
      undefined,
      'Bearer lixo',
      `Bearer ${token('user-ativo', { secret: 'outra-chave' })}`,
      `Bearer ${token('user-ativo', { expired: true })}`,
      `Bearer ${token('user-bloqueado')}`,
    ];
    for (const authorization of variants) {
      const res = await get('/api/v1/prompts', authorization);
      expect(res.status).toBe(200);
      expect(lockedFlags(res.body)).toEqual([false, false, false, true]);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers.vary).toMatch(/authorization/i);
      expect(res.headers.vary).toMatch(/accept-encoding/i);
      expect(res.headers['content-encoding']).toBe('gzip');
    }
  });

  it('ligado + token válido: texto inteiro, sem locked', async () => {
    process.env.PROMPTS_TEXT_GATE = 'on';
    const res = await get('/api/v1/prompts', `Bearer ${token('user-ativo')}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sections: cachedSections });
    expect(res.headers['cache-control']).toBe('private, no-store');
  });

  it('ligado: /:slug e /search para anônimo; o cache do serviço segue inteiro', async () => {
    process.env.PROMPTS_TEXT_GATE = 'on';
    const bySlug = await get('/api/v1/prompts/secao-um');
    expect(bySlug.status).toBe(200);
    expect(bySlug.body.categories.flatMap((c: { prompts: Array<{ locked: boolean }> }) => c.prompts.map((p) => p.locked))).toEqual([false, false, false, true]);
    const search = await get('/api/v1/prompts/search?q=rooftop');
    expect(search.body).toEqual([expect.objectContaining({ id: 'a1', locked: true })]);
    expect(search.body[0].prompt.length).toBeLessThanOrEqual(140);
    expect(cachedSections[0].categories[1].prompts[1].prompt).toBe(`${LONG}a4`);
    expect(cachedSections[0].categories[1].prompts[1]).not.toHaveProperty('locked');
  });

  it('ligado: post público e séries mascarados para anônimo, inteiros com token', async () => {
    process.env.PROMPTS_TEXT_GATE = 'on';
    const post = await get('/api/v1/prompt-posts/post-1');
    expect(post.body.slides.map((s: { locked: boolean }) => s.locked)).toEqual([false, false, false, true]);
    const postLogged = await get('/api/v1/prompt-posts/post-1', `Bearer ${token('user-ativo')}`);
    expect(postLogged.body.slides[3].prompt).toBe(`${LONG}4`);

    const series = await get('/api/v1/scene-series');
    expect(series.body.series[0].episodes[0].scene).toMatchObject({ locked: true });
    expect(series.body.series[0].episodes[0].scene.prompt).not.toBe(LONG);
    const seriesLogged = await get('/api/v1/scene-series', `Bearer ${token('user-ativo')}`);
    expect(seriesLogged.body.series[0].episodes[0].scene.prompt).toBe(LONG);
  });

  it('MODELS_HIDE_PROVIDER: desligado igual a hoje; ligado tira provider/description de quem não é ADMIN', async () => {
    delete process.env.MODELS_HIDE_PROVIDER;
    const off = await get('/api/v1/models/videos');
    expect(off.body[0]).toMatchObject({ provider: 'KIE', description: 'nota interna' });
    expect(off.headers['cache-control']).toBeUndefined();

    process.env.MODELS_HIDE_PROVIDER = 'on';
    for (const path of ['/api/v1/models/videos', '/api/v1/models/images', '/api/v1/models/audio']) {
      for (const authorization of [undefined, `Bearer ${token('user-ativo')}`, `Bearer ${token('admin-1', { role: 'ADMIN', secret: 'outra-chave' })}`]) {
        const res = await get(path, authorization);
        expect(res.status).toBe(200);
        expect(res.body[0]).not.toHaveProperty('provider');
        expect(res.body[0]).not.toHaveProperty('description');
        expect(res.body[0]).toMatchObject({ slug: 'modelo-a', label: 'A', isActive: true });
        expect(res.headers['cache-control']).toBe('private, no-store');
      }
    }
    const admin = await get('/api/v1/models/images', `Bearer ${token('admin-1', { role: 'ADMIN' })}`);
    expect(admin.body[0]).toMatchObject({ provider: 'KIE', description: 'nota interna' });
  });
});
