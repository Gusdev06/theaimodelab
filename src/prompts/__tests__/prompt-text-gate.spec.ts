import { PromptsController } from '../prompts.controller';
import { PromptsService as PromptsServiceImpl } from '../prompts.service';
import type { PromptsService } from '../prompts.service';
import type {
  PromptSectionDto,
  PromptTemplateDto,
} from '../dto/prompt-response.dto';
import {
  gatePromptPostForAnonymous,
  gateSearchForAnonymous,
  gateSectionForAnonymous,
  gateSectionsForAnonymous,
  gateSeriesForAnonymous,
  lockPromptItem,
  previewPromptText,
  PROMPT_PREVIEW_MAX,
  readPromptTextGate,
} from '../prompt-text-gate';

const LONG =
  'Candid smartphone photo of an adult woman sitting at a sunny café terrace in Lisbon, wearing a linen summer dress, ' +
  'hand holding an espresso cup, natural skin texture with visible pores, slight motion blur, hard midday sun, ' +
  'tilted framing as if a friend took it, background with tiled facade and passing tram';

function prompt(id: string, text = `${LONG} #${id}`): PromptTemplateDto {
  return {
    id,
    title: `Título ${id}`,
    type: 'text_to_image',
    prompt: text,
    imageUrl: `https://cdn.exemplo.com/${id}.jpg`,
    thumbnailUrl: `https://cdn.exemplo.com/${id}.webp`,
    aiModel: 'seedream-5-lite',
  };
}

function sections(): PromptSectionDto[] {
  return [
    {
      id: 's1',
      slug: 'secao-um',
      title: 'Seção um',
      categories: [
        { id: 'c1', title: 'Cat 1', prompts: [prompt('a1'), prompt('a2')] },
        {
          id: 'c2',
          title: 'Cat 2',
          prompts: [prompt('a3'), prompt('a4'), prompt('a5')],
        },
      ],
    },
    {
      id: 's2',
      slug: 'secao-dois',
      title: 'Seção dois',
      categories: [{ id: 'c3', title: 'Cat 3', prompts: [prompt('b1')] }],
    },
  ];
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
}

const flat = (section: PromptSectionDto) =>
  section.categories.flatMap((category) => category.prompts) as Array<
    PromptTemplateDto & { locked?: boolean }
  >;

describe('previewPromptText', () => {
  it('corta no último espaço, termina em reticência e cabe em 140 caracteres', () => {
    const preview = previewPromptText(LONG);
    expect(preview.length).toBeLessThanOrEqual(PROMPT_PREVIEW_MAX);
    expect(preview.endsWith('…')).toBe(true);
    const body = preview.slice(0, -1);
    expect(LONG.startsWith(body)).toBe(true);
    // o corte cai numa fronteira de palavra
    expect(LONG.charAt(body.length)).toBe(' ');
  });

  it('prompt curto nunca sai inteiro (no máximo a metade)', () => {
    const short = 'mulher morena na praia, foto de celular';
    const preview = previewPromptText(short);
    expect(preview).not.toContain('celular');
    expect(preview.length - 1).toBeLessThanOrEqual(Math.floor(short.length / 2));
  });

  it('vazio ou não texto = vazio', () => {
    expect(previewPromptText('')).toBe('');
    expect(previewPromptText('   ')).toBe('');
    expect(previewPromptText(undefined)).toBe('');
  });
});

describe('readPromptTextGate', () => {
  it('só liga com "on"; N padrão 3', () => {
    expect(readPromptTextGate({})).toEqual({ enabled: false, fullPerSection: 3 });
    expect(readPromptTextGate({ PROMPTS_TEXT_GATE: 'true' }).enabled).toBe(false);
    expect(readPromptTextGate({ PROMPTS_TEXT_GATE: 'off' }).enabled).toBe(false);
    expect(readPromptTextGate({ PROMPTS_TEXT_GATE: ' ON ' }).enabled).toBe(true);
    expect(
      readPromptTextGate({ PROMPTS_TEXT_GATE: 'on', PROMPTS_ANON_FULL_PER_SECTION: '5' }),
    ).toEqual({ enabled: true, fullPerSection: 5 });
    expect(
      readPromptTextGate({ PROMPTS_ANON_FULL_PER_SECTION: '-2' }).fullPerSection,
    ).toBe(3);
    expect(
      readPromptTextGate({ PROMPTS_ANON_FULL_PER_SECTION: '0' }).fullPerSection,
    ).toBe(0);
  });
});

