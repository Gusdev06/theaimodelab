import { ConfigService } from '@nestjs/config';
import { UploadsService } from '../../uploads/uploads.service';
import { VeoProvider } from '../providers/veo.provider';
import { WanProvider } from '../providers/wan.provider';
import { WavespeedVideoProvider } from '../providers/wavespeed-video.provider';

/**
 * VOS_TRACE_PARAMS (E-08 parcial, TKT-731 e TKT-736): com a chave ligada, cada provedor devolve o que de fato foi ao
 * fornecedor (modelo efetivo, prompt entregue ou não, seed) para o processador gravar em `parameters.vos_trace`.
 * Desligada (ou ausente): corpo e resultado idênticos aos de hoje.
 */

const SEED_MAX = 2_147_483_647;

function config(env: Record<string, string> = {}): ConfigService {
  const values: Record<string, string> = {
    WAVESPEED_API_KEY: 'chave-de-teste',
    NANO_BANANA_API_KEY: 'chave-kie',
    ...env,
  };
  return {
    get: (key: string, fallback?: string) => values[key] ?? fallback,
  } as unknown as ConfigService;
}

const ON = { VOS_TRACE_PARAMS: 'on' };

function expectSeed(value: unknown): number {
  expect(Number.isInteger(value)).toBe(true);
  expect(value as number).toBeGreaterThanOrEqual(0);
  expect(value as number).toBeLessThanOrEqual(SEED_MAX);
  return value as number;
}

afterEach(() => jest.restoreAllMocks());

describe('Veo na kie (TRO-01): modelo pedido × modelo que foi', () => {
  function make(env: Record<string, string> = {}) {
    const bodies: Array<Record<string, unknown>> = [];
    const json = (value: unknown) =>
      ({
        ok: true,
        status: 200,
        json: async () => value,
        text: async () => JSON.stringify(value),
      }) as Response;
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/api/v1/veo/generate')) {
            bodies.push(JSON.parse(String(init?.body)));
            return json({ code: 200, msg: 'success', data: { taskId: 't1' } });
          }
          if (url.includes('/record-info')) {
            return json({
              code: 200,
              msg: 'success',
              data: {
                taskId: 't1',
                successFlag: 1,
                response: { resultUrls: ['https://kie.test/720.mp4'] },
              },
            });
          }
          if (url.includes('/get-1080p-video')) {
            return json({
              code: 200,
              msg: 'success',
              data: { resultUrl: 'https://kie.test/1080.mp4' },
            });
          }
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () => new ArrayBuffer(8),
          } as Response;
        },
      );
    const uploads = {
      uploadBuffer: jest.fn(async () => 'https://cdn.test/out.mp4'),
    } as unknown as UploadsService;
    return {
      provider: new VeoProvider(
        config({ NANO_BANANA_BASE_URL: 'https://kie.test', ...env }),
        uploads,
      ),
      bodies,
    };
  }
  const base = {
    id: 'g1',
    prompt: 'a red car',
    resolution: 'RES_1080P',
    generateAudio: true,
  };

  it.each([undefined, 'off', 'qualquer'])(
    'chave %s: resultado e corpo como hoje, sem rastro',
    async (value) => {
      const { provider, bodies } = make(
        value === undefined ? {} : { VOS_TRACE_PARAMS: value },
      );
      const result = await provider.generateTextToVideo({
        ...base,
        model: 'veo3',
      });
      expect(result).toEqual({
        outputUrls: ['https://cdn.test/out.mp4'],
        modelUsed: 'veo3',
      });
      expect(bodies[0]).toEqual({
        prompt: 'a red car',
        model: 'veo3_lite',
        aspect_ratio: '16:9',
        generationType: 'TEXT_2_VIDEO',
        enableTranslation: false,
      });
    },
  );

  it.each([
    ['veo3', 'generateTextToVideo'],
    ['veo3_fast', 'generateImageToVideo'],
    ['veo3_fast', 'generateReferenceToVideo'],
  ] as const)(
    'chave on: %s em %s grava pedido, efetivo e prompt entregue; corpo igual',
    async (model, method) => {
      const { provider, bodies } = make(ON);
      const result = await provider[method]({
        ...base,
        model,
        imageUrls: ['https://cdn.test/a.png'],
      });
      expect(result.modelUsed).toBe(model);
      expect(bodies[0].model).toBe('veo3_lite');
      expect(bodies[0]).not.toHaveProperty('seeds');
      expect((result as { vosTrace?: unknown }).vosTrace).toEqual({
        requested_model: model,
        effective_model: 'veo3_lite',
        prompt_delivered: true,
      });
    },
  );

  it('chave on: VEO_KIE_MODEL vira o efetivo; seed pedida pela cliente vai e fica gravada', async () => {
    const { provider, bodies } = make({ ...ON, VEO_KIE_MODEL: 'veo4_lite' });
    const result = await provider.generateTextToVideo({
      ...base,
      model: 'veo3',
      seed: 12345,
    });
    expect(bodies[0].seeds).toBe(12345);
    expect((result as { vosTrace?: unknown }).vosTrace).toEqual({
      requested_model: 'veo3',
      effective_model: 'veo4_lite',
      prompt_delivered: true,
      seed: 12345,
    });
  });
});

