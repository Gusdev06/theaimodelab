import { ConfigService } from '@nestjs/config';
import {
  DELIVERY_TRACE_FLAG,
  PERSON_SWAP_KIE_MODE,
  SAFETY_FALLBACK_MODE,
  buildDeliveryTrace,
  degradationBetween,
  deliveryModeOf,
  deliveryTraceEnabled,
  divertModeOf,
  fallbackDegradation,
  isDeliveryTraceActive,
  noteDeliveredMode,
  noteDivert,
  noteProviderFailure,
  noteProviderRun,
  noteSafetyFallback,
  noteUpscale,
  runTracedIfEnabled,
  shouldStampDeliveryTrace,
  stampDeliveryTrace,
  type VosDelivery,
} from './delivery-trace';
import {
  FACE_SWAP_VIDEO_MODEL,
  HEAD_SWAP_MODEL,
  WAN_ANIMATE_MODEL,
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

/** Config com a chave como o processador lê (`configService.get('VOS_DELIVERY_TRACE', 'off')`). */
const flagConfig = (value?: string) => ({
  get: (key: string, fallback?: string) =>
    key === DELIVERY_TRACE_FLAG ? (value ?? fallback) : fallback,
});
/** A trilha é aberta pelo mesmo caminho do processador, com a chave ligada (não por `runWithDeliveryTrace` direto). */
const traceOn = flagConfig('on');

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
    await runTracedIfEnabled(traceOn, 'head-swap', async () => {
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
    const result = await runTracedIfEnabled(
      flagConfig('off'),
      'head-swap',
      async () => {
        expect(isDeliveryTraceActive()).toBe(false);
        return build(true).generateHeadSwap(input);
      },
    );
    expect(result).toEqual({
      outputUrls: ['https://s3.example/out.mp4'],
      modelUsed: HEAD_SWAP_MODEL,
    });
  });

  it('chave on: passe de rosto falhou = delivered_mode head_only e a tentativa do rosto gravada', async () => {
    let trace: VosDelivery | undefined;
    const result = await runTracedIfEnabled(traceOn, 'head-swap', async () => {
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
    await runTracedIfEnabled(traceOn, 'head-swap', async () => {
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
  /** Mesmo caminho do `dispatchWithFallback`: a trilha só abre se a chave do processador estiver on. */
  const run = (processor: GenerationProcessor, data: MotionControlJobData) =>
    runTracedIfEnabled(
      (
        processor as unknown as {
          configService: { get: (k: string, f?: string) => unknown };
        }
      ).configService,
      deliveryModeOf(GenerationJobName.MOTION_CONTROL, data),
      () =>
        (
          processor as unknown as {
            processMotionControl: (d: MotionControlJobData) => Promise<void>;
          }
        ).processMotionControl(data),
    );

  function build(overrides: {
    kie?: jest.Mock;
    headSwap?: jest.Mock;
    wavespeed?: jest.Mock;
    flag?: string;
    parameters?: Record<string, unknown> | null;
  }) {
    const processor = Object.create(
      GenerationProcessor.prototype,
    ) as GenerationProcessor;
    const traces: VosDelivery[] = [];
    const env: Record<string, string> = {
      WAN_ANIMATE_PROVIDER: 'kie',
      ...(overrides.flag === undefined
        ? {}
        : { [DELIVERY_TRACE_FLAG]: overrides.flag }),
    };
    const configService = {
      get: (key: string, fallback?: string) => env[key] ?? fallback,
    };
    // como o completeGeneration real: só monta o registro com a chave on E a trilha aberta
    const completeGeneration = jest.fn(
      async (_id: string, result: { modelUsed: string }) => {
        if (shouldStampDeliveryTrace(configService))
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
          jest.fn().mockResolvedValue({
            outputUrls: ['https://s3.example/ws.mp4'],
            modelUsed: 'wavespeed-ai/wan-2.2/animate',
          }),
        generateHeadSwap: overrides.headSwap ?? jest.fn(),
      },
      wanProvider: { generateWanAnimateReplace: overrides.kie ?? jest.fn() },
      configService,
      prisma: {
        generation: {
          findUnique: jest.fn().mockResolvedValue({
            status: 'PROCESSING',
            parameters: overrides.parameters ?? null,
          }),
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
    kie: jest.fn().mockResolvedValue({
      outputUrls: ['https://s3.example/kie.mp4'],
      modelUsed: 'wan/2-2-animate-replace',
    }),
  });

  it('chave off: mesmo caminho de hoje, nenhuma trilha e nenhum registro montado', async () => {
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
    expect(traces).toEqual([]);
  });

  it('chave on: requested head-swap, delivered person-swap-kie, recusa da WaveSpeed gravada', async () => {
    const { processor, traces } = build({ ...refusedThenKie(), flag: 'on' });
    await run(processor, {
      ...base,
      engine: 'head-swap',
    } as MotionControlJobData);
    expect(traces[0]).toMatchObject({
      requested_mode: 'head-swap',
      delivered_mode: PERSON_SWAP_KIE_MODE,
    });
    expect(traces[0].provider_attempts[0]).toEqual({
      provider: 'wavespeed',
      modelo: HEAD_SWAP_MODEL,
      resultado: 'falhou',
      motivo: expect.stringContaining('nsfw'),
    });
  });

  it('retry com a tarefa da kie guardada (E06-R4): off igual a hoje; on grava a recusa da tentativa anterior', async () => {
    const stored = { provider_tasks: { head: 'head-1', kie: 'kie-task-1' } };
    const off = build({ ...refusedThenKie(), parameters: stored });
    await run(off.processor, {
      ...base,
      engine: 'head-swap',
    } as MotionControlJobData);
    expect(off.traces).toEqual([]);

    const on = build({ ...refusedThenKie(), parameters: stored, flag: 'on' });
    await run(on.processor, {
      ...base,
      engine: 'head-swap',
    } as MotionControlJobData);
    // a WaveSpeed não é chamada de novo nos dois casos (a decisão de desviar já foi tomada)
    for (const ctx of [off, on]) {
      const ws = (
        ctx.processor as unknown as {
          wavespeedVideoProvider: { generateHeadSwap: jest.Mock };
        }
      ).wavespeedVideoProvider.generateHeadSwap;
      expect(ws).not.toHaveBeenCalled();
    }
    expect(on.traces[0]).toMatchObject({
      requested_mode: 'head-swap',
      delivered_mode: PERSON_SWAP_KIE_MODE,
    });
    expect(on.traces[0].provider_attempts).toEqual([
      {
        provider: 'wavespeed',
        modelo: HEAD_SWAP_MODEL,
        resultado: 'falhou',
        motivo: expect.stringContaining('tentativa anterior'),
      },
      { provider: null, modelo: 'wan/2-2-animate-replace', resultado: 'ok' },
    ]);
  });

  it('chave on: troca de pessoa, kie falhou e a WaveSpeed entregou = fornecedor efetivo do createPrediction real (TRD-13)', async () => {
    // WavespeedVideoProvider real: a anotação sai do createPrediction; só a rede (fetch), a espera e o upload são falsos
    const provider = new WavespeedVideoProvider(
      {
        get: (key: string, fallback?: string) =>
          key === 'WAVESPEED_API_KEY' ? 'ws-teste' : fallback,
      } as unknown as ConfigService,
      {} as never,
    );
    const fetchSpy = jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({
        ok: true,
        json: async () => ({ data: { id: 'ws-pred-1' } }),
      } as never);
    jest
      .spyOn(provider as never, 'pollPrediction' as never)
      .mockResolvedValue('https://ws.example/wan.mp4' as never);
    jest
      .spyOn(provider as never, 'downloadAndUpload' as never)
      .mockResolvedValue('https://s3.example/ws.mp4' as never);
    const { processor, traces } = build({
      flag: 'on',
      kie: jest
        .fn()
        .mockRejectedValue(
          new Wan3KieError('createTask failed: insufficient', 'create'),
        ),
      wavespeed: jest.fn((i: never) => provider.generateWanAnimate(i)),
    });
    await run(processor, {
      ...base,
      engine: 'wan-replace',
    } as MotionControlJobData);
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining(WAN_ANIMATE_MODEL),
      expect.anything(),
      expect.any(Number),
    );
    expect(traces[0]).toMatchObject({
      requested_mode: 'wan-replace',
      delivered_mode: 'wan-replace',
      effective_provider: 'wavespeed',
      effective_provider_fonte: 'registro_do_provedor',
    });
    expect(traces[0].provider_attempts).toEqual([
      {
        provider: 'kie',
        modelo: null,
        resultado: 'falhou',
        motivo: expect.stringContaining('insufficient'),
      },
      { provider: 'wavespeed', modelo: WAN_ANIMATE_MODEL, resultado: 'ok' },
    ]);
    jest.restoreAllMocks();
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
    await runTracedIfEnabled(
      traceOn,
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
    await runTracedIfEnabled(
      traceOn,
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
    await runTracedIfEnabled(
      traceOn,
      GenerationJobName.TEXT_TO_VIDEO_KIE,
      async () => {
        const out = await build('https://kie.example/1080.mp4').submit('1080p');
        ok = buildDeliveryTrace({ modelUsed: out.modelUsed });
      },
    );
    expect(ok).toMatchObject({ upscale: 'ok', degraded: [] });

    let plain: VosDelivery | undefined;
    await runTracedIfEnabled(
      traceOn,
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
  return { processor, record, prisma, complete, configService };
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
    const { complete, record, configService } = setupProcessor('on');
    await runTracedIfEnabled(
      configService,
      GenerationJobName.TEXT_TO_VIDEO_KIE,
      () =>
        complete({
          outputUrls: ['https://s3.example/v.mp4'],
          modelUsed: 'veo3_fast',
        }),
    );
    expect(record.status).toBe('COMPLETED');
    expect(record.parameters?.provider).toBe('kie');
    expect(record.parameters?.vos_delivery).toMatchObject({
      versao: 1,
      requested_mode: GenerationJobName.TEXT_TO_VIDEO_KIE,
      effective_provider: 'kie',
      effective_provider_fonte: 'criacao',
      upscale: 'nao_pedido',
    });
  });

  it('chave on fora de uma trilha (E06-R1): não grava registro vazio; leituras e escrita iguais ao off', async () => {
    const { prisma, complete, record } = setupProcessor('on');
    await complete({
      outputUrls: ['https://s3.example/v.mp4'],
      modelUsed: 'veo3_fast',
    });
    expect(prisma.generation.findUnique).toHaveBeenCalledTimes(2);
    expect(record.parameters).toEqual({ provider: 'kie' });
  });
});

describe('executores diretos abrem a trilha (E06-R1)', () => {
  afterEach(() => jest.restoreAllMocks());

  const talkingAvatar = {
    generationId: 'gen-1',
    userId: 'user-1',
    creditsConsumed: 300,
    usedFreeGeneration: false,
    text: 'oi',
    voiceId: 'v1',
    imageUrl: 'https://s3.example/her.jpg',
  };

  async function runDirect(flag: string | undefined) {
    const ctx = setupProcessor(flag);
    ctx.record.parameters = { provider: 'wavespeed' };
    // o processTalkingAvatar real chama o OmniHuman; aqui só a conclusão, com o modelo que ele grava
    jest
      .spyOn(ctx.processor as never, 'processTalkingAvatar' as never)
      .mockImplementation((async () => {
        noteProviderRun('wavespeed', 'bytedance/omnihuman-2');
        await ctx.complete({
          outputUrls: ['https://s3.example/avatar.mp4'],
          modelUsed: 'bytedance/omnihuman-2',
        });
      }) as never);
    await ctx.processor.runTalkingAvatarDirectly(talkingAvatar as never);
    return ctx;
  }

  it('chave off: conclui como hoje e não grava vos_delivery', async () => {
    const { record } = await runDirect(undefined);
    expect(record.status).toBe('COMPLETED');
    expect(record.parameters).toEqual({ provider: 'wavespeed' });
  });

  it('chave on: requested_mode = talking-avatar e o fornecedor anotado pelo provedor', async () => {
    const { record } = await runDirect('on');
    expect(record.status).toBe('COMPLETED');
    expect(record.parameters?.vos_delivery).toMatchObject({
      requested_mode: 'talking-avatar',
      delivered_mode: 'talking-avatar',
      effective_provider: 'wavespeed',
      effective_provider_fonte: 'registro_do_provedor',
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

  it('ponta a ponta (E06-R5): chave on, dispatch real do MiniMax H3 e o fornecedor efetivo vindo do provedor real', async () => {
    async function endToEnd(flag: string | undefined) {
      const ctx = setupProcessor(flag);
      // WavespeedVideoProvider real (kie recusa no início, WaveSpeed entrega); só rede, espera e upload são falsos
      const provider = new WavespeedVideoProvider(
        {
          get: (key: string, fallback?: string) =>
            ({
              WAVESPEED_API_KEY: 'ws-teste',
              NANO_BANANA_API_KEY: 'kie-teste',
              MINIMAX_H3_PROVIDER: 'kie',
              MINIMAX_H3_KIE_FALLBACK: 'tecnico',
            })[key] ?? fallback,
        } as unknown as ConfigService,
        {} as never,
      );
      (provider as unknown as { kieMinimaxH3: unknown }).kieMinimaxH3 = {
        createTask: jest
          .fn()
          .mockRejectedValue(
            new Error('kie createTask 402 saldo insuficiente'),
          ),
        waitForResult: jest.fn(),
      };
      jest
        .spyOn(provider as never, 'fetchWithTimeout' as never)
        .mockResolvedValue({
          ok: true,
          json: async () => ({ data: { id: 'ws-1' } }),
        } as never);
      jest
        .spyOn(provider as never, 'pollPrediction' as never)
        .mockResolvedValue('https://ws.example/h3.mp4' as never);
      jest
        .spyOn(provider as never, 'downloadAndUpload' as never)
        .mockResolvedValue('https://s3.example/h3.mp4' as never);
      (
        ctx.processor as unknown as { wavespeedVideoProvider: unknown }
      ).wavespeedVideoProvider = provider;
      // só a 1ª chamada (o Veo) é falsa; o desvio passa pelo dispatch real até o provedor
      jest.spyOn(ctx.processor, 'dispatch').mockImplementationOnce(async () => {
        throw new Error(
          'Veo generation failed: internal error, please try again later.',
        );
      });
      await ctx.processor.dispatchWithFallback(
        GenerationJobName.TEXT_TO_VIDEO_KIE,
        veoJob as never,
        { queued: true },
      );
      return ctx;
    }
    const off = await endToEnd(undefined);
    expect(off.record.status).toBe('COMPLETED');
    expect(off.record.parameters).not.toHaveProperty('vos_delivery');
    jest.restoreAllMocks();
    const on = await endToEnd('on');
    const { vos_delivery: trace, ...rest } = on.record.parameters as Record<
      string,
      unknown
    >;
    expect(rest).toEqual(off.record.parameters);
    expect(trace).toMatchObject({
      requested_mode: GenerationJobName.TEXT_TO_VIDEO_KIE,
      delivered_mode: GenerationJobName.MINIMAX_H3_TEXT_TO_VIDEO,
      effective_provider: 'wavespeed',
      effective_provider_fonte: 'registro_do_provedor',
    });
    expect((trace as VosDelivery).provider_attempts).toEqual([
      {
        provider: 'kie',
        modelo: 'veo3_fast',
        resultado: 'falhou',
        motivo: expect.any(String),
      },
      {
        provider: 'kie',
        modelo: H3_T2V,
        resultado: 'falhou',
        motivo: expect.stringContaining('402'),
      },
      { provider: 'wavespeed', modelo: H3_T2V, resultado: 'ok' },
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

// ─── Revisão adversarial (E06-R2, R3, R4, R6) ────────────────────

describe('E06-R2 · desvio interno para o Unlocked (fallbackToSeedream) não fica como "criação"', () => {
  afterEach(() => jest.restoreAllMocks());

  async function seedreamFallback(traced: boolean) {
    const ctx = setupProcessor(traced ? 'on' : undefined);
    ctx.record.parameters = { provider: 'theaimodelab' };
    const generateImage = jest.fn(async () => ({
      outputUrls: ['https://s3.example/sd.png'],
      engine: 'pro',
    }));
    (
      ctx.processor as unknown as { seedreamProvider: unknown }
    ).seedreamProvider = { generateImage };
    const call = () =>
      (
        ctx.processor as unknown as {
          fallbackToSeedream: (
            id: string,
            prompt: string,
            aspect: string | undefined,
            err: unknown,
            context: string,
          ) => Promise<{ outputUrls: string[]; modelUsed: string }>;
        }
      ).fallbackToSeedream(
        'gen-1',
        'woman in a red dress',
        '9:16',
        new Error('blocked by safety system'),
        'gpt-image',
      );
    let trace: VosDelivery | undefined;
    const result = await runTracedIfEnabled(
      ctx.configService,
      GenerationJobName.IMAGE,
      async () => {
        const out = await call();
        if (isDeliveryTraceActive())
          trace = buildDeliveryTrace({
            modelUsed: out.modelUsed,
            storedProvider: 'theaimodelab',
          });
        return out;
      },
    );
    return { ...ctx, result, trace, generateImage };
  }

  it('chave off: mesmo resultado e mesma marca de hoje, sem trilha', async () => {
    const off = await seedreamFallback(false);
    expect(off.result).toEqual({
      outputUrls: ['https://s3.example/sd.png'],
      modelUsed: SAFETY_FALLBACK_MODE,
    });
    expect(off.trace).toBeUndefined();
    expect(off.record.parameters).toMatchObject({
      seedreamSafetyFallback: true,
      seedreamFallbackFrom: 'gpt-image',
    });
  });

  it('chave on: tentativa original falha, entrega do desvio, fonte "desconhecido" (não "criacao")', async () => {
    const off = await seedreamFallback(false);
    jest.restoreAllMocks();
    const on = await seedreamFallback(true);
    expect(on.result).toEqual(off.result);
    expect(on.record.parameters).toEqual(off.record.parameters);
    expect(on.trace).toMatchObject({
      requested_mode: GenerationJobName.IMAGE,
      delivered_mode: SAFETY_FALLBACK_MODE,
      effective_provider: null,
      effective_provider_fonte: 'desconhecido',
    });
    expect(on.trace!.provider_attempts).toEqual([
      {
        provider: null,
        modelo: null,
        resultado: 'falhou',
        motivo: expect.stringContaining('gpt-image'),
      },
      { provider: null, modelo: SAFETY_FALLBACK_MODE, resultado: 'ok' },
    ]);
  });

  it('fora da trilha (chave off) a anotação é no-op', () => {
    noteSafetyFallback('gpt-image', new Error('blocked'));
    expect(buildDeliveryTrace({ modelUsed: 'x' }).delivered_mode).toBeNull();
  });
});

describe('E06-R3 · upscale falho da tentativa abandonada não vai para a entrega do desvio', () => {
  it('Veo 1080p com upscale falho, depois desvio para o MiniMax: upscale e degradação ficam na tentativa do Veo', async () => {
    let trace: VosDelivery | undefined;
    await runTracedIfEnabled(
      traceOn,
      GenerationJobName.TEXT_TO_VIDEO_KIE,
      async () => {
        noteUpscale('1080p', false);
        noteDivert(() => ({
          fromModel: 'veo3_fast',
          fromProvider: 'kie',
          reason: 'provider_error',
          toMode: GenerationJobName.MINIMAX_H3_TEXT_TO_VIDEO,
          degraded: [
            { campo: 'resolucao', pedido: 'RES_1080P', entregue: 'RES_720P' },
          ],
        }));
        noteProviderRun('kie', H3_T2V);
        trace = buildDeliveryTrace({ modelUsed: H3_T2V });
      },
    );
    expect(trace).toMatchObject({
      upscale: 'nao_pedido',
      degraded: [
        { campo: 'resolucao', pedido: 'RES_1080P', entregue: 'RES_720P' },
      ],
    });
    expect(trace!.provider_attempts[0]).toEqual({
      provider: 'kie',
      modelo: 'veo3_fast',
      resultado: 'falhou',
      motivo: 'provider_error',
      upscale: 'falhou',
    });
  });

  it('sem desvio, o upscale falho continua na entrega (TRO-04 inalterado)', async () => {
    let trace: VosDelivery | undefined;
    await runTracedIfEnabled(
      traceOn,
      GenerationJobName.TEXT_TO_VIDEO_KIE,
      async () => {
        noteUpscale('1080p', false);
        noteProviderRun('kie', 'veo3_fast');
        trace = buildDeliveryTrace({ modelUsed: 'veo3_fast' });
      },
    );
    expect(trace).toMatchObject({
      upscale: 'falhou',
      degraded: [{ campo: 'upscale', pedido: '1080p', entregue: 'base' }],
    });
  });
});

describe('E06-R4 · desvio que falhou numa tentativa anterior da fila', () => {
  const priorFailed = {
    provider: 'kie',
    fallbackAttempt: {
      from: 'veo3_fast',
      to: 'wavespeed-minimax-h3',
      kind: 'provider',
      reason: 'provider_error',
      originalError: 'Veo generation failed',
      failed: 'MiniMax H3 timeout',
    },
  };

  it('o retry que entrega pelo original grava as 2 tentativas falhas que estão em parameters.fallbackAttempt', async () => {
    const prisma = {
      generation: {
        findUnique: jest.fn(async () => ({ parameters: { ...priorFailed } })),
      },
    };
    const updateData: Record<string, unknown> = { status: 'COMPLETED' };
    await runTracedIfEnabled(
      traceOn,
      GenerationJobName.TEXT_TO_VIDEO_KIE,
      async () => {
        noteProviderRun('kie', 'veo3_fast');
        await stampDeliveryTrace(prisma, 'gen-1', updateData, 'veo3_fast');
      },
    );
    const params = updateData.parameters as Record<string, unknown>;
    expect(params.fallbackAttempt).toEqual(priorFailed.fallbackAttempt);
    expect((params.vos_delivery as VosDelivery).provider_attempts).toEqual([
      {
        provider: 'kie',
        modelo: 'veo3_fast',
        resultado: 'falhou',
        motivo: expect.stringContaining('tentativa anterior'),
      },
      {
        provider: null,
        modelo: 'wavespeed-minimax-h3',
        resultado: 'falhou',
        motivo: expect.stringContaining('MiniMax H3 timeout'),
      },
      { provider: 'kie', modelo: 'veo3_fast', resultado: 'ok' },
    ]);
  });

  it('desvio desta tentativa (ainda em curso, sem "failed") não é contado 2 vezes', () => {
    const { failed: _failed, ...running } = priorFailed.fallbackAttempt;
    void _failed;
    const trace = buildDeliveryTrace({
      modelUsed: 'x',
      storedParams: { provider: 'kie', fallbackAttempt: running },
    });
    expect(trace.provider_attempts).toHaveLength(1);
  });
});

describe('E06-R6 · um rótulo só para a troca de pessoa na kie', () => {
  it('reserva do desvio (wan-replace com trava kie) = person-swap-kie; o resto segue o motor ou o job', () => {
    expect(
      divertModeOf(GenerationJobName.MOTION_CONTROL, {
        engine: 'wan-replace',
        providerLock: 'kie',
      }),
    ).toBe(PERSON_SWAP_KIE_MODE);
    expect(
      divertModeOf(GenerationJobName.MOTION_CONTROL, { engine: 'wan-replace' }),
    ).toBe('wan-replace');
    expect(divertModeOf(GenerationJobName.MINIMAX_H3_TEXT_TO_VIDEO, {})).toBe(
      GenerationJobName.MINIMAX_H3_TEXT_TO_VIDEO,
    );
  });
});
