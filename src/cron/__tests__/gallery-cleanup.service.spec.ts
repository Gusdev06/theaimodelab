import { Logger } from '@nestjs/common';
import { GalleryCleanupService, KEEP_MAX_FOLDER_PAGES } from '../gallery-cleanup.service';
import { erasedEmailFor } from '../../users/account-erasure.service';

type Row = Record<string, any>;

const cid = (tag: string): string => `c${tag}${'0'.repeat(24 - tag.length)}`;
const NOW = new Date('2026-10-16T03:00:00.000Z');
const PAST = new Date('2026-10-01T00:00:00.000Z');
const FUTURE = new Date('2026-12-01T00:00:00.000Z');

interface Seed {
  users: Row[];
  generations: Row[];
  /** pastas: { id, userId, name, description, items: ids das gerações } */
  folders?: Row[];
  reports?: Row[];
  safetyEvents?: Row[];
  posts?: Row[];
}

/** Prisma em memória com só os filtros que o cron usa. */
function createPrisma(seed: Seed) {
  const users = new Map(seed.users.map((user) => [user.id, user]));
  const generations = seed.generations;
  const reports = seed.reports ?? [];
  const safetyEvents = seed.safetyEvents ?? [];
  const posts = seed.posts ?? [];
  const folders = seed.folders ?? [];

  const generationMatches = (generation: Row, where: Row): boolean => {
    if (where.id?.in && !where.id.in.includes(generation.id)) return false;
    if (where.id?.gt && !(generation.id > where.id.gt)) return false;
    if (where.id?.lte && !(generation.id <= where.id.lte)) return false;
    if (
      where.isDeleted !== undefined &&
      generation.isDeleted !== where.isDeleted
    )
      return false;
    if (where.expiresAt?.lte) {
      if (!generation.expiresAt || generation.expiresAt > where.expiresAt.lte)
        return false;
    }
    if (
      where.expiresAt &&
      'not' in where.expiresAt &&
      where.expiresAt.not === null &&
      !generation.expiresAt
    )
      return false;
    if (where.user?.isActive !== undefined) {
      if (users.get(generation.userId)?.isActive !== where.user.isActive)
        return false;
    }
    return true;
  };

  const folderMatches = (folder: Row, where: Row): boolean => {
    if (where.id?.gt && !(folder.id > where.id.gt)) return false;
    if (where.user?.isActive !== undefined) {
      if (users.get(folder.userId)?.isActive !== where.user.isActive)
        return false;
    }
    if (where.OR) {
      const ok = where.OR.some((rule: Row) => {
        if (rule.description?.startsWith)
          return (
            typeof folder.description === 'string' &&
            folder.description.startsWith(rule.description.startsWith)
          );
        if (rule.name?.equals || rule.name?.contains) {
          const insensitive = rule.name.mode === 'insensitive';
          const have = insensitive ? folder.name.toLowerCase() : folder.name;
          const want = String(rule.name.equals ?? rule.name.contains);
          const wanted = insensitive ? want.toLowerCase() : want;
          const nameOk = rule.name.equals !== undefined ? have === wanted : have.includes(wanted);
          const itemRule = rule.generationFolders?.some?.generation;
          if (!nameOk || !itemRule) return nameOk;
          return (folder.items as string[]).some((id) => {
            const row = generations.find((item) => item.id === id);
            return !!row && generationMatches(row, itemRule);
          });
        }
        return false;
      });
      if (!ok) return false;
    }
    return true;
  };

  const prisma = {
    folder: {
      findMany: jest.fn(async (args: Row) => {
        const itemWhere = args.select?.generationFolders?.where?.generation;
        return folders
          .filter((folder) => folderMatches(folder, args.where))
          .sort((left, right) => (left.id < right.id ? -1 : 1))
          .slice(0, args.take ?? undefined)
          .map((folder) => ({
            id: folder.id,
            userId: folder.userId,
            name: folder.name,
            description: folder.description ?? null,
            generationFolders: (folder.items as string[])
              .map((id) => generations.find((row) => row.id === id))
              .filter(
                (row): row is Row =>
                  !!row && (!itemWhere || generationMatches(row, itemWhere)),
              )
              .map((row) => ({
                generation: { id: row.id, userId: row.userId },
              })),
          }));
      }),
    },
    generation: {
      findMany: jest.fn(async (args: Row) => {
        const rows = generations
          .filter((generation) => generationMatches(generation, args.where))
          .sort((left, right) => (left.id < right.id ? -1 : 1))
          .slice(0, args.take ?? undefined);
        return rows.map((generation) => ({
          id: generation.id,
          userId: generation.userId,
          userAvatarId: generation.userAvatarId ?? null,
          voiceProfileId: generation.voiceProfileId ?? null,
          user: {
            id: generation.userId,
            email: users.get(generation.userId)?.email,
          },
        }));
      }),
      updateMany: jest.fn(async (args: Row) => {
        const rows = generations.filter((generation) =>
          generationMatches(generation, args.where),
        );
        rows.forEach((generation) => Object.assign(generation, args.data));
        return { count: rows.length };
      }),
    },
    contentReport: {
      findMany: jest.fn(async (args: Row) =>
        reports
          .filter(
            (report) =>
              report.status !== args.where.status.not &&
              (!args.where.id?.gt || report.id > args.where.id.gt),
          )
          .sort((left, right) => (left.id < right.id ? -1 : 1))
          .slice(0, args.take),
      ),
    },
    contentSafetyEvent: {
      findMany: jest.fn(async (args: Row) =>
        safetyEvents
          .filter(
            (event) =>
              event.kind === args.where.kind &&
              (args.where.releasedAt !== null || !event.releasedAt) &&
              args.where.generationId.in.includes(event.generationId),
          )
          .map((event) => ({ generationId: event.generationId })),
      ),
    },
    communityPost: {
      findMany: jest.fn(async (args: Row) =>
        posts.filter((post) =>
          args.where.generationId.in.includes(post.generationId),
        ),
      ),
    },
  };
  return prisma;
}