describe('kie: Wan 2.2 Replace (TRD-03) e Wan 3.0 (TRD-08)', () => {
  function make(env: Record<string, string> = {}) {
    const provider = new WanProvider(config(env), {} as never);
    const fetchMock = jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({
        ok: true,
        json: async () => ({ code: 200, msg: 'ok', data: { taskId: 't1' } }),
      } as never);
    jest
      .spyOn(provider as never, 'pollTaskStatus' as never)
      .mockResolvedValue(['https://kie.example/out.mp4'] as never);
    jest
      .spyOn(provider as never, 'downloadAndUpload' as never)
      .mockResolvedValue('https://s3.example/out.mp4' as never);
    const sentBody = () =>
      JSON.parse(
        (fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1]
          .body,
      );
    return { provider, sentBody };
  }
  const replaceInput = {
    id: 'g1',
    videoUrl: 'https://s3.example/in.mp4',
    imageUrl: 'https://s3.example/in.jpg',
    resolution: '480p' as const,
  };
  const wan3Input = {
    id: 'g3',
    prompt: 'Image 1 is the woman. Recreate Video 1.',
    imageUrls: ['https://s3.example/a.jpg'],
    videoUrls: ['https://s3.example/in.mp4'],
    resolution: '720p' as const,
    aspectRatio: '9:16' as const,
    durationSeconds: 5,
  };

  it('Replace com a chave off: mesmo corpo e resultado de hoje', async () => {
    const { provider, sentBody } = make();
    const result = await provider.generateWanAnimateReplace(replaceInput);
    expect(result).toEqual({
      outputUrls: ['https://s3.example/out.mp4'],
      modelUsed: 'wan/2-2-animate-replace',
    });
    expect(sentBody().input).toEqual({
      video_url: replaceInput.videoUrl,
      image_url: replaceInput.imageUrl,
      resolution: '480p',
      nsfw_checker: false,
    });
  });

  it('Replace com a chave on: prompt_delivered=false (o modelo não tem campo de texto) e nenhuma seed vai', async () => {
    const { provider, sentBody } = make(ON);
    const result = await provider.generateWanAnimateReplace(replaceInput);
    expect(sentBody().input).toEqual({
      video_url: replaceInput.videoUrl,
      image_url: replaceInput.imageUrl,
      resolution: '480p',
      nsfw_checker: false,
    });
    expect((result as { vosTrace?: unknown }).vosTrace).toEqual({
      prompt_delivered: false,
    });
  });

  it('Wan 3.0 com a chave off: sem seed no corpo e sem rastro', async () => {
    const { provider, sentBody } = make();
    const result = await provider.generateWan3ReferenceKie(wan3Input);
    expect(sentBody().input).not.toHaveProperty('seed');
    expect(result).toEqual({
      outputUrls: ['https://s3.example/out.mp4'],
      modelUsed: 'wan/3-0-video',
    });
  });

  it('Wan 3.0 com a chave on: seed sorteada em [0, 2147483647] vai no corpo e é a mesma gravada', async () => {
    const { provider, sentBody } = make(ON);
    const result = await provider.generateWan3ReferenceKie(wan3Input);
    const seed = expectSeed(sentBody().input.seed);
    expect((result as { vosTrace?: unknown }).vosTrace).toEqual({
      prompt_delivered: true,
      seed,
    });
  });
});