describe('máscara (funções puras)', () => {
  it('N primeiros de CADA seção inteiros (contando através das categorias), o resto em prévia', () => {
    const input = deepFreeze(sections());
    const out = gateSectionsForAnonymous<PromptTemplateDto, PromptSectionDto>(input, 3);

    const s1 = flat(out[0]);
    expect(s1.map((p) => p.locked)).toEqual([false, false, false, true, true]);
    expect(s1.slice(0, 3).map((p) => p.prompt)).toEqual(
      flat(input[0]).slice(0, 3).map((p) => p.prompt),
    );
    for (const locked of s1.slice(3)) {
      expect(locked.prompt.length).toBeLessThanOrEqual(PROMPT_PREVIEW_MAX);
      expect(locked.prompt.endsWith('…')).toBe(true);
    }
    // a 2ª seção recomeça a contagem
    expect(flat(out[1])[0]).toMatchObject({ locked: false, prompt: input[1].categories[0].prompts[0].prompt });
  });

  it('demais campos não mudam (imagem, título, slug, seção, categoria)', () => {
    const out = gateSectionForAnonymous<PromptTemplateDto, PromptSectionDto>(sections()[0], 0);
    const { prompt: _maskedText, locked, ...rest } = flat(out)[0];
    const { prompt: _originalText, ...original } = flat(sections()[0])[0];
    expect(locked).toBe(true);
    expect(rest).toEqual(original);
    expect(out.slug).toBe('secao-um');
    expect(out.categories.map((c) => c.title)).toEqual(['Cat 1', 'Cat 2']);
  });

  it('nunca muta o objeto recebido (cache): entrada congelada e idêntica depois', () => {
    const cached = deepFreeze(sections());
    const before = JSON.stringify(cached);
    gateSectionsForAnonymous<PromptTemplateDto, PromptSectionDto>(cached, 1);
    gateSearchForAnonymous(flat(cached[0]));
    expect(JSON.stringify(cached)).toBe(before);
  });

  it('todo campo com o texto do prompt vira prévia (negativePrompt, fullPrompt, variants[].prompt)', () => {
    const item = deepFreeze({
      id: 'x',
      prompt: LONG,
      negativePrompt: LONG,
      fullPrompt: LONG,
      variants: [{ id: 'v1', prompt: LONG }, { id: 'v2', prompt: LONG }],
      imageUrl: 'https://cdn.exemplo.com/x.jpg',
    });
    const out = lockPromptItem(item);
    for (const text of [out.prompt, out.negativePrompt, out.fullPrompt, ...out.variants.map((v) => v.prompt)]) {
      expect(text).not.toBe(LONG);
      expect(text.length).toBeLessThanOrEqual(PROMPT_PREVIEW_MAX);
    }
    expect(out.variants.map((v) => v.id)).toEqual(['v1', 'v2']);
    expect(out.imageUrl).toBe(item.imageUrl);
    expect(out.locked).toBe(true);
  });

  it('busca: todos os resultados em prévia', () => {
    const out = gateSearchForAnonymous([prompt('a1'), prompt('a2')]);
    expect(out.every((p) => p.locked === true && p.prompt.endsWith('…'))).toBe(true);
  });

  it('post público: os N primeiros slides inteiros', () => {
    const post = deepFreeze({
      slug: 'post-1',
      caption: 'legenda',
      slides: [1, 2, 3, 4].map((n) => ({ id: `sl${n}`, order: n, prompt: `${LONG} ${n}`, imageUrl: `i${n}` })),
    });
    const out = gatePromptPostForAnonymous(post, 3);
    const slides = out.slides as Array<{ locked?: boolean; prompt: string; imageUrl: string }>;
    expect(slides.map((s) => s.locked)).toEqual([false, false, false, true]);
    expect(out.slides[0].prompt).toBe(post.slides[0].prompt);
    expect(out.slides[3].prompt).not.toBe(post.slides[3].prompt);
    expect(out.slides[3].imageUrl).toBe('i4');
  });

  it('séries: episódio aberto continua aberto, mas o texto da cena vira prévia', () => {
    const response = deepFreeze({
      enabled: true,
      unlocked: false,
      series: [
        {
          id: 'serie-1',
          episodes: [
            { number: 1, locked: false as const, scene: { id: 'cena-1', prompt: LONG, imageUrl: 'img' } },
            { number: 2, locked: true as const, teaserUrl: null },
          ],
        },
      ],
    });
    const out = gateSeriesForAnonymous(response);
    const open = out.series[0].episodes[0] as unknown as { locked: boolean; scene: { prompt: string; locked: boolean; imageUrl: string } };
    expect(open.locked).toBe(false);
    expect(open.scene.locked).toBe(true);
    expect(open.scene.prompt).not.toBe(LONG);
    expect(open.scene.imageUrl).toBe('img');
    expect(out.series[0].episodes[1]).toEqual(response.series[0].episodes[1]);
  });
});