function setup(seed: Seed) {
  const prisma = createPrisma(seed);
  const uploads = {
    deleteByPrefix: jest.fn(async (_prefix: string): Promise<number> => 1),
  };
  const cronLogger = {
    wrap: jest.fn(
      async (_opts: unknown, fn: () => Promise<unknown>): Promise<unknown> =>
        fn(),
    ),
  };
  const service = new GalleryCleanupService(
    prisma as never,
    uploads as never,
    cronLogger as never,
  );
  return { service, prisma, uploads, seed };
}

const generation = (id: string, userId: string, extra: Row = {}): Row => ({
  id,
  userId,
  expiresAt: PAST,
  isDeleted: false,
  userAvatarId: null,
  voiceProfileId: null,
  ...extra,
});

const report = (id: string, target: string, extra: Row = {}): Row => ({
  id,
  category: 'MINOR',
  status: 'OPEN',
  target,
  description: 'Denúncia.',
  evidenceReleasedAt: null,
  ...extra,
});

/** Espera as exclusões de arquivo disparadas sem await pelo cron. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Id de 25 caracteres que ordena pelo prefixo e pelo número. */
const seqId = (prefix: string, index: number): string =>
  `${prefix}${String(index).padStart(25 - prefix.length, '0')}`;

describe('GalleryCleanupService: a limpeza da galeria nunca apaga evidência', () => {
  const ACTIVE = cid('ativa');
  const INACTIVE = cid('inativa');
  const HELD = cid('guardada');
  const ERASED = cid('apagada');
  const G_FREE = cid('glivre');
  const G_FUTURE = cid('gfutura');
  const G_INACTIVE = cid('ginativa');
  const G_HELD = cid('gguardada');
  const G_REPORTED = cid('gdenunciada');
  const G_POST = cid('gpost');
  const P_POST = cid('ppost');
  const G_MINOR = cid('gmenor');
  const G_MINOR_RELEASED = cid('gmenorliberado');
  const G_DISMISSED = cid('gdescartada');
  const G_RELEASED = cid('gliberada');
  const G_AVATAR = cid('gavatar');
  const A1 = cid('avatara');

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['setImmediate', 'nextTick'] });
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function baseSeed(): Seed {
    return {
      users: [
        { id: ACTIVE, email: 'ativa@exemplo.com', isActive: true },
        // conta excluída ou bloqueada sem guarda: as gerações vencem como sempre
        { id: INACTIVE, email: 'inativa@exemplo.com', isActive: false },
        // conta sob guarda legal: a guarda tirou o prazo de todas as gerações (expiresAt = null)
        { id: HELD, email: 'guardada@exemplo.com', isActive: false },
      ],
      generations: [
        generation(G_FREE, ACTIVE),
        generation(G_FUTURE, ACTIVE, { expiresAt: FUTURE }),
        generation(G_INACTIVE, INACTIVE),
        generation(G_HELD, HELD, { expiresAt: null }),
        generation(G_REPORTED, ACTIVE),
        generation(G_POST, ACTIVE),
        generation(G_MINOR, ACTIVE),
        generation(G_MINOR_RELEASED, ACTIVE),
        generation(G_DISMISSED, ACTIVE),
        generation(G_RELEASED, ACTIVE),
        generation(G_AVATAR, ACTIVE, { userAvatarId: A1 }),
      ],
      posts: [{ id: P_POST, generationId: G_POST }],
      reports: [
        report(
          'r-gen',
          `https://www.theaimodelab.com/g/${G_REPORTED.toUpperCase()}`,
        ),
        report('r-post', `https://www.theaimodelab.com/comunidade/${P_POST}`, {
          category: 'COPYRIGHT',
          status: 'IN_REVIEW',
        }),
        report('r-avatar', A1, { category: 'IMPERSONATION' }),
        report('r-dismissed', G_DISMISSED, { status: 'DISMISSED' }),
        report('r-released', G_RELEASED, {
          status: 'ACTIONED',
          evidenceReleasedAt: new Date('2026-10-10T00:00:00.000Z'),
        }),
      ],
      safetyEvents: [
        {
          id: 'mb-1',
          kind: 'MINOR_BLOCKED',
          route: 'provider:veo3-fast',
          generationId: G_MINOR,
        },
        // liberado pelo jurídico: a geração volta a vencer
        {
          id: 'mb-2',
          kind: 'MINOR_BLOCKED',
          route: 'provider:veo3-fast',
          generationId: G_MINOR_RELEASED,
          releasedAt: new Date('2026-10-12T00:00:00.000Z'),
        },
        // evento de outro tipo não conta
        {
          id: 'ca-1',
          kind: 'CONSENT_ATTESTED',
          route: '/x',
          generationId: G_FREE,
        },
      ],
    };
  }

  it('pula geração citada por denúncia em aberto (geração, post, avatar) e bloqueio por menor; conta sem guarda vence como sempre', async () => {
    const ctx = setup(baseSeed());

    const result = await ctx.service.handleGalleryCleanup();
    await flush();

    expect(result).toEqual({
      expiredFound: 5,
      keptAsEvidence: 4,
      keptAsModel: 0,
      scanCapped: false,
    });
    const deleted = ctx.seed.generations
      .filter((row) => row.isDeleted)
      .map((row) => row.id)
      .sort();
    // descartada, com a evidência liberada, bloqueio liberado e conta inativa sem guarda voltam a vencer normalmente
    expect(deleted).toEqual(
      [G_DISMISSED, G_FREE, G_RELEASED, G_MINOR_RELEASED, G_INACTIVE].sort(),
    );
    for (const kept of [
      G_HELD,
      G_REPORTED,
      G_POST,
      G_MINOR,
      G_AVATAR,
      G_FUTURE,
    ]) {
      expect([
        kept,
        ctx.seed.generations.find((row) => row.id === kept)!.isDeleted,
      ]).toEqual([kept, false]);
    }
    const prefixes = ctx.uploads.deleteByPrefix.mock.calls.map(
      ([prefix]) => prefix,
    );
    for (const kept of [G_HELD, G_REPORTED, G_POST, G_MINOR, G_AVATAR]) {
      expect(prefixes.some((prefix) => prefix.includes(kept))).toBe(false);
    }
    // prefixo mantido de propósito até o TKT-135 (ver o comentário no serviço)
    expect(prefixes).toContain(`outputs/${G_FREE}/`);
    expect(prefixes).toContain(`thumbnails/${G_FREE}/`);
    // a consulta não filtra mais por conta ativa (quem protege a conta sob guarda é o prazo nulo)
    for (const [args] of ctx.prisma.generation.findMany.mock.calls) {
      expect(args.where.user).toBeUndefined();
    }
  });

  it('denúncia que cita o perfil ou o e-mail da dona segura todas as gerações dela', async () => {
    const seed = baseSeed();
    seed.reports = [
      report(
        'r-profile',
        `https://www.theaimodelab.com/community/users/${ACTIVE}`,
      ),
    ];
    seed.safetyEvents = [];
    const byProfile = setup(seed);
    await expect(byProfile.service.selectExpired(NOW)).resolves.toMatchObject({
      // só a da conta inativa sem guarda sai
      expired: [G_INACTIVE],
      keptAsEvidence: 8,
    });

    const byEmail = setup({
      ...baseSeed(),
      reports: [report('r-email', 'Conta ATIVA@exemplo.com')],
      safetyEvents: [],
    });
    await expect(byEmail.service.selectExpired(NOW)).resolves.toMatchObject({
      expired: [G_INACTIVE],
      keptAsEvidence: 8,
    });

    // conta já anonimizada: o e-mail original não está mais gravado, então só id citado segura
    const erased = setup({
      users: [{ id: ERASED, email: erasedEmailFor(ERASED), isActive: false }],
      generations: [generation(cid('gapagada'), ERASED)],
      reports: [report('r-original-email', 'Conta antiga@exemplo.com')],
    });
    await expect(erased.service.selectExpired(NOW)).resolves.toMatchObject({
      expired: [cid('gapagada')],
      keptAsEvidence: 0,
    });
  });

  it('as gerações que ficam não travam a fila: a leitura passa para a próxima página', async () => {
    const OWNER = cid('dona');
    const held = Array.from({ length: 200 }, (_, index) =>
      generation(seqId('ca', index), OWNER),
    );
    const free = Array.from({ length: 5 }, (_, index) =>
      generation(seqId('cb', index), ACTIVE),
    );
    const ctx = setup({
      users: [
        { id: OWNER, email: 'dona@exemplo.com', isActive: true },
        { id: ACTIVE, email: 'ativa@exemplo.com', isActive: true },
      ],
      generations: [...held, ...free],
      reports: [report('r-owner', `perfil ${OWNER}`)],
    });

    const selection = await ctx.service.selectExpired(NOW);

    expect(selection).toEqual({
      expired: free.map((row) => row.id),
      keptAsEvidence: 200,
      scanCapped: false,
    });
    expect(ctx.prisma.generation.findMany).toHaveBeenCalledTimes(2);
    // as denúncias são lidas uma vez por rodada
    expect(ctx.prisma.contentReport.findMany).toHaveBeenCalledTimes(1);
  });

  it('mais evidência do que o teto de páginas: a rodada seguinte continua de onde parou (a fila não trava)', async () => {
    const OWNER = cid('dona');
    const held = Array.from({ length: 2100 }, (_, index) =>
      generation(seqId('ca', index), OWNER),
    );
    const free = Array.from({ length: 5 }, (_, index) =>
      generation(seqId('cb', index), ACTIVE),
    );
    const ctx = setup({
      users: [
        { id: OWNER, email: 'dona@exemplo.com', isActive: true },
        { id: ACTIVE, email: 'ativa@exemplo.com', isActive: true },
      ],
      generations: [...held, ...free],
      reports: [report('r-owner', `perfil ${OWNER}`)],
    });

    // 1ª rodada: 10 páginas só de evidência; volta cedo, mas diz que parou no teto
    const first = await ctx.service.handleGalleryCleanup();
    expect(first).toEqual({
      expiredFound: 0,
      keptAsEvidence: 2000,
      keptAsModel: 0,
      scanCapped: true,
    });
    expect(ctx.prisma.generation.updateMany).not.toHaveBeenCalled();
    expect(Logger.prototype.warn).toHaveBeenCalledWith(
      expect.stringContaining('resumes from where this one stopped'),
    );

    // 2ª rodada: começa depois da última lida e acha as livres
    const second = await ctx.service.handleGalleryCleanup();
    await flush();
    expect(second).toMatchObject({ expiredFound: 5 });
    const firstPageOfSecondRun =
      ctx.prisma.generation.findMany.mock.calls[10][0];
    expect(firstPageOfSecondRun.where.id).toEqual({ gt: held[1999].id });
    expect(
      ctx.seed.generations.filter((row) => row.isDeleted).map((row) => row.id),
    ).toEqual(free.map((row) => row.id));
  });

  it('a leitura dá a volta: vencida com id menor que o ponto de partida é achada; a volta inteira recomeça do começo', async () => {
    const OWNER = cid('dona');
    const held = Array.from({ length: 2100 }, (_, index) =>
      generation(seqId('cb', index), OWNER),
    );
    const ctx = setup({
      users: [
        { id: OWNER, email: 'dona@exemplo.com', isActive: true },
        { id: ACTIVE, email: 'ativa@exemplo.com', isActive: true },
      ],
      generations: [...held],
      reports: [report('r-owner', `perfil ${OWNER}`)],
    });

    const first = await ctx.service.selectExpired(NOW);
    expect(first).toMatchObject({ expired: [], scanCapped: true });

    // vence depois da 1ª rodada, com id antes do ponto de partida
    const early = generation(seqId('ca', 1), ACTIVE);
    ctx.seed.generations.push(early);
    const second = await ctx.service.selectExpired(NOW);
    expect(second.expired).toEqual([early.id]);
    // 1 página até o fim (100) + a volta do começo
    expect(second.keptAsEvidence).toBeGreaterThanOrEqual(100);
    const calls = ctx.prisma.generation.findMany.mock.calls.slice(10);
    expect(calls[0][0].where.id).toEqual({ gt: held[1999].id });
    expect(calls[1][0].where.id).toEqual({ lte: held[1999].id });

    // terminou a volta (achou tudo dentro do teto): a próxima começa do começo
    const small = setup({
      users: [{ id: ACTIVE, email: 'ativa@exemplo.com', isActive: true }],
      generations: [generation(G_FREE, ACTIVE)],
    });
    await small.service.selectExpired(NOW);
    await small.service.selectExpired(NOW);
    for (const [args] of small.prisma.generation.findMany.mock.calls) {
      expect(args.where.id).toBeUndefined();
    }
  });

  it('trava na escrita: geração que perdeu o prazo entre a leitura e a escrita não sai', async () => {
    const ctx = setup(baseSeed());
    // a guarda legal roda no meio: tira o prazo de G_FREE
    ctx.prisma.generation.updateMany.mockImplementationOnce(
      async (args: Row) => {
        ctx.seed.generations.find((row) => row.id === G_FREE)!.expiresAt = null;
        const rows = ctx.seed.generations.filter(
          (row) =>
            args.where.id.in.includes(row.id) &&
            row.isDeleted === false &&
            row.expiresAt !== null &&
            row.expiresAt <= args.where.expiresAt.lte,
        );
        rows.forEach((row) => Object.assign(row, args.data));
        return { count: rows.length };
      },
    );

    const result = await ctx.service.handleGalleryCleanup();
    await flush();

    const where = ctx.prisma.generation.updateMany.mock.calls[0][0].where;
    expect(where).toMatchObject({
      isDeleted: false,
      expiresAt: { lte: NOW },
    });
    // conta ativa não é mais trava: conta sem guarda vence normalmente
    expect(where.user).toBeUndefined();
    expect(result).toMatchObject({ expiredFound: 4, scanCapped: false });
    expect(
      ctx.seed.generations.find((row) => row.id === G_FREE)!.isDeleted,
    ).toBe(false);
    const prefixes = ctx.uploads.deleteByPrefix.mock.calls.map(
      ([prefix]) => prefix,
    );
    expect(prefixes.some((prefix) => prefix.includes(G_FREE))).toBe(false);
    expect(prefixes).toContain(`thumbnails/${G_DISMISSED}/`);
  });

  it('nada vencido: não escreve nada e ainda diz se a leitura parou no teto', async () => {
    const ctx = setup({
      users: [{ id: ACTIVE, email: 'ativa@exemplo.com', isActive: true }],
      generations: [generation(G_FUTURE, ACTIVE, { expiresAt: FUTURE })],
    });
    await expect(ctx.service.handleGalleryCleanup()).resolves.toEqual({
      expiredFound: 0,
      keptAsEvidence: 0,
      keptAsModel: 0,
      scanCapped: false,
    });
    expect(ctx.prisma.generation.updateMany).not.toHaveBeenCalled();
    expect(ctx.uploads.deleteByPrefix).not.toHaveBeenCalled();
  });
});

