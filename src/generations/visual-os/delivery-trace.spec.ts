import { ConfigService } from '@nestjs/config';
import {
  DELIVERY_TRACE_FLAG,
  buildDeliveryTrace,
  degradationBetween,
  deliveryModeOf,
  deliveryTraceEnabled,
  fallbackDegradation,
  noteDeliveredMode,
  noteProviderFailure,
  noteProviderRun,
  noteUpscale,
  runWithDeliveryTrace,
  stampDeliveryTrace,
  type VosDelivery,
} from './delivery-trace';
import {
  FACE_SWAP_VIDEO_MODEL,
  HEAD_SWAP_MODEL,
} from '../motion-control-engine';
import {
  HeadSwapRefusedError,
  WavespeedVideoProvider,
} from '../providers/wavespeed-video.provider';
import { VeoProvider } from '../providers/veo.provider';
import { Wan3KieError } from '../providers/wan.provider';
import { GenerationProcessor } from '../queue/generation.processor';
import {
  GenerationJobName,
  type MotionControlJobData,
} from '../queue/generation-queue.constants';

/**
 * R49 · E-06 · TKT-732: trilha de entrega em `parameters.vos_delivery`, atrás de `VOS_DELIVERY_TRACE`.
 * Cada defeito da auditoria tem um caso com a chave on (o registro mostra o que foi entregue) e um com a chave off
 * (nada muda: mesmo resultado, mesmas leituras e escritas de hoje).
 */

const H3_T2V = 'wavespeed-ai/minimax-h3/text-to-video';

describe('VOS_DELIVERY_TRACE · chave', () => {
  const config = (value?: string) => ({
    get: (key: string, fallback?: string) =>
      key === DELIVERY_TRACE_FLAG ? (value ?? fallback) : fallback,
  });

  it('ausente, off ou qualquer outro valor = off; só "on" liga (lida na hora)', () => {
    expect(deliveryTraceEnabled(config())).toBe(false);
    expect(deliveryTraceEnabled(config('off'))).toBe(false);
    expect(deliveryTraceEnabled(config('true'))).toBe(false);
    expect(deliveryTraceEnabled(config('on'))).toBe(true);
    expect(deliveryTraceEnabled(config(' ON '))).toBe(true);
    expect(deliveryTraceEnabled(null)).toBe(false);
    expect(
      deliveryTraceEnabled({
        get: () => {
          throw new Error('sem config');
        },
      }),
    ).toBe(false);
  });

  it('fora da trilha (chave off) toda anotação é no-op', () => {
    noteProviderRun('kie', 'x');
    noteProviderFailure('kie', 'x', new Error('falhou'));
    noteDeliveredMode('head_only');
    noteUpscale('1080p', false);
    const trace = buildDeliveryTrace({
      modelUsed: 'x',
      storedProvider: 'wavespeed',
    });
    expect(trace).toMatchObject({
      requested_mode: null,
      delivered_mode: null,
      effective_provider: 'wavespeed',
      effective_provider_fonte: 'criacao',
      degraded: [],
      upscale: 'nao_pedido',
    });
    expect(trace.provider_attempts).toEqual([
      { provider: 'wavespeed', modelo: 'x', resultado: 'ok' },
    ]);
  });

  it('modo = motor do Motion Control ou o nome do job', () => {
    expect(
      deliveryModeOf(GenerationJobName.MOTION_CONTROL, { engine: 'head-swap' }),
    ).toBe('head-swap');
    expect(
      deliveryModeOf(GenerationJobName.TEXT_TO_VIDEO_KIE, { prompt: 'x' }),
    ).toBe(GenerationJobName.TEXT_TO_VIDEO_KIE);
  });
});

