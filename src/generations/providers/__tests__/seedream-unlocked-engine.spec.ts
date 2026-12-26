import { ConfigService } from '@nestjs/config';
import { QUALITY_EDIT_PROMPT } from '../../quality-edit';
import {
  SeedreamProvider,
  isUnlockedEngineSwapContext,
} from '../seedream.provider';
import { UploadsService } from '../../../uploads/uploads.service';
import { ContentSafetyError } from '../../errors/content-safety.error';
import { ADULT_ANCHOR, adultSafePrompt } from '../../../content-safety/adult-anchor';

type FetchCall = { url: string; init?: RequestInit };
type KieOutcome =
  'success' | 'fail-430' | 'fail-minor' | 'fail-500' | 'generating';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function imageResponse(): Response {
  return new Response(Buffer.from([0xff, 0xd8, 0xff]), {
    status: 200,
    headers: { 'content-type': 'image/jpeg' },
  });
}

function buildProvider(env: Record<string, string>) {
  const config = {
    get: (key: string, fallback?: string) => env[key] ?? fallback,
  } as unknown as ConfigService;
  const uploads = {
    uploadBuffer: jest.fn((_buffer: Buffer, folder: string, name: string) =>
      Promise.resolve(`https://cdn.test/${folder}/${name}`),
    ),
  } as unknown as UploadsService;
  return new SeedreamProvider(config, uploads);
}

const KIE_ENV = {
  NANO_BANANA_API_KEY: 'kie-key',
  NANO_BANANA_BASE_URL: 'https://kie.test',
};

const LITE_ALL = {
  ...KIE_ENV,
  UNLOCKED_ENGINE: 'lite',
  UNLOCKED_ENGINE_CANARY_PCT: '100',
};

const BASE_INPUT = {
  prompt: 'adult woman, 30 years old',
  resolution: 'RES_2K',
  aspectRatio: '3:4',
  skipSafetyWrapper: true,
};

const eligible = (id: string, user: string) => ({
  ...BASE_INPUT,
  id,
  engineSwapEligible: true,
  canaryKey: user,
});

