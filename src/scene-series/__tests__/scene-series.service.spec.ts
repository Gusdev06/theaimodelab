import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import * as sharp from 'sharp';
import type { PrismaService } from '../../prisma/prisma.service';
import { SceneSeriesService } from '../scene-series.service';
import {
  SCENE_SERIES_SETTING_KEY,
  serializeCatalog,
  upsertSeries,
} from '../scene-series.logic';

type Row = {
  id: string;
  title: string;
  type: string;
  prompt: string;
  imageUrl: string | null;
  thumbnailUrl: string | null;
  aiModel: string | null;
  isActive: boolean;
  category: {
    id: string;
    title: string;
    section: { slug: string; title: string; isActive: boolean };
  };
};

function row(id: string, isActive = false): Row {
  return {
    id,
    title: `Cena ${id}`,
    type: 'image_to_video',
    prompt: `she looks back ${id}`,
    imageUrl: `https://cdn.test/${id}.mp4`,
    thumbnailUrl: `https://cdn.test/${id}.jpg`,
    aiModel: null,
    isActive,
    category: {
      id: 'cat',
      title: 'Piscina',
      section: { slug: '18-cenas', title: '18+ Cenas', isActive: true },
    },
  };
}

function setup(
  opts: {
    flag?: string;
    catalog?: string;
    rows?: Row[];
    /** true = assinatura paga ativa; 'free' = só a Subscription ACTIVE do plano free que todo cadastro ganha */
    subscriber?: boolean | 'free';
  } = {},
) {
  const settings = new Map<string, string>();
  if (opts.catalog) settings.set(SCENE_SERIES_SETTING_KEY, opts.catalog);
  const rows = opts.rows ?? [];
  type Where = {
    id: { in: string[] };
    isActive?: boolean;
  };
  const matches = (item: Row, where: Where) =>
    where.id.in.includes(item.id) &&
    (where.isActive === undefined || item.isActive === where.isActive);
  const tx = {
    appSetting: {
      findUnique: jest.fn(({ where }: { where: { key: string } }) =>
        Promise.resolve(
          settings.has(where.key)
            ? { key: where.key, value: settings.get(where.key)! }
            : null,
        ),
      ),
      upsert: jest.fn(
        ({
          where,
          create,
        }: {
          where: { key: string };
          create: { value: string };
        }) => {
          settings.set(where.key, create.value);
          return Promise.resolve({ key: where.key, value: create.value });
        },
      ),
    },
    promptTemplate: {
      findMany: jest.fn(({ where }: { where: Where }) =>
        Promise.resolve(rows.filter((item) => matches(item, where))),
      ),
      updateMany: jest.fn(
        ({ where, data }: { where: Where; data: { isActive: boolean } }) => {
          const hit = rows.filter((item) => matches(item, where));
          for (const item of hit) item.isActive = data.isActive;
          return Promise.resolve({ count: hit.length });
        },
      ),
    },
    subscription: {
      findFirst: jest.fn(
        ({ where }: { where: { plan?: { slug?: { not?: string } } } }) => {
          if (!opts.subscriber) return Promise.resolve(null);
          const planSlug = opts.subscriber === 'free' ? 'free' : 'creator';
          const excluded = where.plan?.slug?.not;
          return Promise.resolve(
            excluded !== undefined && excluded === planSlug
              ? null
              : { id: 'sub' },
          );
        },
      ),
    },
  };
  const prisma = {
    ...tx,
    $transaction: jest.fn(<T>(work: (client: typeof tx) => Promise<T>) =>
      work(tx),
    ),
  };
  const config = {
    get: jest.fn((key: string) =>
      key === 'SCENE_SERIES_ENABLED' ? opts.flag : undefined,
    ),
  };
  const service = new SceneSeriesService(
    prisma as unknown as PrismaService,
    config as unknown as ConfigService,
  );
  return { service, prisma, settings };
}

const CATALOG = serializeCatalog(
  upsertSeries(
    { version: 1, series: [] },
    'vizinha',
    {
      title: 'A vizinha',
      episodes: ['a', 'b', 'c', 'd'].map((sceneId) => ({ sceneId })),
    },
    new Date('2026-11-24T00:00:00Z'),
  ),
);
const ROWS = ['a', 'b', 'c', 'd'].map((id) => row(id));