describe('degradação no desvio (TRO-07)', () => {
  it('Kling 1080p mudo 9:16 de 3 s → MiniMax 768p, 5 s, proporção da imagem, áudio forçado', () => {
    expect(
      degradationBetween(
        {
          resolution: 'RES_1080P',
          durationSeconds: 3,
          aspectRatio: '9:16',
          generateAudio: false,
        },
        {
          resolution: 'RES_720P',
          durationSeconds: 5,
          aspectRatio: undefined,
          generateAudio: true,
        },
      ),
    ).toEqual([
      { campo: 'resolucao', pedido: 'RES_1080P', entregue: 'RES_720P' },
      { campo: 'duracao', pedido: 3, entregue: 5 },
      { campo: 'proporcao', pedido: '9:16', entregue: null },
      { campo: 'audio', pedido: false, entregue: true },
    ]);
  });

  it('nada piorou = lista vazia; resolução maior não conta; campo sem pedido não é comparado', () => {
    expect(
      degradationBetween(
        { resolution: '720p', aspectRatio: '9:16' },
        { resolution: '1080p', aspectRatio: '9:16' },
      ),
    ).toEqual([]);
    expect(
      degradationBetween(
        {},
        { resolution: 'RES_480P', durationSeconds: 5, generateAudio: true },
      ),
    ).toEqual([]);
  });

  it('plano do fallback: entregue sai do job do plano e, no que faltar, da cobrança', () => {
    const items = fallbackDegradation(
      {
        resolution: 'RES_1080P',
        aspectRatio: '9:16',
        generateAudio: false,
        durationSeconds: 3,
      },
      { durationSeconds: 3, aspectRatio: '9:16' },
      {
        data: {
          resolution: 'RES_720P',
          durationSeconds: 5,
          generateAudio: true,
        },
        billing: { resolution: 'RES_720P', durationSeconds: 5, hasAudio: true },
      },
    );
    expect(items.map((item) => item.campo)).toEqual([
      'resolucao',
      'duracao',
      'proporcao',
      'audio',
    ]);
    // Motion Control: sem proporção no job, a da geração não é comparada (a troca segue o vídeo de entrada)
    expect(
      fallbackDegradation(
        { resolution: '720p' },
        { aspectRatio: '9:16' },
        {
          data: { resolution: '720p' },
          billing: { resolution: 'RES_720P', hasAudio: false },
        },
      ),
    ).toEqual([]);
  });
});

describe('stampDeliveryTrace: mescla sem perder o que existe', () => {
  it('lê o JSON na hora, soma vos_delivery e mantém as outras chaves', async () => {
    const prisma = {
      generation: {
        findUnique: jest.fn(async () => ({
          parameters: { provider: 'kie', provider_tasks: { head: 'h1' } },
        })),
      },
    };
    const updateData: Record<string, unknown> = { status: 'COMPLETED' };
    await runWithDeliveryTrace('head-swap', async () => {
      noteProviderRun('wavespeed', HEAD_SWAP_MODEL);
      await stampDeliveryTrace(prisma, 'g1', updateData, HEAD_SWAP_MODEL);
    });
    const params = updateData.parameters as Record<string, unknown>;
    expect(params.provider).toBe('kie');
    expect(params.provider_tasks).toEqual({ head: 'h1' });
    expect((params.vos_delivery as VosDelivery).effective_provider).toBe(
      'wavespeed',
    );
  });

  it('banco falhou na leitura: a conclusão segue como hoje (updateData intocado)', async () => {
    const prisma = {
      generation: {
        findUnique: jest.fn(async () => {
          throw new Error('banco fora');
        }),
      },
    };
    const updateData: Record<string, unknown> = { status: 'COMPLETED' };
    const warn = jest.fn();
    await stampDeliveryTrace(prisma, 'g1', updateData, 'm', { warn });
    expect(updateData).toEqual({ status: 'COMPLETED' });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('trilha de entrega não gravada'),
    );
  });
});

// ─── A5 · head-swap só com a cabeça ─────────────────────────────