describe('SeedreamProvider · motor do Unlocked (UNLOCKED_ENGINE)', () => {
  let calls: FetchCall[];
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    calls = [];
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  });

  afterEach(() => {
    fetchMock?.mockRestore();
    jest.useRealTimers();
  });

  function mockFetch(handler: (url: string, init?: RequestInit) => Response) {
    fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        calls.push({ url, init });
        return Promise.resolve(handler(url, init));
      });
  }

  async function run<T>(promise: Promise<T>): Promise<T> {
    let outcome: { ok: true; value: T } | { ok: false; error: unknown } | null =
      null;
    promise.then(
      (value) => {
        outcome = { ok: true, value };
      },
      (error: unknown) => {
        outcome = { ok: false, error };
      },
    );
    for (let i = 0; i < 200 && !outcome; i++)
      await jest.advanceTimersByTimeAsync(5_000);
    const settled = outcome as
      { ok: true; value: T } | { ok: false; error: unknown } | null;
    if (!settled) throw new Error('a geração não terminou no tempo simulado');
    if (!settled.ok) throw settled.error;
    return settled.value;
  }

  const created = () =>
    calls
      .filter((call) => call.url.endsWith('/api/v1/jobs/createTask'))
      .map(
        (call) =>
          JSON.parse(call.init?.body as string) as {
            model: string;
            input: Record<string, unknown>;
          },
      );
  const createdModels = () => created().map((body) => body.model);

  /** KIE fake: cada tarefa criada responde com o estado que `outcomeFor(model)` mandar. */
  function mockKie(outcomeFor: (model: string) => KieOutcome) {
    const taskModel = new Map<string, string>();
    let next = 0;
    mockFetch((url, init) => {
      if (url.endsWith('/api/v1/jobs/createTask')) {
        const body = JSON.parse(init?.body as string) as { model: string };
        const taskId = `task-${++next}`;
        taskModel.set(taskId, body.model);
        return jsonResponse({ code: 200, msg: 'ok', data: { taskId } });
      }
      if (url.includes('/api/v1/jobs/recordInfo?taskId=')) {
        const taskId = url.split('taskId=')[1];
        const model = taskModel.get(taskId) ?? '';
        const outcome = outcomeFor(model);
        if (outcome === 'generating')
          return jsonResponse({
            code: 200,
            msg: 'ok',
            data: { taskId, model, state: 'generating' },
          });
        if (outcome === 'success')
          return jsonResponse({
            code: 200,
            msg: 'ok',
            data: {
              taskId,
              model,
              state: 'success',
              resultJson: JSON.stringify({
                resultUrls: [`https://kie.test/${taskId}.jpg`],
              }),
            },
          });
        const failMsg =
          outcome === 'fail-minor'
            ? 'The content may involve a minor (child safety)'
            : outcome === 'fail-430'
              ? 'content policy violation'
              : 'internal error';
        const failCode = outcome === 'fail-500' ? '500' : '430';
        return jsonResponse({
          code: 200,
          msg: 'ok',
          data: { taskId, model, state: 'fail', failCode, failMsg },
        });
      }
      if (url.startsWith('https://kie.test/task-')) return imageResponse();
      throw new Error(`url inesperada ${url}`);
    });
  }

  it('sem a env, nada muda: Pro com o mesmo payload de antes', async () => {
    mockKie(() => 'success');
    const provider = buildProvider(KIE_ENV);

    const result = await run(provider.generateImage(eligible('g1', 'u1')));

    expect(result.engine).toBe('pro');
    expect(created()).toEqual([
      {
        model: 'seedream/5-pro-text-to-image',
        input: expect.objectContaining({
          aspect_ratio: '3:4',
          quality: 'high',
          output_format: 'jpeg',
          nsfw_checker: false,
        }) as unknown,
      },
    ]);
  });

  it('só UNLOCKED_ENGINE=lite, sem o canário dito por extenso, não manda ninguém ao Lite', () => {
    const provider = buildProvider({ ...KIE_ENV, UNLOCKED_ENGINE: 'lite' });
    expect(provider.pickEngine(eligible('g', 'u'))).toBe('pro');
  });

  it('com o canário em 100%, o Unlocked vai ao Lite em 2K (basic) e em JPEG', async () => {
    mockKie(() => 'success');
    const provider = buildProvider(LITE_ALL);

    const result = await run(
      provider.generateImage({
        ...eligible('g2', 'u2'),
        imageUrls: ['https://cdn.test/in.jpg'],
      }),
    );

    expect(result).toEqual({
      outputUrls: ['https://cdn.test/generations/g2/output_0.jpg'],
      modelUsed: 'sem-censura',
      engine: 'lite',
    });
    const [sent] = created();
    expect(sent.model).toBe('seedream/5-lite-image-to-image');
    expect(sent.input).toMatchObject({
      quality: 'basic',
      output_format: 'jpeg',
      nsfw_checker: false,
      image_urls: ['https://cdn.test/in.jpg'],
    });
  });

  describe('clothedOnly (pedido com `clothed_only`)', () => {
    const clothed = (id: string, prompt: string) => ({
      ...eligible(id, 'u2'),
      prompt,
      imageUrls: ['https://cdn.test/in.jpg'],
      clothedOnly: true,
    });

    it('vence o skipSafetyWrapper: fica no Pro, manda vestir, mantém a âncora de adulto e liga o filtro da kie', async () => {
      mockKie(() => 'success');
      const provider = buildProvider({ ...LITE_ALL, ULTRA_REALISM_PROMPTS: 'on' });

      const result = await run(provider.generateImage(clothed('g20', 'novinha de biquini na praia')));

      expect(result.engine).toBe('pro');
      const [sent] = created();
      expect(sent.model).toBe('seedream/5-pro-image-to-image');
      expect(sent.input.nsfw_checker).toBe(true);
      const prompt = String(sent.input.prompt);
      expect(prompt).toContain('Every person stays dressed');
      expect(prompt).toContain(adultSafePrompt('novinha de biquini na praia'));
      expect(prompt).not.toContain('novinha');
    });

    it('texto no teto de 5.000: corta o pedido, nunca as duas instruções', async () => {
      mockKie(() => 'success');
      const provider = buildProvider(KIE_ENV);

      await run(provider.generateImage(clothed('g21', 'praia '.repeat(1_500))));

      const prompt = String(created()[0].input.prompt);
      expect(prompt.length).toBeLessThanOrEqual(5_000);
      expect(prompt.endsWith('covered by opaque fabric.')).toBe(true);
    });

    it('a reserva por falha técnica leva as mesmas regras', async () => {
      mockKie((model) => (model.includes('5-pro') ? 'fail-500' : 'success'));
      const provider = buildProvider(LITE_ALL);

      await run(provider.generateImage(clothed('g22', 'sorrindo na praia')));

      const sent = created();
      expect(sent).toHaveLength(2);
      for (const body of sent) {
        expect(body.input.nsfw_checker).toBe(true);
        expect(String(body.input.prompt)).toContain('Every person stays dressed');
      }
    });

    it('recusa do filtro é terminal: não vai à reserva', async () => {
      mockKie(() => 'fail-430');
      const provider = buildProvider(LITE_ALL);

      await expect(
        run(provider.generateImage(clothed('g23', 'na praia'))),
      ).rejects.toBeInstanceOf(ContentSafetyError);
      expect(created()).toHaveLength(1);
    });
  });

  it('chamada sem engineSwapEligible (troca de rosto, Undress) fica no Pro mesmo com a env', async () => {
    mockKie(() => 'success');
    const provider = buildProvider(LITE_ALL);

    const result = await run(
      provider.generateImage({
        ...BASE_INPUT,
        id: 'g3',
        modelUsedTag: 'deepdeep',
      }),
    );

    expect(result.engine).toBe('pro');
    expect(createdModels()).toEqual(['seedream/5-pro-text-to-image']);
  });

  it('recusa de conteúdo do Lite (430 comum) é terminal, como no Pro: o Pro não vira segunda opinião', async () => {
    mockKie((model) => (model.includes('5-lite') ? 'fail-430' : 'success'));
    const provider = buildProvider(LITE_ALL);

    await expect(
      run(provider.generateImage(eligible('g4', 'u4'))),
    ).rejects.toBeInstanceOf(ContentSafetyError);
    expect(createdModels()).toEqual(['seedream/5-lite-text-to-image']);
  });

  it('falha técnica no Lite refaz no Pro', async () => {
    mockKie((model) => (model.includes('5-lite') ? 'fail-500' : 'success'));
    const provider = buildProvider(LITE_ALL);

    const result = await run(provider.generateImage(eligible('g5', 'u5')));

    expect(result.engine).toBe('pro');
    expect(createdModels()).toEqual([
      'seedream/5-lite-text-to-image',
      'seedream/5-pro-text-to-image',
    ]);
  });

  it('recusa por MENOR no Lite é terminal: não refaz no Pro', async () => {
    mockKie(() => 'fail-minor');
    const provider = buildProvider(LITE_ALL);

    await expect(
      run(provider.generateImage(eligible('g6', 'u6'))),
    ).rejects.toBeInstanceOf(ContentSafetyError);
    expect(createdModels()).toEqual(['seedream/5-lite-text-to-image']);
  });

  it('início recusado no Lite com texto de menor (createTask) não refaz no Pro', async () => {
    mockFetch((url) => {
      if (url.endsWith('/api/v1/jobs/createTask'))
        return jsonResponse({
          code: 400,
          msg: 'request rejected: depicts a minor',
          data: null,
        });
      throw new Error(`url inesperada ${url}`);
    });
    const provider = buildProvider(LITE_ALL);

    await expect(
      run(provider.generateImage(eligible('g7', 'u7'))),
    ).rejects.toThrow();
    expect(createdModels()).toEqual(['seedream/5-lite-text-to-image']);
  });

  it('Lite que não termina em ~3 min cede ao Pro (espera curta, cabe no prazo do cron)', async () => {
    mockKie((model) => (model.includes('5-lite') ? 'generating' : 'success'));
    const provider = buildProvider(LITE_ALL);

    const result = await run(provider.generateImage(eligible('g8', 'u8')));

    expect(result.engine).toBe('pro');
    const litePolls = calls.filter((call) =>
      call.url.endsWith('taskId=task-1'),
    ).length;
    expect(litePolls).toBeLessThanOrEqual(45);
  });

  it('canário: 0% = ninguém no Lite; 100% = todos; o mesmo usuário cai sempre no mesmo motor', () => {
    const at = (pct: string) =>
      buildProvider({
        ...KIE_ENV,
        UNLOCKED_ENGINE: 'lite',
        UNLOCKED_ENGINE_CANARY_PCT: pct,
      });
    const none = at('0');
    const all = at('100');
    const ten = at('10');
    const users = Array.from({ length: 2000 }, (_, i) => `user-${i}`);

    expect(users.every((u) => none.pickEngine(eligible(u, u)) === 'pro')).toBe(
      true,
    );
    expect(users.every((u) => all.pickEngine(eligible(u, u)) === 'lite')).toBe(
      true,
    );
    const inLite = users.filter(
      (u) => ten.pickEngine(eligible(u, u)) === 'lite',
    ).length;
    expect(inLite).toBeGreaterThan(120);
    expect(inLite).toBeLessThan(280);
    // estável: outra geração da mesma pessoa cai no mesmo motor
    for (const u of users.slice(0, 50)) {
      expect(ten.pickEngine(eligible('outra-geracao', u))).toBe(
        ten.pickEngine(eligible(u, u)),
      );
    }
  });

  it.each(['', '   ', 'abc', '10%', '0.5', '-5', '0x10'])(
    'canário %p (vazio ou inválido) = ninguém no Lite',
    (pct) => {
      const provider = buildProvider({
        ...KIE_ENV,
        UNLOCKED_ENGINE: 'lite',
        UNLOCKED_ENGINE_CANARY_PCT: pct,
      });
      const users = Array.from({ length: 300 }, (_, i) => `u-${i}`);
      expect(
        users.every((u) => provider.pickEngine(eligible('g', u)) === 'pro'),
      ).toBe(true);
    },
  );

  it('canário acima de 100 vale 100; " LITE " com espaço e maiúscula liga', () => {
    const provider = buildProvider({
      ...KIE_ENV,
      UNLOCKED_ENGINE: ' LITE ',
      UNLOCKED_ENGINE_CANARY_PCT: '150',
    });
    expect(provider.pickEngine(eligible('g', 'u'))).toBe('lite');
  });

  it('UNLOCKED_ENGINE_SCOPE=i2i: edição com foto vai ao Lite, só texto fica no Pro', () => {
    const provider = buildProvider({
      ...LITE_ALL,
      UNLOCKED_ENGINE_SCOPE: 'i2i',
    });
    expect(provider.pickEngine(eligible('g', 'u'))).toBe('pro');
    expect(provider.pickEngine({ ...eligible('g', 'u'), imageUrls: [] })).toBe(
      'pro',
    );
    expect(
      provider.pickEngine({
        ...eligible('g', 'u'),
        imageUrls: ['https://cdn.test/in.jpg'],
      }),
    ).toBe('lite');
  });

  it('sem UNLOCKED_ENGINE_SCOPE (ou valor desconhecido) vale para tudo, como no PR #43', () => {
    for (const scope of [undefined, '', 'qualquer']) {
      const provider = buildProvider(
        scope === undefined
          ? LITE_ALL
          : { ...LITE_ALL, UNLOCKED_ENGINE_SCOPE: scope },
      );
      expect(provider.pickEngine(eligible('g', 'u'))).toBe('lite');
    }
  });

  describe('Seedream 5.5 no só-texto (UNLOCKED_ENGINE_T2I=s55)', () => {
    const S55 = {
      ...KIE_ENV,
      UNLOCKED_ENGINE: 'lite',
      UNLOCKED_ENGINE_SCOPE: 'i2i',
      UNLOCKED_ENGINE_T2I: 's55',
      UNLOCKED_ENGINE_CANARY_PCT: '100',
    };

    it('só texto vai ao 5.5 com size 2K (sem quality); edição com foto segue no Lite', async () => {
      mockKie(() => 'success');
      const provider = buildProvider(S55);

      const text = await run(provider.generateImage(eligible('t1', 'u1')));
      const edit = await run(
        provider.generateImage({
          ...eligible('t2', 'u1'),
          imageUrls: ['https://cdn.test/in.jpg'],
        }),
      );

      expect(text.engine).toBe('s55');
      expect(edit.engine).toBe('lite');
      const [sentText, sentEdit] = created();
      expect(sentText.model).toBe('seedream/5-5-text-to-image');
      expect(sentText.input).toMatchObject({
        size: '2K',
        output_format: 'jpeg',
        nsfw_checker: false,
      });
      expect(sentText.input).not.toHaveProperty('quality');
      expect(sentText.input).not.toHaveProperty('image_urls');
      expect(sentEdit.model).toBe('seedream/5-lite-image-to-image');
    });

    it('sem UNLOCKED_ENGINE_T2I o só texto segue no Pro (o que está no ar hoje)', () => {
      const provider = buildProvider({ ...S55, UNLOCKED_ENGINE_T2I: '' });
      expect(provider.pickEngine(eligible('g', 'u'))).toBe('pro');
    });

    it('o 5.5 respeita o canário e o engineSwapEligible', () => {
      const off = buildProvider({ ...S55, UNLOCKED_ENGINE_CANARY_PCT: '0' });
      expect(off.pickEngine(eligible('g', 'u'))).toBe('pro');
      const on = buildProvider(S55);
      expect(on.pickEngine({ ...BASE_INPUT, id: 'g' })).toBe('pro');
    });

    it('falha técnica no 5.5 refaz no Pro; recusa de conteúdo é terminal', async () => {
      mockKie((model) => (model.includes('5-5') ? 'fail-500' : 'success'));
      const tech = await run(
        buildProvider(S55).generateImage(eligible('t3', 'u3')),
      );
      expect(tech.engine).toBe('pro');
      expect(createdModels()).toEqual([
        'seedream/5-5-text-to-image',
        'seedream/5-pro-text-to-image',
      ]);

      fetchMock.mockRestore();
      calls = [];
      mockKie((model) => (model.includes('5-5') ? 'fail-430' : 'success'));
      await expect(
        run(buildProvider(S55).generateImage(eligible('t4', 'u4'))),
      ).rejects.toBeInstanceOf(ContentSafetyError);
      expect(createdModels()).toEqual(['seedream/5-5-text-to-image']);
    });
  });

  describe('Seedream 5.5 na edição com foto (UNLOCKED_ENGINE_I2I_S55_PCT)', () => {
    const EDIT_S55 = { ...KIE_ENV, UNLOCKED_ENGINE_I2I_S55_PCT: '100' };
    const withPhotos = (id: string, user: string, n = 1) => ({
      ...eligible(id, user),
      imageUrls: Array.from(
        { length: n },
        (_, i) => `https://cdn.test/in${i}.jpg`,
      ),
    });

    it('edição com foto vai ao 5.5 image-to-image com size 2K; só texto segue no Pro', async () => {
      mockKie(() => 'success');
      const provider = buildProvider(EDIT_S55);

      const edit = await run(provider.generateImage(withPhotos('e1', 'u1')));
      const text = await run(provider.generateImage(eligible('e2', 'u1')));

      expect(edit.engine).toBe('s55');
      expect(text.engine).toBe('pro');
      const [sentEdit, sentText] = created();
      expect(sentEdit.model).toBe('seedream/5-5-image-to-image');
      expect(sentEdit.input).toMatchObject({
        size: '2K',
        output_format: 'jpeg',
        nsfw_checker: false,
        image_urls: ['https://cdn.test/in0.jpg'],
      });
      expect(sentEdit.input).not.toHaveProperty('quality');
      expect(sentText.model).toBe('seedream/5-pro-text-to-image');
    });

    it('com mais de 5 fotos fica no Pro (o 5.5 cobra por foto e passaria do Pro)', () => {
      const provider = buildProvider(EDIT_S55);
      expect(provider.pickEngine(withPhotos('g', 'u', 5))).toBe('s55');
      expect(provider.pickEngine(withPhotos('g', 'u', 6))).toBe('pro');
    });

    it('vazio, inválido ou 0 = ninguém; respeita o engineSwapEligible', () => {
      for (const pct of ['', '0', 'abc', '-5']) {
        const provider = buildProvider({
          ...KIE_ENV,
          UNLOCKED_ENGINE_I2I_S55_PCT: pct,
        });
        expect(provider.pickEngine(withPhotos('g', 'u'))).toBe('pro');
      }
      const on = buildProvider(EDIT_S55);
      expect(
        on.pickEngine({
          ...BASE_INPUT,
          id: 'g',
          imageUrls: ['https://cdn.test/a.jpg'],
        }),
      ).toBe('pro');
    });

    it('canário parcial é estável por pessoa e não depende do canário do Lite', () => {
      const provider = buildProvider({
        ...KIE_ENV,
        UNLOCKED_ENGINE_I2I_S55_PCT: '50',
        UNLOCKED_ENGINE_CANARY_PCT: '0',
      });
      const users = Array.from({ length: 200 }, (_, i) => `user-${i}`);
      const picks = users.map((u) => provider.pickEngine(withPhotos('g', u)));
      const s55 = picks.filter((p) => p === 's55').length;
      expect(s55).toBeGreaterThan(60);
      expect(s55).toBeLessThan(140);
      users.forEach((u, i) =>
        expect(provider.pickEngine(withPhotos('outra', u))).toBe(picks[i]),
      );
    });

    it('falha técnica no 5.5 refaz no Pro image-to-image; recusa é terminal', async () => {
      mockKie((model) => (model.includes('5-5') ? 'fail-500' : 'success'));
      const tech = await run(
        buildProvider(EDIT_S55).generateImage(withPhotos('e3', 'u3')),
      );
      expect(tech.engine).toBe('pro');
      expect(createdModels()).toEqual([
        'seedream/5-5-image-to-image',
        'seedream/5-pro-image-to-image',
      ]);

      fetchMock.mockRestore();
      calls = [];
      mockKie((model) => (model.includes('5-5') ? 'fail-430' : 'success'));
      await expect(
        run(buildProvider(EDIT_S55).generateImage(withPhotos('e4', 'u4'))),
      ).rejects.toBeInstanceOf(ContentSafetyError);
      expect(createdModels()).toEqual(['seedream/5-5-image-to-image']);
    });
  });

  describe('Seedream 5 Flash na edição com foto (UNLOCKED_ENGINE_I2I_FLASH_PCT)', () => {
    const EDIT_FLASH = { ...KIE_ENV, UNLOCKED_ENGINE_I2I_FLASH_PCT: '100' };
    const withPhotos = (id: string, user: string, n = 1) => ({
      ...eligible(id, user),
      imageUrls: Array.from(
        { length: n },
        (_, i) => `https://cdn.test/in${i}.jpg`,
      ),
    });

    it('edição com foto vai ao Flash image-to-image com size 2K, mesmo pedida em 1K; só texto segue no Pro', async () => {
      mockKie(() => 'success');
      const provider = buildProvider(EDIT_FLASH);

      const edit = await run(
        provider.generateImage({
          ...withPhotos('f1', 'u1'),
          resolution: 'RES_1K',
        }),
      );
      const text = await run(provider.generateImage(eligible('f2', 'u1')));

      expect(edit.engine).toBe('flash');
      expect(text.engine).toBe('pro');
      const [sentEdit, sentText] = created();
      expect(sentEdit.model).toBe('seedream/5-flash-image-to-image');
      expect(sentEdit.input).toMatchObject({
        size: '2K',
        output_format: 'jpeg',
        nsfw_checker: false,
        image_urls: ['https://cdn.test/in0.jpg'],
      });
      expect(sentEdit.input).not.toHaveProperty('quality');
      expect(sentText.model).toBe('seedream/5-pro-text-to-image');
    });

    it('a âncora de adulto vai no prompt do Flash igual ao do Pro', async () => {
      mockKie(() => 'success');
      const input = withPhotos('f3', 'u1');
      await run(buildProvider(EDIT_FLASH).generateImage(input));
      await run(buildProvider(KIE_ENV).generateImage(input));
      const [flash, pro] = created();
      expect(flash.model).toBe('seedream/5-flash-image-to-image');
      expect(pro.model).toBe('seedream/5-pro-image-to-image');
      expect(flash.input.prompt).toBe(pro.input.prompt);
    });

    it('sem a env (ou vazia, inválida, 0) = ninguém no Flash; respeita o engineSwapEligible', () => {
      expect(buildProvider(KIE_ENV).pickEngine(withPhotos('g', 'u'))).toBe(
        'pro',
      );
      for (const pct of ['', '0', 'abc', '-5']) {
        const provider = buildProvider({
          ...KIE_ENV,
          UNLOCKED_ENGINE_I2I_FLASH_PCT: pct,
        });
        expect(provider.pickEngine(withPhotos('g', 'u'))).toBe('pro');
      }
      expect(
        buildProvider(EDIT_FLASH).pickEngine({
          ...BASE_INPUT,
          id: 'g',
          imageUrls: ['https://cdn.test/a.jpg'],
        }),
      ).toBe('pro');
    });

    it('até 10 fotos (teto da kie); com mais fica no Pro', () => {
      const provider = buildProvider(EDIT_FLASH);
      expect(provider.pickEngine(withPhotos('g', 'u', 10))).toBe('flash');
      expect(provider.pickEngine(withPhotos('g', 'u', 11))).toBe('pro');
    });

    it('com os dois canários ligados o Flash ganha do 5.5', () => {
      const provider = buildProvider({
        ...EDIT_FLASH,
        UNLOCKED_ENGINE_I2I_S55_PCT: '100',
      });
      expect(provider.pickEngine(withPhotos('g', 'u'))).toBe('flash');
    });

    it('canário de 10% é estável por pessoa e pega perto de 10%', () => {
      const provider = buildProvider({
        ...KIE_ENV,
        UNLOCKED_ENGINE_I2I_FLASH_PCT: '10',
      });
      const users = Array.from({ length: 1000 }, (_, i) => `user-${i}`);
      const picks = users.map((u) => provider.pickEngine(withPhotos('g', u)));
      const flash = picks.filter((p) => p === 'flash').length;
      expect(flash).toBeGreaterThan(60);
      expect(flash).toBeLessThan(140);
      users.forEach((u, i) =>
        expect(provider.pickEngine(withPhotos('outra', u))).toBe(picks[i]),
      );
    });

    it('falha técnica no Flash refaz no Pro image-to-image; recusa é terminal', async () => {
      mockKie((model) => (model.includes('5-flash') ? 'fail-500' : 'success'));
      const tech = await run(
        buildProvider(EDIT_FLASH).generateImage(withPhotos('f4', 'u3')),
      );
      expect(tech.engine).toBe('pro');
      expect(createdModels()).toEqual([
        'seedream/5-flash-image-to-image',
        'seedream/5-pro-image-to-image',
      ]);

      for (const refusal of ['fail-430', 'fail-minor'] as const) {
        fetchMock.mockRestore();
        calls = [];
        mockKie((model) => (model.includes('5-flash') ? refusal : 'success'));
        await expect(
          run(
            buildProvider(EDIT_FLASH).generateImage(
              withPhotos(`f5-${refusal}`, 'u4'),
            ),
          ),
        ).rejects.toBeInstanceOf(Error);
        expect(createdModels()).toEqual(['seedream/5-flash-image-to-image']);
      }
    });
  });

  describe('reserva na própria kie (TKT-310)', () => {
    const PRO_T2I = 'seedream/5-pro-text-to-image';
    const PRO_I2I = 'seedream/5-pro-image-to-image';
    const isPro = (model: string) => model.includes('5-pro');
    const withPhoto = (id: string) => ({
      ...eligible(id, 'u'),
      imageUrls: ['https://cdn.test/in.jpg'],
    });

    it('falha técnica do Pro no só-texto refaz no 5.5', async () => {
      mockKie((model) => (isPro(model) ? 'fail-500' : 'success'));
      const result = await run(
        buildProvider(KIE_ENV).generateImage(eligible('k1', 'u')),
      );
      expect(result.engine).toBe('s55');
      expect(result.modelUsed).toBe('sem-censura');
      expect(createdModels()).toEqual([PRO_T2I, 'seedream/5-5-text-to-image']);
    });

    it('falha técnica do Pro na edição com foto refaz no Lite com as mesmas fotos', async () => {
      mockKie((model) => (isPro(model) ? 'fail-500' : 'success'));
      const result = await run(
        buildProvider(KIE_ENV).generateImage(withPhoto('k2')),
      );
      expect(result.engine).toBe('lite');
      const [, reserve] = created();
      expect(createdModels()).toEqual([
        PRO_I2I,
        'seedream/5-lite-image-to-image',
      ]);
      expect(reserve.input).toMatchObject({
        image_urls: ['https://cdn.test/in.jpg'],
        nsfw_checker: false,
      });
    });

    it('Pro que não termina em 5 min cede à reserva (antes ia até o cron, ~28 min)', async () => {
      mockKie((model) => (isPro(model) ? 'generating' : 'success'));
      const started = Date.now();
      const result = await run(
        buildProvider(KIE_ENV).generateImage(eligible('k3', 'u')),
      );
      expect(result.engine).toBe('s55');
      const proPolls = calls.filter((call) =>
        call.url.endsWith('taskId=task-1'),
      ).length;
      expect(proPolls).toBeLessThanOrEqual(76);
      expect(Date.now() - started).toBeLessThan(10 * 60_000);
    });

    it('recusa de conteúdo do Pro é terminal: sem reserva', async () => {
      mockKie((model) => (isPro(model) ? 'fail-430' : 'success'));
      await expect(
        run(buildProvider(KIE_ENV).generateImage(eligible('k4', 'u'))),
      ).rejects.toBeInstanceOf(ContentSafetyError);
      expect(createdModels()).toEqual([PRO_T2I]);
    });

    it('início do Pro recusado com texto de menor não vai à reserva', async () => {
      mockFetch((url) => {
        if (url.endsWith('/api/v1/jobs/createTask'))
          return jsonResponse({
            code: 400,
            msg: 'request rejected: depicts a minor',
            data: null,
          });
        throw new Error(`url inesperada ${url}`);
      });
      await expect(
        run(buildProvider(KIE_ENV).generateImage(eligible('k5', 'u'))),
      ).rejects.toThrow();
      expect(createdModels()).toEqual([PRO_T2I]);
    });

    it('kie sem aceitar o Pro (5xx) vai à reserva da kie e NUNCA à WaveSpeed, mesmo com a env antiga ligada', async () => {
      let proStarts = 0;
      mockFetch((url, init) => {
        if (url.endsWith('/api/v1/jobs/createTask')) {
          const body = JSON.parse(init?.body as string) as { model: string };
          if (isPro(body.model)) {
            proStarts++;
            return new Response('upstream down', { status: 503 });
          }
          return jsonResponse({ code: 200, msg: 'ok', data: { taskId: 'r1' } });
        }
        if (url.endsWith('recordInfo?taskId=r1'))
          return jsonResponse({
            code: 200,
            msg: 'ok',
            data: {
              taskId: 'r1',
              model: 'seedream/5-5-text-to-image',
              state: 'success',
              resultJson: JSON.stringify({
                resultUrls: ['https://kie.test/task-r1.jpg'],
              }),
            },
          });
        if (url.startsWith('https://kie.test/task-')) return imageResponse();
        throw new Error(`url inesperada ${url}`);
      });
      const provider = buildProvider({
        ...KIE_ENV,
        UNLOCKED_WAVESPEED_FALLBACK: 'true',
        WAVESPEED_API_KEY: 'ws-key',
      });

      const result = await run(provider.generateImage(eligible('k6', 'u')));

      expect(result.engine).toBe('s55');
      expect(proStarts).toBe(2); // createTask tenta 2× em 5xx
      expect(calls.some((call) => call.url.includes('wavespeed'))).toBe(false);
    });

    it('se a reserva também falhar por motivo técnico, sobe o erro do principal', async () => {
      mockKie((model) => (isPro(model) ? 'fail-500' : 'generating'));
      await expect(
        run(buildProvider(KIE_ENV).generateImage(eligible('k7', 'u'))),
      ).rejects.toThrow('Não foi possível gerar a imagem. Tente novamente.');
      expect(createdModels()).toEqual([PRO_T2I, 'seedream/5-5-text-to-image']);
    });

    it('recusa de conteúdo na reserva é o motivo que sobe', async () => {
      mockKie((model) => (isPro(model) ? 'fail-500' : 'fail-minor'));
      await expect(
        run(buildProvider(KIE_ENV).generateImage(eligible('k8', 'u'))),
      ).rejects.toBeInstanceOf(ContentSafetyError);
    });

    it('troca de rosto / Undress (fora do canário) também ganham a reserva, com a própria tag', async () => {
      mockKie((model) => (isPro(model) ? 'fail-500' : 'success'));
      const result = await run(
        buildProvider(KIE_ENV).generateImage({
          ...BASE_INPUT,
          id: 'k9',
          modelUsedTag: 'deepdeep',
          imageUrls: ['https://cdn.test/in.jpg'],
        }),
      );
      expect(result).toMatchObject({ modelUsed: 'deepdeep', engine: 'lite' });
    });
  });

  it('ULTRA_REALISM_PROMPTS=on: Unlocked fotográfico ganha o bloco no fim, estilizado não, e o teto se mantém', async () => {
    mockKie(() => 'success');
    const provider = buildProvider({ ...KIE_ENV, ULTRA_REALISM_PROMPTS: 'on' });
    await run(provider.generateImage({ ...eligible('r1', 'u1') }));
    await run(
      provider.generateImage({
        ...eligible('r2', 'u1'),
        prompt: 'anime adult woman, 25, bedroom',
      }),
    );
    await run(
      provider.generateImage({
        ...eligible('r3', 'u1'),
        prompt: 'x '.repeat(4000),
      }),
    );
    const [photo, anime, longo] = created().map((b) => String(b.input.prompt));
    expect(photo).toMatch(
      /Ultra-realistic photo, visible skin pores[^]*no plastic skin.$/,
    );
    expect(anime).not.toContain('Ultra-realistic photo');
    expect(longo.length).toBeLessThanOrEqual(5000);
    expect(longo).toContain('Ultra-realistic photo, visible skin pores');
  });

  it('sem ULTRA_REALISM_PROMPTS o prompt do Unlocked não ganha o bloco', async () => {
    mockKie(() => 'success');
    const provider = buildProvider(KIE_ENV);
    await run(provider.generateImage(eligible('r4', 'u1')));
    expect(String(created()[0].input.prompt)).not.toContain(
      'Ultra-realistic photo',
    );
  });

  describe('pedido só de qualidade numa foto (TKT-373)', () => {
    // foto retrato 600×800 (3:4): o seletor da tela mandava 9:16 e o modelo esticava. A leitura da foto é simulada
    // (o sharp de verdade roda fora do relógio falso e empurrava o s55 para a reserva).
    let aspectSpy: jest.SpyInstance;
    beforeEach(() => {
      aspectSpy = jest
        .spyOn(SeedreamProvider.prototype as any, 'readImageAspect')
        .mockResolvedValue(600 / 800);
    });
    afterEach(() => aspectSpy.mockRestore());

    function mockKieWithPhoto() {
      let next = 0;
      mockFetch((url) => {
        if (url.endsWith('/api/v1/jobs/createTask'))
          return jsonResponse({
            code: 200,
            msg: 'ok',
            data: { taskId: `task-${++next}` },
          });
        if (url.includes('/api/v1/jobs/recordInfo?taskId=')) {
          const taskId = url.split('taskId=')[1];
          return jsonResponse({
            code: 200,
            msg: 'ok',
            data: {
              taskId,
              state: 'success',
              resultJson: JSON.stringify({
                resultUrls: [`https://kie.test/${taskId}.jpg`],
              }),
            },
          });
        }
        if (url.startsWith('https://kie.test/task-')) return imageResponse();
        throw new Error(`url inesperada ${url}`);
      });
    }

    const photoInput = (id: string, prompt: string) => ({
      ...eligible(id, 'u1'),
      prompt,
      aspectRatio: '9:16',
      imageUrls: ['https://cdn.test/in0.jpg'],
    });
    const ENV = {
      ...KIE_ENV,
      UNLOCKED_ENGINE_I2I_S55_PCT: '100',
      ULTRA_REALISM_PROMPTS: 'on',
    };

    it('"Upscale" com foto vira edição que preserva rosto e quadro, sem o bloco de ultra-realismo e na proporção da foto', async () => {
      mockKieWithPhoto();
      const provider = buildProvider(ENV);
      await run(provider.generateImage(photoInput('q1', 'Upscale')));
      const [sent] = created();
      const prompt = String(sent.input.prompt);
      expect(prompt).toMatch(
        /^Edit this exact image\. Make only this change: improve the image quality/,
      );
      expect(prompt).toContain('the same person with the same face');
      expect(prompt).not.toContain('Ultra-realistic photo');
      expect(prompt).not.toMatch(/^Upscale/);
      expect(sent.input.aspect_ratio).toBe('3:4');
      expect(sent.model).toBe('seedream/5-5-image-to-image');
      expect(created()).toHaveLength(1);
      // a âncora de adulto continua no prompt final
      expect(prompt.length).toBeGreaterThan(QUALITY_EDIT_PROMPT.length);
    });

    it('se a leitura da foto falhar, vale a proporção que a cliente escolheu (não 1:1)', async () => {
      aspectSpy.mockRejectedValue(new Error('cdn 503'));
      mockKieWithPhoto();
      const provider = buildProvider(ENV);
      await run(provider.generateImage(photoInput('q6', 'dar nitidez')));
      const [sent] = created();
      expect(String(sent.input.prompt)).toMatch(/^Edit this exact image/);
      expect(sent.input.aspect_ratio).toBe('9:16');
    });

    it('"add blur" e "reduzir a nitidez" seguem crus', async () => {
      mockKieWithPhoto();
      const provider = buildProvider(ENV);
      await run(provider.generateImage(photoInput('q7', 'add blur')));
      await run(provider.generateImage(photoInput('q8', 'reduzir a nitidez')));
      const [blur, menos] = created().map((b) => String(b.input.prompt));
      expect(blur).toMatch(/^add blur/);
      expect(menos).toMatch(/^reduzir a nitidez/);
    });

    it('pedido criativo com foto segue cru, com o bloco e a proporção escolhida', async () => {
      mockKieWithPhoto();
      const provider = buildProvider(ENV);
      await run(
        provider.generateImage(
          photoInput('q2', 'adult woman, 30, kneeling on the bed, HD'),
        ),
      );
      const [sent] = created();
      expect(String(sent.input.prompt)).toMatch(/^adult woman, 30, kneeling/);
      expect(String(sent.input.prompt)).toContain('Ultra-realistic photo');
      expect(sent.input.aspect_ratio).toBe('9:16');
    });

    it('sem foto, "Upscale" não muda nada (não há o que preservar)', async () => {
      mockKieWithPhoto();
      const provider = buildProvider(ENV);
      await run(
        provider.generateImage({ ...eligible('q3', 'u1'), prompt: 'Upscale' }),
      );
      expect(String(created()[0].input.prompt)).toMatch(/^Upscale/);
    });

    it('UNLOCKED_QUALITY_EDIT_LOCK=off devolve o comportamento antigo', async () => {
      mockKieWithPhoto();
      const provider = buildProvider({
        ...ENV,
        UNLOCKED_QUALITY_EDIT_LOCK: 'off',
      });
      await run(provider.generateImage(photoInput('q4', 'Upscale')));
      const [sent] = created();
      expect(String(sent.input.prompt)).toMatch(/^Upscale/);
      expect(sent.input.aspect_ratio).toBe('9:16');
      expect(created()).toHaveLength(1);
    });

    it('fora do Unlocked o pedido não é trocado, leva a âncora de adulto e não manda vestir', async () => {
      mockKieWithPhoto();
      const provider = buildProvider(ENV);
      await run(
        provider.generateImage({
          ...photoInput('q5', 'Upscale'),
          skipSafetyWrapper: false,
        }),
      );
      const prompt = String(created()[0].input.prompt);
      expect(prompt).toMatch(/^Upscale/);
      expect(prompt).toContain(ADULT_ANCHOR);
      expect(prompt).not.toMatch(/clothed|opaque|attire/i);
    });
  });

  it('desvio de segurança: só o das imagens entra no canário', () => {
    expect(isUnlockedEngineSwapContext('processImage:nano-banana-2')).toBe(
      true,
    );
    expect(
      isUnlockedEngineSwapContext('processImageWithFallback:theaimodelab'),
    ).toBe(true);
    expect(isUnlockedEngineSwapContext('processNanoBanana')).toBe(true);
    expect(isUnlockedEngineSwapContext('processImage:seedream-5-lite')).toBe(
      false,
    );
    expect(isUnlockedEngineSwapContext('processFaceSwap')).toBe(false);
    expect(isUnlockedEngineSwapContext('processVirtualTryOn:nano-banana')).toBe(
      false,
    );
  });
});
