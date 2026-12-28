import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AccountAccess, ActiveUserCache, JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CodedValidationPipe } from '../../common/i18n/coded-validation';
import { ModelsController } from '../../models/models.controller';
import { ModelsService } from '../../models/models.service';
import { PromptPostsPublicController } from '../../prompt-posts/prompt-posts.controller';
import { PromptPostsService } from '../../prompt-posts/prompt-posts.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PromptsController } from '../prompts.controller';
import { PromptsService } from '../prompts.service';

/**
 * Catálogo no contexto white (`?catalog=white`): o servidor não devolve item 18+. Sem o sinal (TAML, FunvmakeX e
 * cliente antigo) a resposta é a mesma de antes; `CATALOG_WHITE_FILTER=off` desliga o filtro.
 */
describe('catálogo público · contexto white (HTTP)', () => {
  let app: INestApplication;
  const JWT_SECRET = 'segredo-jwt-de-teste';
  const FUNVMAKE = 'https://www.funvmake.com';
  const ADULT_SLUGS = [
    '18-cenas-prontas',
    '18-moldes',
    'video-lingerie-e-boudoir',
    'video-chuveiro-e-banho',
    'video-latex-couro-e-vinil',
    'video-praia-piscina-e-molhada',
    'video-lifestyle-e-intimista',
  ];
  const WHITE_SLUGS = ['prompts', 'tiktok-shop-ugc', 'video-fitness-e-academia'];

  const template = (slug: string) => ({
    id: `id-${slug}`,
    title: `Titulo ${slug}`,
    type: 'text_to_image',
    prompt: `Texto do prompt da secao ${slug}, comprido o bastante para a previa cortar no meio da frase.`,
    imageUrl: null,
    thumbnailUrl: null,
    aiModel: null,
    sectionSlug: slug,
  });
  const section = (slug: string) => ({
    id: `s-${slug}`,
    slug,
    title: slug,
    description: null,
    icon: null,
    categories: [{ id: `c-${slug}`, title: 'Cenas', prompts: [template(slug)] }],
  });
  const allSections = [...WHITE_SLUGS, ...ADULT_SLUGS].map(section);

  /** Só o que o serviço usa do `where` da busca: o filtro por seção (o resto do Prisma não está em teste). */
  type SlugFilter = { notIn?: string[]; startsWith?: string };
  type SectionWhere = { slug?: SlugFilter; NOT?: { slug?: SlugFilter } };
  const sectionMatches = (slug: string, where?: SectionWhere) =>
    !where?.slug?.notIn?.includes(slug) && !(where?.NOT?.slug?.startsWith && slug.startsWith(where.NOT.slug.startsWith));

  const prisma = {
    user: { findUnique: jest.fn(async () => ({ isActive: true })) },
    promptSection: {
      findMany: jest.fn(async () => allSections),
      findUnique: jest.fn(async ({ where }: { where: { slug: string } }) => allSections.find((s) => s.slug === where.slug) ?? null),
    },
    promptTemplate: {
      findMany: jest.fn(async ({ where }: { where: { category?: { section?: SectionWhere } } }) =>
        allSections
          .filter((s) => sectionMatches(s.slug, where.category?.section))
          .flatMap((s) => s.categories.flatMap((c) => c.prompts)),
      ),
    },
  };

  const model = (slug: string, label: string) => ({
    slug,
    label,
    description: null,
    provider: 'WAVESPEED',
    isActive: true,
    statusMessage: null,
    sortOrder: 0,
  });
  const imageModels = [model('seedream-5-lite', 'Seedream'), model('sem-censura', 'Unlocked'), model('deepdeep', 'Unlocked 2')];
  const videoModels = [
    model('veo3_fast', 'Veo'),
    model('motion-control', 'Motion Control'),
    model('wan-animate', 'Trocar pessoa'),
    model('wan3-reference', 'Cena com a modelo'),
    model('wavespeed-ltx-spicy', 'LTX'),
    model('wavespeed-seedance-spicy', 'Seedance'),
    model('wavespeed-minimax-h3', 'MiniMax'),
    model('comfydeploy-wan', 'Wan'),
    model('modelo-novo', 'Novo 18+'),
  ];
  const modelsService = {
    listImageModels: jest.fn(async () => imageModels),
    listVideoModels: jest.fn(async () => videoModels),
    listAudioModels: jest.fn(async () => [model('audio-generation', 'Voz')]),
  };

  const post = (slug: string, aiModel: string | null) => ({
    id: slug,
    slug,
    slides: [{ id: `${slug}-1`, order: 0, prompt: 'texto', imageUrl: 'https://cdn.exemplo.com/1.jpg', aiModel }],
  });
  const posts: Record<string, ReturnType<typeof post>> = {
    'post-white': post('post-white', 'gpt-image-2'),
    'post-adulto': post('post-adulto', 'SEM_CENSURA'),
  };
  const postsService = { findBySlug: jest.fn(async (slug: string) => posts[slug]), trackEvent: jest.fn() };

  const config = { get: () => JWT_SECRET, getOrThrow: () => JWT_SECRET };
  const get = (path: string, headers: Record<string, string> = {}) =>
    request(app.getHttpServer()).get(path).set(headers);
  const slugs = (body: { sections: Array<{ slug: string }> }) => body.sections.map((s) => s.slug);
  const ids = (body: Array<{ id: string }>) => body.map((p) => p.id);
  const modelSlugs = (body: Array<{ slug: string }>) => body.map((m) => m.slug);

  const ENV_KEYS = ['CATALOG_WHITE_FILTER', 'PROMPTS_TEXT_GATE', 'PROMPTS_ANON_FULL_PER_SECTION', 'MODELS_HIDE_PROVIDER'];
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    const moduleRef = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [PromptsController, ModelsController, PromptPostsPublicController],
      providers: [
        JwtStrategy,
        PromptsService,
        { provide: ActiveUserCache, useValue: new ActiveUserCache<AccountAccess>() },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: config },
        { provide: ModelsService, useValue: modelsService },
        { provide: PromptPostsService, useValue: postsService },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    // a mesma validação do main.ts: parâmetro novo na URL não pode virar 400
    app.useGlobalPipes(new CodedValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
    await app.init();
  });

  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  afterAll(async () => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    await app.close();
  });

  describe('sem o sinal white nada muda (TAML, FunvmakeX, cliente antigo)', () => {
    it.each([
      ['sem cabeçalho', {}],
      ['origem Funvmake', { origin: FUNVMAKE }],
      ['origem TAML', { origin: 'https://www.theaimodelab.com' }],
    ])('%s: todas as seções e todos os modelos', async (_nome, headers) => {
      const catalog = await get('/api/v1/prompts', headers as Record<string, string>).expect(200);
      expect(slugs(catalog.body)).toEqual([...WHITE_SLUGS, ...ADULT_SLUGS]);
      const images = await get('/api/v1/models/images', headers as Record<string, string>).expect(200);
      expect(modelSlugs(images.body)).toEqual(imageModels.map((m) => m.slug));
      const videos = await get('/api/v1/models/videos', headers as Record<string, string>).expect(200);
      expect(modelSlugs(videos.body)).toEqual(videoModels.map((m) => m.slug));
    });

    it('seção 18+, busca e post 18+ seguem respondendo', async () => {
      await get('/api/v1/prompts/18-cenas-prontas').expect(200);
      const search = await get('/api/v1/prompts/search?q=').expect(200);
      expect(search.body).toHaveLength(allSections.length);
      await get('/api/v1/prompt-posts/post-adulto').expect(200);
    });

    it.each(['?catalog=', '?catalog=all'])('%s não filtra', async (query) => {
      const catalog = await get(`/api/v1/prompts${query}`).expect(200);
      expect(slugs(catalog.body)).toHaveLength(allSections.length);
    });
  });

  describe('com ?catalog=white o servidor não devolve item 18+', () => {
    it('lista: só as seções white', async () => {
      const res = await get('/api/v1/prompts?catalog=white', { origin: FUNVMAKE }).expect(200);
      expect(slugs(res.body)).toEqual(WHITE_SLUGS);
      for (const slug of ADULT_SLUGS) expect(JSON.stringify(res.body)).not.toContain(slug);
    });

    it.each(ADULT_SLUGS)('seção %s: 404, igual a seção que não existe', async (slug) => {
      const res = await get(`/api/v1/prompts/${slug}?catalog=white`).expect(404);
      expect(res.body.message).toBe(`Secao com slug "${slug}" nao encontrada`);
    });

    it('seção white segue abrindo', async () => {
      await get('/api/v1/prompts/tiktok-shop-ugc?catalog=white').expect(200);
    });

    it('busca vazia não devolve o catálogo 18+', async () => {
      const res = await get('/api/v1/prompts/search?q=&catalog=white').expect(200);
      expect(ids(res.body)).toEqual(WHITE_SLUGS.map((slug) => `id-${slug}`));
    });

    it('modelos de imagem e de vídeo sem os 18+', async () => {
      const images = await get('/api/v1/models/images?catalog=white').expect(200);
      expect(modelSlugs(images.body)).toEqual(['seedream-5-lite']);
      const videos = await get('/api/v1/models/videos?catalog=white').expect(200);
      expect(modelSlugs(videos.body)).toEqual(['veo3_fast', 'motion-control']);
    });

    it('post com slide de modelo 18+: 404; post white abre', async () => {
      await get('/api/v1/prompt-posts/post-adulto?catalog=white').expect(404);
      await get('/api/v1/prompt-posts/post-white?catalog=white').expect(200);
    });

    it('conta logada também recebe o catálogo filtrado', async () => {
      const iat = Math.floor(Date.now() / 1000);
      const token = new JwtService({}).sign(
        { sub: 'user-ativo', email: 'a@exemplo.com', role: 'USER', iat, exp: iat + 900 },
        { secret: JWT_SECRET },
      );
      process.env.PROMPTS_TEXT_GATE = 'on';
      const res = await get('/api/v1/prompts?catalog=white', { authorization: `Bearer ${token}` }).expect(200);
      expect(slugs(res.body)).toEqual(WHITE_SLUGS);
    });

    it('com o gate de texto ligado, filtra e mascara', async () => {
      process.env.PROMPTS_TEXT_GATE = 'on';
      process.env.PROMPTS_ANON_FULL_PER_SECTION = '0';
      const res = await get('/api/v1/prompts?catalog=white').expect(200);
      expect(slugs(res.body)).toEqual(WHITE_SLUGS);
      expect(res.body.sections[0].categories[0].prompts[0].locked).toBe(true);
      const search = await get('/api/v1/prompts/search?q=&catalog=white').expect(200);
      expect(search.body).toHaveLength(WHITE_SLUGS.length);
    });

    it.each(['White', 'WHITE', 'white%20', 'grafia-errada'])('?catalog=%s também filtra: grafia errada não abre o 18+', async (value) => {
      const res = await get(`/api/v1/prompts?catalog=${value}`).expect(200);
      expect(slugs(res.body)).toEqual(WHITE_SLUGS);
      await get(`/api/v1/prompts/18-moldes?catalog=${value}`).expect(404);
    });

    it('parâmetro repetido continua filtrando', async () => {
      const res = await get('/api/v1/prompts?catalog=white&catalog=white').expect(200);
      expect(slugs(res.body)).toEqual(WHITE_SLUGS);
    });
  });

  it('CATALOG_WHITE_FILTER=off desliga o filtro', async () => {
    process.env.CATALOG_WHITE_FILTER = 'off';
    const catalog = await get('/api/v1/prompts?catalog=white').expect(200);
    expect(slugs(catalog.body)).toHaveLength(allSections.length);
    await get('/api/v1/prompts/18-moldes?catalog=white').expect(200);
    await get('/api/v1/prompt-posts/post-adulto?catalog=white').expect(200);
    const images = await get('/api/v1/models/images?catalog=white').expect(200);
    expect(images.body).toHaveLength(imageModels.length);
  });
});