describe('A5 · head-swap: só a cabeça entregue fica marcada', () => {
  const config = {
    get: (key: string, fallback?: string) =>
      key === 'WAVESPEED_API_KEY' ? 'chave-de-teste' : fallback,
  } as unknown as ConfigService;
  const input = {
    id: 'g1',
    videoUrl: 'https://s3.example/in.mp4',
    imageUrl: 'https://s3.example/her.jpg',
    resolution: '720p' as const,
  };

  function build(faceFails: boolean) {
    const provider = new WavespeedVideoProvider(config, {} as never);
    jest
      .spyOn(provider as never, 'createPrediction' as never)
      .mockResolvedValueOnce('head-1' as never)
      .mockResolvedValueOnce('face-1' as never);
    const poll = jest
      .spyOn(provider as never, 'pollPrediction' as never)
      .mockResolvedValueOnce('https://ws.example/head.mp4' as never);
    if (faceFails)
      poll.mockRejectedValueOnce(new Error('face not found') as never);
    else poll.mockResolvedValueOnce('https://ws.example/face.mp4' as never);
    jest
      .spyOn(provider as never, 'downloadAndUpload' as never)
      .mockResolvedValue('https://s3.example/out.mp4' as never);
    jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({
        ok: true,
        json: async () => ({ data: { id: 'x', status: 'processing' } }),
      } as never);
    return provider;
  }

  afterEach(() => jest.restoreAllMocks());

  it('chave off: o resultado é o de hoje (mesmo objeto, sem marca)', async () => {
    const result = await build(true).generateHeadSwap(input);
    expect(result).toEqual({
      outputUrls: ['https://s3.example/out.mp4'],
      modelUsed: HEAD_SWAP_MODEL,
    });
  });

  it('chave on: passe de rosto falhou = delivered_mode head_only e a tentativa do rosto gravada', async () => {
    let trace: VosDelivery | undefined;
    const result = await runWithDeliveryTrace('head-swap', async () => {
      const out = await build(true).generateHeadSwap(input);
      trace = buildDeliveryTrace({ modelUsed: out.modelUsed });
      return out;
    });
    expect(result).toEqual({
      outputUrls: ['https://s3.example/out.mp4'],
      modelUsed: HEAD_SWAP_MODEL,
    });
    expect(trace).toMatchObject({
      requested_mode: 'head-swap',
      delivered_mode: 'head_only',
      effective_provider: 'wavespeed',
      effective_provider_fonte: 'registro_do_provedor',
    });
    expect(trace!.provider_attempts).toEqual([
      {
        provider: 'wavespeed',
        modelo: FACE_SWAP_VIDEO_MODEL,
        resultado: 'falhou',
        motivo: expect.stringContaining('face not found'),
      },
      { provider: 'wavespeed', modelo: HEAD_SWAP_MODEL, resultado: 'ok' },
    ]);
  });

  it('chave on: as duas etapas = head_face', async () => {
    let trace: VosDelivery | undefined;
    await runWithDeliveryTrace('head-swap', async () => {
      const out = await build(false).generateHeadSwap(input);
      trace = buildDeliveryTrace({ modelUsed: out.modelUsed });
    });
    expect(trace?.delivered_mode).toBe('head_face');
    expect(trace?.provider_attempts).toEqual([
      { provider: 'wavespeed', modelo: HEAD_SWAP_MODEL, resultado: 'ok' },
    ]);
  });
});