describe('WaveSpeed (TRD-08): seed -1 fixa vira sorteada e gravada', () => {
  function make(env: Record<string, string> = {}) {
    const provider = new WavespeedVideoProvider(config(env), {} as never);
    const create = jest
      .spyOn(provider as never, 'createPrediction' as never)
      .mockResolvedValue('pred-1' as never);
    jest
      .spyOn(provider as never, 'pollPrediction' as never)
      .mockResolvedValue('https://ws.example/out.mp4' as never);
    jest
      .spyOn(provider as never, 'downloadAndUpload' as never)
      .mockResolvedValue('https://s3.example/out.mp4' as never);
    const body = (call = 0) =>
      (
        create.mock.calls[call] as unknown as [string, Record<string, unknown>]
      )[1];
    return { provider, create, body };
  }
  const motion = {
    id: 'g1',
    imageUrl: 'https://s3.example/in.jpg',
    videoUrl: 'https://s3.example/in.mp4',
  };
  const runs = {
    'Wan 2.2 Animate': (p: WavespeedVideoProvider) =>
      p.generateWanAnimate({
        ...motion,
        mode: 'replace',
        resolution: '720p',
        prompt: 'Keep the outfit.',
      }),
    'Wan 3.0 R2V': (p: WavespeedVideoProvider) =>
      p.generateWan3Reference({
        id: 'g1',
        prompt: 'Image 1 is the woman.',
        imageUrls: [motion.imageUrl],
        videoUrls: [motion.videoUrl],
        resolution: '720p',
        aspectRatio: '9:16',
        durationSeconds: 5,
      }),
    'MiniMax H3 R2V': (p: WavespeedVideoProvider) =>
      p.generateMinimaxH3ReferenceToVideo({
        id: 'g1',
        prompt: 'A woman walks.',
        durationSeconds: 6,
        resolution: '768p' as never,
      }),
  };

  it.each(Object.keys(runs))(
    '%s com a chave off: seed -1 e resultado sem rastro',
    async (name) => {
      const { provider, body } = make();
      const result = await runs[name as keyof typeof runs](provider);
      expect(body().seed).toBe(-1);
      expect(Object.keys(result).sort()).toEqual(['modelUsed', 'outputUrls']);
    },
  );

  it.each(Object.keys(runs))(
    '%s com a chave on: seed sorteada vai e é a gravada; prompt entregue',
    async (name) => {
      const { provider, body } = make(ON);
      const result = await runs[name as keyof typeof runs](provider);
      const seed = expectSeed(body().seed);
      expect((result as { vosTrace?: unknown }).vosTrace).toEqual({
        prompt_delivered: true,
        seed,
      });
    },
  );

  it('Wan 2.2 Animate sem texto, chave on: prompt_delivered=false', async () => {
    const { provider, body } = make(ON);
    const result = await provider.generateWanAnimate({
      ...motion,
      mode: 'animate',
      resolution: '480p',
    });
    expect(body()).not.toHaveProperty('prompt');
    expect(
      (result as { vosTrace?: { prompt_delivered?: boolean } }).vosTrace
        ?.prompt_delivered,
    ).toBe(false);
  });

  describe('head-swap', () => {
    function makeHead(env: Record<string, string> = {}) {
      const built = make(env);
      built.create.mockReset();
      built.create
        .mockResolvedValueOnce('head-1' as never)
        .mockResolvedValueOnce('face-1' as never);
      // previsão guardada consultada: "em curso" (nenhum teste sai para a rede)
      jest
        .spyOn(built.provider as never, 'fetchWithTimeout' as never)
        .mockResolvedValue({
          ok: true,
          json: async () => ({ data: { id: 'x', status: 'processing' } }),
        } as never);
      return built;
    }
    const input = { ...motion, resolution: '720p' as const };

    it('chave off: cabeça com seed -1, passe de rosto sem seed, sem rastro', async () => {
      const { provider, body } = makeHead();
      const result = await provider.generateHeadSwap(input);
      expect(body(0).seed).toBe(-1);
      expect(body(1)).not.toHaveProperty('seed');
      expect(Object.keys(result).sort()).toEqual(['modelUsed', 'outputUrls']);
    });

    it('chave on: a seed sorteada vai na cabeça e é a gravada; sem campo de texto = prompt_delivered=false', async () => {
      const { provider, body } = makeHead(ON);
      const result = await provider.generateHeadSwap(input);
      const seed = expectSeed(body(0).seed);
      expect(body(1)).not.toHaveProperty('seed');
      expect((result as { vosTrace?: unknown }).vosTrace).toEqual({
        prompt_delivered: false,
        seed,
      });
    });

    it('chave on e cabeça retomada: nada é criado de novo e nenhuma seed é inventada', async () => {
      const { provider, create } = makeHead(ON);
      create.mockReset();
      create.mockResolvedValueOnce('face-1' as never);
      const result = await provider.generateHeadSwap({
        ...input,
        resume: { headPredictionId: 'head-0' },
      });
      const models = (create.mock.calls as unknown as Array<[string]>).map(
        ([model]) => model,
      );
      expect(models).toHaveLength(1);
      expect((result as { vosTrace?: unknown }).vosTrace).toEqual({
        prompt_delivered: false,
      });
    });

    // R1 (revisão): a seed da cabeça vai junto do id para quem guarda, e a retomada relê a mesma seed
    it('chave on: a seed da cabeça criada vai junto do id para quem guarda; o passe de rosto vai sem seed', async () => {
      const { provider, body } = makeHead(ON);
      const onPredictionCreated = jest.fn(async () => undefined);
      await provider.generateHeadSwap({
        ...input,
        resume: { onPredictionCreated },
      });
      const seed = expectSeed(body(0).seed);
      expect(onPredictionCreated.mock.calls).toEqual([
        ['head', 'head-1', seed],
        ['face', 'face-1'],
      ]);
    });

    it('chave off: o id da cabeça é guardado sem seed, como hoje', async () => {
      const { provider } = makeHead();
      const onPredictionCreated = jest.fn(async () => undefined);
      await provider.generateHeadSwap({
        ...input,
        resume: { onPredictionCreated },
      });
      const calls = onPredictionCreated.mock.calls as unknown as unknown[][];
      expect(calls.map((call) => call.slice(0, 2))).toEqual([
        ['head', 'head-1'],
        ['face', 'face-1'],
      ]);
      expect(calls.every((call) => call[2] === undefined)).toBe(true);
    });

    it('chave on e cabeça retomada com a seed guardada: a seed da 1ª tentativa é a gravada', async () => {
      const { provider, create } = makeHead(ON);
      create.mockReset();
      create.mockResolvedValueOnce('face-1' as never);
      const result = await provider.generateHeadSwap({
        ...input,
        resume: { headPredictionId: 'head-0', headSeed: 123456 },
      });
      expect(create).toHaveBeenCalledTimes(1);
      expect((result as { vosTrace?: unknown }).vosTrace).toEqual({
        prompt_delivered: false,
        seed: 123456,
      });
    });

    it('chave off e cabeça retomada com seed guardada: sem rastro, como hoje', async () => {
      const { provider, create } = makeHead();
      create.mockReset();
      create.mockResolvedValueOnce('face-1' as never);
      const result = await provider.generateHeadSwap({
        ...input,
        resume: { headPredictionId: 'head-0', headSeed: 123456 },
      });
      expect(Object.keys(result).sort()).toEqual(['modelUsed', 'outputUrls']);
    });

    it('chave on e cabeça criada agora: seed guardada antiga não vale (a nova é sorteada)', async () => {
      const { provider, body } = makeHead(ON);
      const result = await provider.generateHeadSwap({
        ...input,
        resume: { headSeed: 7 },
      });
      const seed = expectSeed(body(0).seed);
      expect((result as { vosTrace?: { seed?: number } }).vosTrace?.seed).toBe(
        seed,
      );
    });
  });
});