describe('GalleryCleanupService: a foto que é a identidade da modelo não vence (INF-01, 28/12)', () => {
  const OWNER = cid('dona');
  const OTHER = cid('outra');
  const BLOCKED = cid('bloqueada');
  // ids com fim próprio de 8 caracteres (a ficha guarda o pack, a capa e os extras pelos 8 últimos)
  const tail = (tag: string): string => `c${'0'.repeat(24 - tag.length)}${tag}`;
  const G_BASE = tail('base0001');
  const G_PACK = tail('packA111');
  const G_COVER = tail('capaB222');
  const G_EXTRA = tail('extrC333');
  const G_VIDEO = tail('videD444');
  const G_INDEX_OLD = tail('indiE555');
  const G_PLAIN = tail('comuF666');
  const G_FOREIGN = tail('alheG777');
  const G_BLOCKED = tail('bloqH888');
  const G_RENAMED = tail('renoJ999');
  const G_BASE_ONLY = tail('soltK000');
  const G_DELETED = tail('apagL121');

  const card = (base: string, extra: Row = {}): string =>
    JSON.stringify({ v: 1, b: base, p: 'c', s: 'realistic', q: 'max', n: 'Lana', k: {}, ...extra });

  function seed(): Seed {
    return {
      users: [
        { id: OWNER, email: 'dona@exemplo.com', isActive: true },
        { id: OTHER, email: 'outra@exemplo.com', isActive: true },
        { id: BLOCKED, email: 'bloqueada@exemplo.com', isActive: false },
      ],
      generations: [
        generation(G_BASE, OWNER),
        generation(G_PACK, OWNER, { expiresAt: FUTURE }),
        generation(G_COVER, OWNER),
        generation(G_EXTRA, OWNER),
        generation(G_VIDEO, OWNER),
        generation(G_INDEX_OLD, OWNER),
        generation(G_PLAIN, OWNER),
        generation(G_FOREIGN, OWNER),
        generation(G_BLOCKED, BLOCKED),
        generation(G_RENAMED, OWNER),
        generation(G_BASE_ONLY, OWNER),
        generation(G_DELETED, OWNER, { isDeleted: true }),
      ],
      folders: [
        {
          id: 'f1',
          userId: OWNER,
          name: 'Modelo · Lana',
          description: card(G_BASE, {
            k: { front: G_PACK.slice(-8), side: G_DELETED.slice(-8) },
            c: G_COVER.slice(-8),
            x: [G_EXTRA.slice(-8)],
          }),
          // o vídeo do estúdio também mora na pasta, mas não é identidade
          items: [G_BASE, G_PACK, G_COVER, G_EXTRA, G_VIDEO, G_DELETED],
        },
        // índice antigo em minúsculas (a web acha sem diferença de maiúsculas)
        { id: 'f2', userId: OWNER, name: 'minhas influencers', description: null, items: [G_INDEX_OLD] },
        { id: 'f3', userId: OWNER, name: 'Viagem', description: null, items: [G_PLAIN] },
        // ficha de OUTRA conta citando a geração da dona: não segura
        { id: 'f4', userId: OTHER, name: 'Modelo · X', description: card(G_FOREIGN), items: [G_FOREIGN] },
        // conta bloqueada vence como sempre
        { id: 'f5', userId: BLOCKED, name: 'Modelo · Y', description: card(G_BLOCKED), items: [G_BLOCKED] },
        // a cliente renomeou a pasta: a ficha continua valendo
        { id: 'f6', userId: OWNER, name: 'Lana 2', description: card(G_RENAMED), items: [G_RENAMED] },
        // ficha cuja base não está em pasta nenhuma (índice apagado)
        { id: 'f7', userId: OWNER, name: 'Modelo · Mia', description: card(G_BASE_ONLY), items: [] },
      ],
    };
  }

  const find = (rows: Row[], id: string) => rows.find((row) => row.id === id)!;

  beforeEach(() => {
    delete process.env.GALLERY_KEEP_MODEL_PHOTOS;
    jest.useFakeTimers({ now: NOW, doNotFake: ['setImmediate', 'nextTick'] });
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.GALLERY_KEEP_MODEL_PHOTOS;
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('só os ids da ficha (base, pack, capa, extras) e o índice perdem o prazo; vídeo do estúdio e o resto vencem', async () => {
    const ctx = setup(seed());
    const result = await ctx.service.handleGalleryCleanup();
    await flush();

    const kept = [G_BASE, G_PACK, G_COVER, G_EXTRA, G_INDEX_OLD, G_RENAMED, G_BASE_ONLY];
    expect(result).toMatchObject({ keptAsModel: kept.length });
    for (const id of kept) {
      expect(find(ctx.seed.generations, id)).toMatchObject({ isDeleted: false, expiresAt: null });
    }
    for (const id of [G_VIDEO, G_PLAIN, G_FOREIGN, G_BLOCKED]) {
      expect(find(ctx.seed.generations, id).isDeleted).toBe(true);
    }
    // a já apagada não volta (restaurar é decisão do dono)
    expect(find(ctx.seed.generations, G_DELETED)).toMatchObject({ isDeleted: true, expiresAt: PAST });
    const prefixes = ctx.uploads.deleteByPrefix.mock.calls.map(([prefix]) => prefix);
    for (const id of kept) expect(prefixes.some((prefix) => prefix.includes(id))).toBe(false);
  });

  it('a 2ª rodada não acha mais nada para guardar (a foto guardada já está sem prazo)', async () => {
    const ctx = setup(seed());
    await ctx.service.handleGalleryCleanup();
    await flush();
    await expect(ctx.service.keepModelPhotos()).resolves.toBe(0);
  });

  it('GALLERY_KEEP_MODEL_PHOTOS=off: a foto de modelo vence como antes', async () => {
    process.env.GALLERY_KEEP_MODEL_PHOTOS = 'off';
    const ctx = setup(seed());
    const result = await ctx.service.handleGalleryCleanup();
    await flush();

    expect(result).toMatchObject({ keptAsModel: 0 });
    expect(ctx.prisma.folder.findMany).not.toHaveBeenCalled();
    expect(find(ctx.seed.generations, G_BASE).isDeleted).toBe(true);
    expect(find(ctx.seed.generations, G_PACK).expiresAt).toEqual(FUTURE);
  });

  it('lê TODAS as pastas: 5.200 pastas falsas antes não deixam a modelo de depois sem guarda (revisão do PR #153)', async () => {
    const base = seed();
    const LATE = tail('tardM343');
    base.generations.push(generation(LATE, OWNER));
    // fichas falsas de outra conta (description é livre) e índices vazios, todos com id menor que a pasta de verdade
    for (let index = 0; index < 5200; index++) {
      base.folders!.push({
        id: `e${String(index).padStart(6, '0')}`,
        userId: OTHER,
        name: 'Modelo · falsa',
        description: card(tail(`fk${String(index).padStart(6, '0')}`)),
        items: [],
      });
    }
    for (let index = 0; index < 3000; index++) {
      base.folders!.push({
        id: `g${String(index).padStart(6, '0')}`,
        userId: OTHER,
        name: 'Minhas influencers',
        description: null,
        items: [],
      });
    }
    base.folders!.push({ id: 'z_late', userId: OWNER, name: 'Modelo · Tardia', description: card(LATE), items: [LATE] });
    const ctx = setup(base);
    await ctx.service.handleGalleryCleanup();
    await flush();

    expect(find(ctx.seed.generations, LATE)).toMatchObject({ isDeleted: false, expiresAt: null });
    // os índices vazios nem entram na leitura: só as fichas ocupam páginas
    const calls = ctx.prisma.folder.findMany.mock.calls.length;
    expect(calls).toBeGreaterThan(25);
    expect(calls).toBeLessThanOrEqual(Math.ceil((5200 + 7 + 1) / 200) + 1);
  });

  it('ficha de outra conta citando a mesma base não tira a guarda da dona, nem guarda foto de quem não tem ficha (revisão do GPT)', async () => {
    const base = seed();
    // depois da ficha da dona (f7) na mesma página: a outra conta copia o id da base solta e o da foto comum
    base.folders!.push({ id: 'f8', userId: OTHER, name: 'Modelo · cópia', description: card(G_BASE_ONLY), items: [] });
    base.folders!.push({ id: 'f9', userId: OTHER, name: 'Modelo · cópia 2', description: card(G_PLAIN), items: [] });
    const ctx = setup(base);
    await ctx.service.handleGalleryCleanup();
    await flush();

    expect(find(ctx.seed.generations, G_BASE_ONLY)).toMatchObject({ isDeleted: false, expiresAt: null });
    expect(find(ctx.seed.generations, G_PLAIN).isDeleted).toBe(true);
  });

  it('índice com espaços em volta vale (a web apara); nome que só contém o do índice não vale', async () => {
    const base = seed();
    const PADDED = tail('padN454');
    const LOOKALIKE = tail('pareP565');
    base.generations.push(generation(PADDED, OWNER), generation(LOOKALIKE, OWNER));
    base.folders!.push({ id: 'f10', userId: OWNER, name: '  Minhas Influencers ', description: null, items: [PADDED] });
    base.folders!.push({ id: 'f11', userId: OWNER, name: 'Minhas influencers antigas', description: null, items: [LOOKALIKE] });
    const ctx = setup(base);
    await ctx.service.handleGalleryCleanup();
    await flush();

    expect(find(ctx.seed.generations, PADDED)).toMatchObject({ isDeleted: false, expiresAt: null });
    expect(find(ctx.seed.generations, LOOKALIKE).isDeleted).toBe(true);
  });

  it('a guarda não termina dentro do teto: a rodada para e nada é apagado (falha fechada)', async () => {
    const ctx = setup(seed());
    let served = 0;
    ctx.prisma.folder.findMany.mockImplementation(async () =>
      Array.from({ length: 200 }, () => {
        served += 1;
        return {
          id: `p${String(served).padStart(9, '0')}`,
          userId: OTHER,
          name: 'Modelo · falsa',
          description: null,
          generationFolders: [],
        };
      }),
    );
    await expect(ctx.service.handleGalleryCleanup()).resolves.toBeUndefined();
    await flush();

    expect(ctx.prisma.folder.findMany).toHaveBeenCalledTimes(KEEP_MAX_FOLDER_PAGES);
    expect(ctx.prisma.generation.updateMany).not.toHaveBeenCalled();
    expect(ctx.uploads.deleteByPrefix).not.toHaveBeenCalled();
    expect(find(ctx.seed.generations, G_PLAIN).isDeleted).toBe(false);
  });

  it('a guarda falha: a rodada para e nada é apagado', async () => {
    const ctx = setup(seed());
    ctx.prisma.folder.findMany.mockImplementationOnce(async () => {
      throw new Error('banco fora');
    });
    await expect(ctx.service.handleGalleryCleanup()).resolves.toBeUndefined();
    await flush();

    expect(ctx.prisma.generation.updateMany).not.toHaveBeenCalled();
    expect(ctx.uploads.deleteByPrefix).not.toHaveBeenCalled();
    expect(find(ctx.seed.generations, G_PLAIN).isDeleted).toBe(false);
  });
});

describe('modelCardIds: lê a ficha como a web (decodeModelCard)', () => {
  it('ficha válida devolve a base e os ids curtos; o resto vira null', () => {
    const { modelCardIds } = jest.requireActual('../gallery-cleanup.service');
    expect(
      modelCardIds(JSON.stringify({ v: 1, b: 'cbase', p: 'c', n: 'A', k: { a: '12345678', b: 'curto' }, c: '87654321', x: ['abcdefgh', 'ijklmnop', 'qrstuvwx'] })),
    ).toEqual({ base: 'cbase', short: ['12345678', '87654321', 'abcdefgh', 'ijklmnop'] });
    expect(modelCardIds(null)).toBeNull();
    expect(modelCardIds('Pasta comum')).toBeNull();
    expect(modelCardIds('{"v":1,"b":')).toBeNull();
    expect(modelCardIds(JSON.stringify({ v: 2, b: 'x' }))).toBeNull();
    expect(modelCardIds(JSON.stringify({ v: 1, b: '' }))).toBeNull();
  });
});