describe('A5 · processador: head-swap recusado vira troca de pessoa na kie', () => {
  const base = {
    generationId: 'g9',
    userId: 'u1',
    creditsConsumed: 2160,
    usedFreeGeneration: false,
    videoUrl: 'https://s3.example/v.mp4',
    imageUrl: 'https://s3.example/her.jpg',
    resolution: '720p',
    videoBytes: 3_000_000,
    imageBytes: 300_000,
  };
  const run = (processor: GenerationProcessor, data: MotionControlJobData) =>
    (
      processor as unknown as {
        processMotionControl: (d: MotionControlJobData) => Promise<void>;
      }
    ).processMotionControl(data);

  function build(overrides: {
    kie?: jest.Mock;
    headSwap?: jest.Mock;
    wavespeed?: jest.Mock;
  }) {
    const processor = Object.create(
      GenerationProcessor.prototype,
    ) as GenerationProcessor;
    const traces: VosDelivery[] = [];
    const completeGeneration = jest.fn(
      async (_id: string, result: { modelUsed: string }) => {
        traces.push(buildDeliveryTrace({ modelUsed: result.modelUsed }));
      },
    );
    Object.assign(processor, {
      logger: { log: jest.fn(), warn: jest.fn() },
      markProcessingStarted: jest.fn().mockResolvedValue(undefined),
      completeGeneration,
      wavespeedVideoProvider: {
        generateWanAnimate:
          overrides.wavespeed ??
          jest
            .fn()
            .mockResolvedValue({
              outputUrls: ['https://s3.example/ws.mp4'],
              modelUsed: 'wavespeed-ai/wan-2.2/animate',
            }),
        generateHeadSwap: overrides.headSwap ?? jest.fn(),
      },
      wanProvider: { generateWanAnimateReplace: overrides.kie ?? jest.fn() },
      configService: {
        get: (key: string) =>
          key === 'WAN_ANIMATE_PROVIDER' ? 'kie' : undefined,
      },
      prisma: {
        generation: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ status: 'PROCESSING', parameters: null }),
          update: jest.fn().mockResolvedValue(undefined),
        },
      },
    });
    return { processor, completeGeneration, traces };
  }

  const refusedThenKie = () => ({
    headSwap: jest
      .fn()
      .mockRejectedValue(
        new HeadSwapRefusedError('a cabeça head-1 falhou: nsfw'),
      ),
    kie: jest
      .fn()
      .mockResolvedValue({
        outputUrls: ['https://s3.example/kie.mp4'],
        modelUsed: 'wan/2-2-animate-replace',
      }),
  });

  it('chave off: mesmo caminho de hoje, nada anotado', async () => {
    const { processor, completeGeneration, traces } = build(refusedThenKie());
    await run(processor, {
      ...base,
      engine: 'head-swap',
    } as MotionControlJobData);
    expect(completeGeneration).toHaveBeenCalledWith(
      'g9',
      expect.objectContaining({ modelUsed: 'wan/2-2-animate-replace' }),
      expect.anything(),
    );
    expect(traces[0]).toMatchObject({
      requested_mode: null,
      delivered_mode: null,
      degraded: [],
    });
  });

  it('chave on: requested head-swap, delivered person-swap-kie, recusa da WaveSpeed gravada', async () => {
    const { processor, traces } = build(refusedThenKie());
    await runWithDeliveryTrace('head-swap', () =>
      run(processor, { ...base, engine: 'head-swap' } as MotionControlJobData),
    );
    expect(traces[0]).toMatchObject({
      requested_mode: 'head-swap',
      delivered_mode: 'person-swap-kie',
    });
    expect(traces[0].provider_attempts[0]).toEqual({
      provider: 'wavespeed',
      modelo: HEAD_SWAP_MODEL,
      resultado: 'falhou',
      motivo: expect.stringContaining('nsfw'),
    });
  });

  it('chave on: troca de pessoa, kie falhou e a WaveSpeed entregou = tentativa da kie gravada (TRD-13)', async () => {
    const { processor, traces } = build({
      kie: jest
        .fn()
        .mockRejectedValue(
          new Wan3KieError('createTask failed: insufficient', 'create'),
        ),
    });
    await runWithDeliveryTrace('wan-replace', () =>
      run(processor, {
        ...base,
        engine: 'wan-replace',
      } as MotionControlJobData),
    );
    expect(traces[0].provider_attempts[0]).toEqual({
      provider: 'kie',
      modelo: null,
      resultado: 'falhou',
      motivo: expect.stringContaining('insufficient'),
    });
  });
});

// ─── A8 · fornecedor efetivo do MiniMax H3 ───────────────────────