describe('PromptsController · PROMPTS_TEXT_GATE', () => {
  const ENV_KEYS = ['PROMPTS_TEXT_GATE', 'PROMPTS_ANON_FULL_PER_SECTION'] as const;
  const saved: Record<string, string | undefined> = {};
  // o mesmo objeto devolvido a cada chamada, como um cache em memória faria
  const cachedSections = sections();
  const cachedSearch = [prompt('a1'), prompt('a4')];
  const service = {
    getAllSections: jest.fn(async () => cachedSections),
    getSectionBySlug: jest.fn(async () => cachedSections[0]),
    searchPrompts: jest.fn(async () => cachedSearch),
  };
  const controller = new PromptsController(service as unknown as PromptsService);
  const fakeRes = () => {
    const headers = new Map<string, unknown>();
    return {
      headers,
      setHeader: (name: string, value: unknown) => headers.set(name.toLowerCase(), value),
      getHeader: (name: string) => headers.get(name.toLowerCase()),
    };
  };
  const anon = { user: undefined };
  const logged = { user: { sub: 'user-1', role: 'USER' } };

  beforeAll(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('desligado: a resposta é a mesma de hoje (mesmo objeto do serviço, sem cabeçalho novo)', async () => {
    delete process.env.PROMPTS_TEXT_GATE;
    const before = JSON.stringify(cachedSections);
    const res = fakeRes();
    const all = await controller.getAllSections(anon, res as never);
    expect(all.sections).toBe(cachedSections);
    expect(JSON.stringify(all)).toBe(JSON.stringify({ sections: JSON.parse(before) }));
    expect(await controller.getSectionBySlug('secao-um', anon, res as never)).toBe(cachedSections[0]);
    expect(await controller.searchPrompts('x', anon, res as never)).toBe(cachedSearch);
    expect(service.searchPrompts).toHaveBeenLastCalledWith('x', { titleOnly: false });
    expect(res.headers.size).toBe(0);

    process.env.PROMPTS_TEXT_GATE = 'true'; // qualquer valor que não seja "on" = desligado
    expect((await controller.getAllSections(anon, res as never)).sections).toBe(cachedSections);
  });

  it('ligado + anônimo: lista, seção por slug e busca mascaradas; cabeçalhos privados', async () => {
    process.env.PROMPTS_TEXT_GATE = 'on';
    const res = fakeRes();
    const all = await controller.getAllSections(anon, res as never);
    expect(flat(all.sections[0]).map((p) => p.locked)).toEqual([false, false, false, true, true]);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('vary')).toBe('Authorization');

    const bySlug = await controller.getSectionBySlug('secao-um', anon, fakeRes() as never);
    expect(flat(bySlug).map((p) => p.locked)).toEqual([false, false, false, true, true]);

    const found = (await controller.searchPrompts('x', anon, fakeRes() as never)) as Array<PromptTemplateDto & { locked?: boolean }>;
    expect(found.every((p) => p.locked === true)).toBe(true);
    // a busca do anônimo olha só o título: não revela se o texto escondido contém o termo
    expect(service.searchPrompts).toHaveBeenLastCalledWith('x', { titleOnly: true });
  });

  it('ligado + N por env', async () => {
    process.env.PROMPTS_TEXT_GATE = 'on';
    process.env.PROMPTS_ANON_FULL_PER_SECTION = '1';
    const all = await controller.getAllSections(anon, fakeRes() as never);
    expect(flat(all.sections[0]).map((p) => p.locked)).toEqual([false, true, true, true, true]);
  });

  it('ligado + logado (qualquer plano): texto inteiro, sem locked, e o cache não foi mexido pelo anônimo', async () => {
    process.env.PROMPTS_TEXT_GATE = 'on';
    await controller.getAllSections(anon, fakeRes() as never);
    const res = fakeRes();
    const all = await controller.getAllSections(logged, res as never);
    expect(all.sections).toBe(cachedSections);
    expect(flat(all.sections[0]).every((p) => p.locked === undefined && p.prompt.startsWith(LONG))).toBe(true);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await controller.searchPrompts('x', logged, fakeRes() as never)).toBe(cachedSearch);
    expect(service.searchPrompts).toHaveBeenLastCalledWith('x', { titleOnly: false });
  });
});

describe('PromptsService.searchPrompts · onde procura', () => {
  const whereOf = async (options?: { titleOnly?: boolean }) => {
    const findMany = jest.fn(async () => []);
    const service = new PromptsServiceImpl({ promptTemplate: { findMany } } as never);
    await service.searchPrompts('lingerie', options);
    const calls = findMany.mock.calls as unknown as Array<[{ where: { OR: unknown[] } }]>;
    return calls[0][0].where;
  };

  it('padrão (logado ou gate desligado): título e texto', async () => {
    expect((await whereOf()).OR).toEqual([
      { title: { contains: 'lingerie', mode: 'insensitive' } },
      { prompt: { contains: 'lingerie', mode: 'insensitive' } },
    ]);
  });

  it('titleOnly (anônimo com o gate): só o título', async () => {
    expect((await whereOf({ titleOnly: true })).OR).toEqual([
      { title: { contains: 'lingerie', mode: 'insensitive' } },
    ]);
  });
});