describe('SceneSeriesService · flag desligada (comportamento de hoje)', () => {
  it('a rota pública devolve vazio sem tocar no banco', async () => {
    const { service, prisma } = setup({ catalog: CATALOG, rows: ROWS });
    await expect(service.listPublic({ userId: 'u1' })).resolves.toEqual({
      enabled: false,
      unlocked: false,
      series: [],
    });
    expect(prisma.appSetting.findUnique).not.toHaveBeenCalled();
    expect(prisma.promptTemplate.findMany).not.toHaveBeenCalled();
  });

  it('o teaser responde 404', async () => {
    const { service } = setup({ flag: 'off', catalog: CATALOG, rows: ROWS });
    await expect(service.teaser('vizinha', 3)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});

describe('SceneSeriesService · flag ligada', () => {
  it('visitante: 2 episódios abertos e o resto trancado sem mídia', async () => {
    const { service, prisma } = setup({
      flag: 'on',
      catalog: CATALOG,
      rows: ROWS,
    });
    const response = await service.listPublic({});
    expect(response.enabled).toBe(true);
    expect(response.unlocked).toBe(false);
    expect(
      response.series[0].episodes.map((episode) => episode.locked),
    ).toEqual([false, false, true, true]);
    expect(JSON.stringify(response)).not.toContain('https://cdn.test/c.mp4');
    expect(prisma.subscription.findFirst).not.toHaveBeenCalled();
  });

  it('assinante ativo vê a série inteira; admin também, sem consultar assinatura', async () => {
    const subscriber = setup({
      flag: 'on',
      catalog: CATALOG,
      rows: ROWS,
      subscriber: true,
    });
    const asSubscriber = await subscriber.service.listPublic({
      userId: 'u1',
      role: 'USER',
    });
    expect(asSubscriber.unlocked).toBe(true);
    expect(asSubscriber.series[0].lockedCount).toBe(0);

    const admin = setup({ flag: 'on', catalog: CATALOG, rows: ROWS });
    const asAdmin = await admin.service.listPublic({
      userId: 'adm',
      role: 'ADMIN',
    });
    expect(asAdmin.unlocked).toBe(true);
    expect(admin.prisma.subscription.findFirst).not.toHaveBeenCalled();
  });

  it('conta com só a Subscription ACTIVE do plano free continua trancada (sem sceneId, prompt nem mídia)', async () => {
    const { service, prisma } = setup({
      flag: 'on',
      catalog: CATALOG,
      rows: ROWS,
      subscriber: 'free',
    });
    const response = await service.listPublic({ userId: 'u3', role: 'USER' });
    expect(response.unlocked).toBe(false);
    expect(response.series[0].lockedCount).toBe(2);
    const where = (
      prisma.subscription.findFirst.mock.calls[0] as unknown as [
        { where: Record<string, unknown> },
      ]
    )[0].where;
    expect(where.plan).toEqual({ slug: { not: 'free' } });
    expect(where.status).toBe('ACTIVE');
    const locked = response.series[0].episodes.filter(
      (episode) => episode.locked,
    );
    const raw = JSON.stringify(locked);
    for (const id of ['c', 'd']) {
      expect(raw).not.toContain(`https://cdn.test/${id}.mp4`);
      expect(raw).not.toContain(`https://cdn.test/${id}.jpg`);
      expect(raw).not.toContain(`she looks back ${id}`);
      expect(raw).not.toContain(`"sceneId":"${id}"`);
    }
  });

  it('conta sem assinatura continua trancada', async () => {
    const { service } = setup({
      flag: 'on',
      catalog: CATALOG,
      rows: ROWS,
      subscriber: false,
    });
    const response = await service.listPublic({ userId: 'u2', role: 'USER' });
    expect(response.unlocked).toBe(false);
    expect(response.series[0].lockedCount).toBe(2);
  });

  it('teaser: baixa o 1º quadro e devolve JPEG borrado; episódio aberto = 404', async () => {
    const { service } = setup({ flag: 'on', catalog: CATALOG, rows: ROWS });
    const png = await sharp({
      create: {
        width: 90,
        height: 160,
        channels: 3,
        background: { r: 200, g: 60, b: 90 },
      },
    })
      .png()
      .toBuffer();
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(new Uint8Array(png), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
    );
    try {
      const image = await service.teaser('vizinha', 3);
      const meta = await sharp(image).metadata();
      expect(meta.format).toBe('jpeg');
      expect(meta.width).toBe(360);
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://cdn.test/c.jpg',
        expect.anything(),
      );
      // 2ª vez sai do cache
      await service.teaser('vizinha', 3);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      await expect(service.teaser('vizinha', 1)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('SceneSeriesService · teaser sob carga', () => {
  async function pngBuffer() {
    return sharp({
      create: {
        width: 90,
        height: 160,
        channels: 3,
        background: { r: 20, g: 160, b: 90 },
      },
    })
      .png()
      .toBuffer();
  }

  it('N pedidos simultâneos do mesmo teaser = 1 download', async () => {
    const { service } = setup({ flag: 'on', catalog: CATALOG, rows: ROWS });
    const png = await pngBuffer();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(new Response(new Uint8Array(png), { status: 200 })),
      );
    try {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => service.teaser('vizinha', 3)),
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(new Set(results).size).toBe(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('falha no download não fica presa: o pedido seguinte tenta de novo', async () => {
    const { service } = setup({ flag: 'on', catalog: CATALOG, rows: ROWS });
    const png = await pngBuffer();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockRejectedValueOnce(new Error('timeout'))
      .mockImplementation(() =>
        Promise.resolve(new Response(new Uint8Array(png), { status: 200 })),
      );
    try {
      await expect(service.teaser('vizinha', 3)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(service.teaser('vizinha', 3)).resolves.toBeInstanceOf(
        Buffer,
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('corpo sem content-length acima de 15 MB é cortado no meio da leitura (404)', async () => {
    const { service } = setup({ flag: 'on', catalog: CATALOG, rows: ROWS });
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 40) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(stream, { status: 200 }));
    try {
      await expect(service.teaser('vizinha', 3)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      // parou logo depois de passar do teto, sem ler os 40 MB
      expect(sent).toBeLessThan(20);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('SceneSeriesService · admin', () => {
  it('grava a série na app_settings e devolve o aviso de episódio trancado visível na parede', async () => {
    const rows = [row('a', true), row('b', true), row('c', true)];
    const { service, settings } = setup({ rows });
    const result = await service.adminUpsert('nova', {
      title: 'Nova',
      episodes: [{ sceneId: 'a' }, { sceneId: 'b' }, { sceneId: 'c' }],
    });
    expect(result.warnings).toHaveLength(1);
    expect(result.lockedInLibrary).toBe(0);
    expect(
      (
        JSON.parse(settings.get(SCENE_SERIES_SETTING_KEY)!) as {
          series: Array<{ id: string }>;
        }
      ).series[0].id,
    ).toBe('nova');
  });

  it('lockInLibrary tira da parede pública só os episódios trancados', async () => {
    const rows = [
      row('a', true),
      row('b', true),
      row('c', true),
      row('d', true),
    ];
    const { service, prisma, settings } = setup({ flag: 'on', rows });
    const result = await service.adminUpsert(
      'nova',
      {
        title: 'Nova',
        episodes: ['a', 'b', 'c', 'd'].map((sceneId) => ({ sceneId })),
      },
      { lockInLibrary: true },
    );
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.promptTemplate.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['c', 'd'] }, isActive: true },
      data: { isActive: false },
    });
    expect(result.lockedInLibrary).toBe(2);
    expect(result.hiddenSceneIds).toEqual(['c', 'd']);
    expect(result.warnings).toEqual([]);
    // catálogo gravado antes de mexer na parede, com a lista para desfazer
    expect(prisma.appSetting.upsert.mock.invocationCallOrder[0]).toBeLessThan(
      prisma.promptTemplate.updateMany.mock.invocationCallOrder[0],
    );
    const stored = JSON.parse(settings.get(SCENE_SERIES_SETTING_KEY)!) as {
      series: Array<{ hiddenInLibrary?: string[] }>;
    };
    expect(stored.series[0].hiddenInLibrary).toEqual(['c', 'd']);
  });

  it('flag desligada: lockInLibrary não mexe na parede pública e avisa', async () => {
    const rows = [
      row('a', true),
      row('b', true),
      row('c', true),
      row('d', true),
    ];
    const { service, prisma } = setup({ rows });
    const result = await service.adminUpsert(
      'nova',
      {
        title: 'Nova',
        episodes: ['a', 'b', 'c', 'd'].map((sceneId) => ({ sceneId })),
      },
      { lockInLibrary: true },
    );
    expect(prisma.promptTemplate.updateMany).not.toHaveBeenCalled();
    expect(result.lockedInLibrary).toBe(0);
    expect(result.hiddenSceneIds).toEqual([]);
    expect(rows.every((item) => item.isActive)).toBe(true);
    expect(result.warnings.join(' ')).toContain('lockInLibrary ignorado');
  });

  it('série inativa: lockInLibrary não age', async () => {
    const rows = ['a', 'b', 'c'].map((id) => row(id, true));
    const { service, prisma } = setup({ flag: 'on', rows });
    await service.adminUpsert(
      'nova',
      {
        title: 'Nova',
        active: false,
        episodes: ['a', 'b', 'c'].map((sceneId) => ({ sceneId })),
      },
      { lockInLibrary: true },
    );
    expect(prisma.promptTemplate.updateMany).not.toHaveBeenCalled();
  });

  it('desligar a série devolve à parede as cenas que ela tirou', async () => {
    const rows = ['a', 'b', 'c', 'd'].map((id) => row(id, true));
    const { service } = setup({ flag: 'on', rows });
    const input = {
      title: 'Nova',
      episodes: ['a', 'b', 'c', 'd'].map((sceneId) => ({ sceneId })),
    };
    await service.adminUpsert('nova', input, { lockInLibrary: true });
    expect(rows.map((item) => item.isActive)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    const off = await service.adminUpsert('nova', { ...input, active: false });
    expect(off.restoredSceneIds).toEqual(['c', 'd']);
    expect(rows.every((item) => item.isActive)).toBe(true);
  });

  it('apagar a série devolve à parede as cenas que ela tirou (menos as que outra série mantém ocultas)', async () => {
    const rows = ['a', 'b', 'c', 'd', 'e'].map((id) => row(id, true));
    const { service } = setup({ flag: 'on', rows });
    await service.adminUpsert(
      'um',
      {
        title: 'Um',
        episodes: ['a', 'b', 'c', 'd'].map((sceneId) => ({ sceneId })),
      },
      { lockInLibrary: true },
    );
    // a 2ª série tranca a 'c', que a 1ª já tinha tirado: as duas passam a segurá-la fora da parede
    await service.adminUpsert(
      'dois',
      {
        title: 'Dois',
        episodes: ['a', 'e', 'c'].map((sceneId) => ({ sceneId })),
      },
      { lockInLibrary: true },
    );
    expect(rows.find((item) => item.id === 'c')!.isActive).toBe(false);
    const removed = await service.adminRemove('um');
    expect(removed.removed).toBe(true);
    expect(removed.restoredSceneIds).toEqual(['d']);
    expect(rows.find((item) => item.id === 'd')!.isActive).toBe(true);
    // a 'c' continua fora: a 'dois' ainda a tranca
    expect(rows.find((item) => item.id === 'c')!.isActive).toBe(false);
  });

  it('erro de validação vira 400 e não grava nada', async () => {
    const { service, prisma } = setup({ rows: [row('a')] });
    await expect(
      service.adminUpsert('nova', {
        title: 'Nova',
        episodes: [{ sceneId: 'a' }, { sceneId: 'x' }, { sceneId: 'y' }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.appSetting.upsert).not.toHaveBeenCalled();
  });

  it('apagar série inexistente = 404', async () => {
    const { service } = setup({ catalog: CATALOG });
    await expect(service.adminRemove('nao-existe')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(service.adminRemove('vizinha')).resolves.toEqual({
      removed: true,
      restoredSceneIds: [],
    });
  });
});