describe('A8 · MiniMax H3: kie falhou no início e a WaveSpeed entregou', () => {
  function build() {
    const env: Record<string, string> = {
      WAVESPEED_API_KEY: 'ws-teste',
      NANO_BANANA_API_KEY: 'kie-teste',
      MINIMAX_H3_PROVIDER: 'kie',
      MINIMAX_H3_KIE_FALLBACK: 'tecnico',
    };
    const config = {
      get: (key: string, fallback?: string) => env[key] ?? fallback,
    } as unknown as ConfigService;
    const provider = new WavespeedVideoProvider(config, {} as never);
    const kieCreate = jest
      .fn()
      .mockRejectedValue(new Error('kie createTask 402 saldo insuficiente'));
    (provider as unknown as { kieMinimaxH3: unknown }).kieMinimaxH3 = {
      createTask: kieCreate,
      waitForResult: jest.fn(),
    };
    jest
      .spyOn(provider as never, 'createPrediction' as never)
      .mockResolvedValue('ws-1' as never);
    jest
      .spyOn(provider as never, 'pollPrediction' as never)
      .mockResolvedValue('https://ws.example/h3.mp4' as never);
    jest
      .spyOn(provider as never, 'downloadAndUpload' as never)
      .mockResolvedValue('https://s3.example/h3.mp4' as never);
    return { provider, kieCreate };
  }
  const t2v = {
    id: 'g3',
    prompt: 'woman walking on the beach',
    resolution: '768p',
    durationSeconds: 6,
    aspectRatio: '9:16',
  };

  afterEach(() => jest.restoreAllMocks());

  it('chave off: mesmo resultado de hoje (o modelUsed não diz quem rodou)', async () => {
    const { provider, kieCreate } = build();
    const result = await provider.generateMinimaxH3TextToVideo(t2v as never);
    expect(kieCreate).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      outputUrls: ['https://s3.example/h3.mp4'],
      modelUsed: H3_T2V,
    });
  });

  it('chave on: effective_provider wavespeed e a tentativa da kie gravada', async () => {
    const { provider } = build();
    let trace: VosDelivery | undefined;
    await runWithDeliveryTrace(
      GenerationJobName.MINIMAX_H3_TEXT_TO_VIDEO,
      async () => {
        const out = await provider.generateMinimaxH3TextToVideo(t2v as never);
        trace = buildDeliveryTrace({
          modelUsed: out.modelUsed,
          storedProvider: 'kie',
        });
      },
    );
    expect(trace).toMatchObject({
      effective_provider: 'wavespeed',
      effective_provider_fonte: 'registro_do_provedor',
    });
    expect(trace!.provider_attempts).toEqual([
      {
        provider: 'kie',
        modelo: H3_T2V,
        resultado: 'falhou',
        motivo: expect.stringContaining('402'),
      },
      { provider: 'wavespeed', modelo: H3_T2V, resultado: 'ok' },
    ]);
  });
});

// ─── TRO-04 · upscale do Veo ─────────────────────────────────────

describe('TRO-04 · Veo: upscale 1080p falhou e a base foi entregue', () => {
  function build(upscaleUrl: string | null) {
    const config = {
      get: (_key: string, fallback?: string) => fallback,
    } as unknown as ConfigService;
    const provider = new VeoProvider(config, {} as never);
    jest
      .spyOn(provider as never, 'submitGeneration' as never)
      .mockResolvedValue('task-1' as never);
    jest
      .spyOn(provider as never, 'pollTaskStatus' as never)
      .mockResolvedValue(['https://kie.example/base.mp4'] as never);
    jest
      .spyOn(provider as never, 'fetch1080pVideo' as never)
      .mockResolvedValue(upscaleUrl as never);
    const upload = jest
      .spyOn(provider as never, 'downloadAndUpload' as never)
      .mockResolvedValue('https://s3.example/veo.mp4' as never);
    const submit = (resolution: string) =>
      (
        provider as unknown as {
          submitAndWait: (
            b: unknown,
            id: string,
            m: string,
            r: string,
          ) => Promise<{ outputUrls: string[]; modelUsed: string }>;
        }
      ).submitAndWait({}, 'g4', 'veo3_fast', resolution);
    return { submit, upload };
  }

  afterEach(() => jest.restoreAllMocks());

  it('chave off: entrega a base como hoje', async () => {
    const { submit, upload } = build(null);
    await expect(submit('1080p')).resolves.toEqual({
      outputUrls: ['https://s3.example/veo.mp4'],
      modelUsed: 'veo3_fast',
    });
    expect((upload.mock.calls[0] as unknown[])[0]).toBe(
      'https://kie.example/base.mp4',
    );
  });

  it('chave on: upscale "falhou" e a degradação gravada; pedido sem upscale = "nao_pedido"', async () => {
    let failed: VosDelivery | undefined;
    await runWithDeliveryTrace(
      GenerationJobName.TEXT_TO_VIDEO_KIE,
      async () => {
        const out = await build(null).submit('1080p');
        failed = buildDeliveryTrace({ modelUsed: out.modelUsed });
      },
    );
    expect(failed).toMatchObject({
      upscale: 'falhou',
      effective_provider: 'kie',
      degraded: [{ campo: 'upscale', pedido: '1080p', entregue: 'base' }],
    });

    let ok: VosDelivery | undefined;
    await runWithDeliveryTrace(
      GenerationJobName.TEXT_TO_VIDEO_KIE,
      async () => {
        const out = await build('https://kie.example/1080.mp4').submit('1080p');
        ok = buildDeliveryTrace({ modelUsed: out.modelUsed });
      },
    );
    expect(ok).toMatchObject({ upscale: 'ok', degraded: [] });

    let plain: VosDelivery | undefined;
    await runWithDeliveryTrace(
      GenerationJobName.TEXT_TO_VIDEO_KIE,
      async () => {
        const out = await build(null).submit('720p');
        plain = buildDeliveryTrace({ modelUsed: out.modelUsed });
      },
    );
    expect(plain?.upscale).toBe('nao_pedido');
  });
});

// ─── Processador: conclusão e desvio (A8, TRO-07, TRO-08) ────────

type GenerationRecord = Record<string, unknown> & {
  parameters: Record<string, unknown> | null;
  status: string;
  modelUsed: string;
};

function setupProcessor(flag?: string) {
  const record: GenerationRecord = {
    id: 'gen-1',
    userId: 'user-1',
    status: 'PROCESSING',
    type: 'TEXT_TO_VIDEO',
    quantity: 1,
    modelUsed: 'veo3_fast',
    durationSeconds: null,
    aspectRatio: '9:16',
    createdAt: new Date(),
    creditsConsumed: 1920,
    usedFreeGeneration: false,
    parameters: { provider: 'kie' },
    user: { isActive: true },
  };
  const snapshot = () => ({
    ...record,
    parameters: record.parameters ? { ...record.parameters } : null,
  });
  const prisma = {
    generation: {
      findUnique: jest.fn(async () => snapshot()),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(record, data);
        return snapshot();
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    generationOutput: { createMany: jest.fn(async () => ({ count: 1 })) },
    generationInputImage: {
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
    $transaction: jest.fn(async (ops: Array<Promise<unknown>>) =>
      Promise.all(ops),
    ),
  };
  const creditsService = {
    adjustGenerationCost: jest.fn(async () => undefined),
    refund: jest.fn(async () => undefined),
    refundFreeGeneration: jest.fn(async () => undefined),
  };
  const plansService = { calculateGenerationCost: jest.fn(async () => 2160) };
  const env: Record<string, string> =
    flag === undefined ? {} : { [DELIVERY_TRACE_FLAG]: flag };
  const configService = {
    get: jest.fn((key: string, fallback?: string) => env[key] ?? fallback),
  };
  const contentSafety = { hasConsentForGeneration: jest.fn(async () => false) };
  const middle = Array.from({ length: 17 }, () => ({}));
  const ProcessorCtor = GenerationProcessor as unknown as new (
    ...args: unknown[]
  ) => GenerationProcessor;
  const processor = new ProcessorCtor(
    prisma,
    creditsService,
    ...middle,
    { emit: jest.fn() },
    {},
    plansService,
    configService,
    contentSafety,
  );
  (processor as unknown as { ownMediaInstance: unknown }).ownMediaInstance = {
    matchOwnClean: jest.fn(async () => null),
    recordGeneration: jest.fn(async () => undefined),
  };
  const internals = processor as unknown as Record<string, unknown>;
  jest
    .spyOn(internals as never, 'getUserRetentionDays' as never)
    .mockResolvedValue(null as never);
  jest
    .spyOn(internals as never, 'generateVideoPostProcessing' as never)
    .mockResolvedValue(undefined as never);
  jest
    .spyOn(internals as never, 'cleanupInputFiles' as never)
    .mockImplementation((() => undefined) as never);
  (internals as { logger: unknown }).logger = {
    log: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
  const complete = (result: { outputUrls: string[]; modelUsed: string }) =>
    (
      processor as unknown as {
        completeGeneration: (
          id: string,
          r: typeof result,
          t: number,
        ) => Promise<void>;
      }
    ).completeGeneration('gen-1', result, Date.now());
  return { processor, record, prisma, complete };
}

const veoJob = {
  generationId: 'gen-1',
  userId: 'user-1',
  creditsConsumed: 1920,
  usedFreeGeneration: false,
  prompt: 'woman on a yacht at golden hour',
  model: 'veo3_fast',
  resolution: 'RES_1080P',
  aspectRatio: '9:16',
  generateAudio: true,
};

describe('processador · completeGeneration grava vos_delivery só com a chave on', () => {
  afterEach(() => jest.restoreAllMocks());

  it('chave ausente: mesmas leituras (2) e a conclusão não escreve parameters', async () => {
    const { prisma, complete, record } = setupProcessor();
    await complete({
      outputUrls: ['https://s3.example/v.mp4'],
      modelUsed: 'veo3_fast',
    });
    expect(prisma.generation.findUnique).toHaveBeenCalledTimes(2);
    const data = (
      prisma.generation.update.mock.calls[0] as unknown as [
        { data: Record<string, unknown> },
      ]
    )[0].data;
    expect(data).not.toHaveProperty('parameters');
    expect(record.status).toBe('COMPLETED');
    expect(record.parameters).toEqual({ provider: 'kie' });
  });

  it('chave "off" explícita: idem', async () => {
    const { prisma, complete, record } = setupProcessor('off');
    await complete({
      outputUrls: ['https://s3.example/v.mp4'],
      modelUsed: 'veo3_fast',
    });
    expect(prisma.generation.findUnique).toHaveBeenCalledTimes(2);
    expect(record.parameters).toEqual({ provider: 'kie' });
  });

  it('chave on: soma vos_delivery ao que existe, na mesma escrita da conclusão', async () => {
    const { complete, record } = setupProcessor('on');
    await complete({
      outputUrls: ['https://s3.example/v.mp4'],
      modelUsed: 'veo3_fast',
    });
    expect(record.status).toBe('COMPLETED');
    expect(record.parameters?.provider).toBe('kie');
    expect(record.parameters?.vos_delivery).toMatchObject({
      versao: 1,
      effective_provider: 'kie',
      effective_provider_fonte: 'criacao',
      upscale: 'nao_pedido',
    });
  });
});

describe('processador · desvio do Veo para o MiniMax (A8, TRO-07, TRO-08)', () => {
  afterEach(() => jest.restoreAllMocks());

  async function divert(flag: string | undefined, providerNotes: boolean) {
    const ctx = setupProcessor(flag);
    let call = 0;
    jest.spyOn(ctx.processor, 'dispatch').mockImplementation(async () => {
      call += 1;
      if (call === 1)
        throw new Error(
          'Veo generation failed: internal error, please try again later.',
        );
      if (providerNotes) noteProviderRun('kie', H3_T2V);
      await ctx.complete({
        outputUrls: ['https://s3.example/h3.mp4'],
        modelUsed: H3_T2V,
      });
    });
    await ctx.processor.dispatchWithFallback(
      GenerationJobName.TEXT_TO_VIDEO_KIE,
      veoJob as never,
      { queued: true },
    );
    return ctx;
  }

  it('chave off: o desvio grava o que grava hoje e nenhuma vos_delivery', async () => {
    const { record } = await divert(undefined, true);
    expect(record.status).toBe('COMPLETED');
    expect(record.parameters).toMatchObject({
      provider: 'kie',
      fallbackFrom: 'veo3_fast',
      fallbackTo: 'wavespeed-minimax-h3',
    });
    expect(record.parameters).not.toHaveProperty('vos_delivery');
  });

  it('chave on: modo entregue, fornecedor efetivo, tentativa original e degradação; o resto igual ao off', async () => {
    const off = await divert(undefined, true);
    jest.restoreAllMocks();
    const on = await divert('on', true);
    const { vos_delivery: trace, ...rest } = on.record.parameters as Record<
      string,
      unknown
    >;
    expect(rest).toEqual(off.record.parameters);
    expect(trace).toMatchObject({
      requested_mode: GenerationJobName.TEXT_TO_VIDEO_KIE,
      delivered_mode: GenerationJobName.MINIMAX_H3_TEXT_TO_VIDEO,
      effective_provider: 'kie',
      effective_provider_fonte: 'registro_do_provedor',
      degraded: [
        { campo: 'resolucao', pedido: 'RES_1080P', entregue: 'RES_720P' },
      ],
      upscale: 'nao_pedido',
    });
    expect((trace as VosDelivery).provider_attempts).toEqual([
      {
        provider: 'kie',
        modelo: 'veo3_fast',
        resultado: 'falhou',
        motivo: expect.any(String),
      },
      { provider: 'kie', modelo: H3_T2V, resultado: 'ok' },
    ]);
  });

  it('chave on: destino sem anotação não herda o provider da criação (fica desconhecido)', async () => {
    const { record } = await divert('on', false);
    expect(record.parameters?.vos_delivery).toMatchObject({
      effective_provider: null,
      effective_provider_fonte: 'desconhecido',
    });
  });
});
