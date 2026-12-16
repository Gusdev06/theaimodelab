import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GenerationType, Resolution } from '@prisma/client';
import {
  FACE_SWAP_VIDEO_MODEL,
  HEAD_SWAP_MAX_INPUT_SECONDS,
  HEAD_SWAP_MODEL,
  HEAD_SWAP_MODEL_VARIANT,
  headSwapCredits,
  providerTasksOf,
  resolveMotionControlRequest,
  withProviderTask,
} from '../motion-control-engine';
import { HeadSwapRefusedError, WavespeedVideoProvider } from '../providers/wavespeed-video.provider';
import { ProviderFailureError } from '../errors/failure-reason';
import { Wan3KieError, WanProvider } from '../providers/wan.provider';
import { GenerationProcessor } from '../queue/generation.processor';
import type { MotionControlJobData } from '../queue/generation-queue.constants';
import { PlansService } from '../../plans/plans.service';
import { resolveFreeGenerationType } from '../../credits/credits.service';

/**
 * Troca só do rosto (head-swap, bancada SFW de 14/12/2026) e a retomada de tarefas pelo id guardado, que impede pagar
 * 2 vezes quando a fila repete o job.
 */
describe('head-swap: pedido, preço e grátis', () => {
  it('aceita 480p e 720p, recusa 1080p antes de cobrar; o texto fica só para o título da galeria', () => {
    const req = resolveMotionControlRequest({ engine: 'head-swap', resolution: '480p', prompt: '  Replace the person   in the video ' });
    expect(req).toEqual({
      engine: 'head-swap',
      mode: null,
      resolution: '480p',
      dbResolution: Resolution.RES_480P,
      prompt: 'Replace the person in the video',
    });
    expect(resolveMotionControlRequest({ engine: 'head-swap', prompt: '   ' }).prompt).toBeNull();
    expect(resolveMotionControlRequest({ engine: 'head-swap' }).resolution).toBe('720p');
    expect(() => resolveMotionControlRequest({ engine: 'head-swap', resolution: '1080p' })).toThrow(BadRequestException);
  });

  it('foto extra e voz só valem no Wan 3.0: no head-swap sumiriam depois de cobrar', () => {
    expect(() => resolveMotionControlRequest({ engine: 'head-swap', extra_images: ['AAAA'] })).toThrow(BadRequestException);
    expect(() => resolveMotionControlRequest({ engine: 'head-swap', speech_text: 'oi' })).toThrow(BadRequestException);
  });

  it('preço por segundo do vídeo de entrada, mínimo 3 s: 720p 300 cr/s, 480p 170 cr/s', async () => {
    expect(headSwapCredits(Resolution.RES_720P, 8)).toBe(2400);
    expect(headSwapCredits(Resolution.RES_480P, 8)).toBe(1360);
    expect(headSwapCredits(Resolution.RES_720P, 1.2)).toBe(900);
    expect(headSwapCredits(Resolution.RES_720P, 7.4)).toBe(2400);
    expect(headSwapCredits(Resolution.RES_720P, HEAD_SWAP_MAX_INPUT_SECONDS)).toBe(4500);
    const plans = Object.assign(Object.create(PlansService.prototype), { configService: { get: () => undefined } }) as PlansService;
    const price = (resolution: Resolution, seconds: number) =>
      plans.calculateGenerationCost(GenerationType.MOTION_CONTROL, resolution, seconds, false, 1, HEAD_SWAP_MODEL_VARIANT, true);
    expect(await price(Resolution.RES_720P, 8)).toBe(2400);
    expect(await price(Resolution.RES_480P, 8)).toBe(1360);
  });

  it('prejuízo zero: no crédito mais barato (US$ 0,0005) a margem fica acima do piso de 15%', () => {
    const cheapestCreditUsd = 0.0005;
    // cabeça + passe de rosto, preços da WaveSpeed de 14/12/2026
    const costUsdPerSecond = { [Resolution.RES_720P]: 0.08 + 0.01, [Resolution.RES_480P]: 0.04 + 0.01 } as const;
    for (const resolution of [Resolution.RES_720P, Resolution.RES_480P] as const) {
      for (const seconds of [3, 8, 15]) {
        const revenue = headSwapCredits(resolution, seconds) * cheapestCreditUsd;
        const cost = costUsdPerSecond[resolution] * seconds;
        expect(1 - cost / revenue).toBeGreaterThanOrEqual(0.15);
      }
    }
  });

  it('é pago sempre: a grátis do Motion Control não cobre o head-swap', () => {
    expect(resolveFreeGenerationType(GenerationType.MOTION_CONTROL, HEAD_SWAP_MODEL_VARIANT)).toBeNull();
    expect(resolveFreeGenerationType(GenerationType.MOTION_CONTROL, null)).not.toBeNull();
  });
});

describe('tarefas guardadas em parameters.provider_tasks', () => {
  it('lê só ids válidos e ignora lixo', () => {
    expect(providerTasksOf(null)).toEqual({});
    expect(providerTasksOf({ provider_tasks: 'x' })).toEqual({});
    expect(providerTasksOf({ provider_tasks: { head: 'p1', face: 7, kie: '', outro: 'z' } })).toEqual({ head: 'p1' });
  });

  it('soma o id sem apagar o resto do JSON', () => {
    const base = { resolution: '720p', engine: 'head-swap', provider_tasks: { head: 'p1' } };
    expect(withProviderTask(base, 'face', 'p2')).toEqual({
      resolution: '720p',
      engine: 'head-swap',
      provider_tasks: { head: 'p1', face: 'p2' },
    });
    expect(withProviderTask(null, 'kie', 't1')).toEqual({ provider_tasks: { kie: 't1' } });
  });
});

describe('WavespeedVideoProvider.generateHeadSwap', () => {
  const config = { get: (key: string, fallback?: string) => (key === 'WAVESPEED_API_KEY' ? 'chave-de-teste' : fallback) } as unknown as ConfigService;
  const input = { id: 'g1', videoUrl: 'https://s3.example/in.mp4', imageUrl: 'https://s3.example/her.jpg', resolution: '720p' as const };

  function build() {
    const provider = new WavespeedVideoProvider(config, {} as never);
    const create = jest.spyOn(provider as never, 'createPrediction' as never);
    const poll = jest.spyOn(provider as never, 'pollPrediction' as never);
    const upload = jest.spyOn(provider as never, 'downloadAndUpload' as never).mockResolvedValue('https://s3.example/out.mp4' as never);
    // consulta de previsão guardada: por padrão "em curso" (nenhum teste sai para a rede)
    const peek = jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({ ok: true, json: async () => ({ data: { id: 'x', status: 'processing' } }) } as never);
    return { provider, create, poll, upload, peek };
  }
  const failedPeek = (error = 'face not detected') => ({ ok: true, json: async () => ({ data: { id: 'x', status: 'failed', error } }) });

  it('cabeça e depois o passe de rosto sobre a saída da cabeça; guarda os 2 ids', async () => {
    const { provider, create, poll, upload } = build();
    create.mockResolvedValueOnce('head-1' as never).mockResolvedValueOnce('face-1' as never);
    poll.mockResolvedValueOnce('https://ws.example/head.mp4' as never).mockResolvedValueOnce('https://ws.example/face.mp4' as never);
    const saved: Array<[string, string]> = [];

    const result = await provider.generateHeadSwap({
      ...input,
      resume: { onPredictionCreated: async (stage, id) => void saved.push([stage, id]) },
    });

    const calls = create.mock.calls as unknown as Array<[string, Record<string, unknown>]>;
    expect(calls[0]).toEqual([HEAD_SWAP_MODEL, { video: input.videoUrl, face_image: input.imageUrl, resolution: '720p', seed: -1 }]);
    expect(calls[1]).toEqual([FACE_SWAP_VIDEO_MODEL, { video: 'https://ws.example/head.mp4', face_image: input.imageUrl }]);
    // a cabeça espera bem mais que o padrão (~9 min): 7 a 9 min só para 8 s na bancada
    const pollCalls = poll.mock.calls as unknown as Array<[string, string, number?]>;
    expect(pollCalls[0][0]).toBe('head-1');
    expect(pollCalls[0][2]).toBeGreaterThanOrEqual(600);
    expect(saved).toEqual([['head', 'head-1'], ['face', 'face-1']]);
    expect((upload.mock.calls[0] as unknown[])[0]).toBe('https://ws.example/face.mp4');
    expect(result).toEqual({ outputUrls: ['https://s3.example/out.mp4'], modelUsed: HEAD_SWAP_MODEL });
  });

  it('passe de rosto falhou com a cabeça pronta e paga: entrega a cabeça em vez de estornar', async () => {
    const { provider, create, poll, upload } = build();
    create.mockResolvedValueOnce('head-2' as never).mockResolvedValueOnce('face-2' as never);
    poll.mockResolvedValueOnce('https://ws.example/head.mp4' as never).mockRejectedValueOnce(new Error('face not found') as never);
    const result = await provider.generateHeadSwap(input);
    expect((upload.mock.calls[0] as unknown[])[0]).toBe('https://ws.example/head.mp4');
    expect(result.outputUrls).toEqual(['https://s3.example/out.mp4']);
  });

  it('cabeça com falha declarada (conteúdo, rosto não achado): recusa de vez e o rosto nem é criado', async () => {
    const { provider, create, poll, peek } = build();
    create.mockResolvedValueOnce('head-3' as never);
    poll.mockRejectedValueOnce(new Error('no face detected') as never);
    peek.mockResolvedValueOnce(failedPeek('no face detected') as never);
    const error = await provider.generateHeadSwap(input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HeadSwapRefusedError);
    expect((error as HeadSwapRefusedError).detail).toMatch(/head-3.*no face detected/);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('recusa por menor nunca vira desvio: sobe o erro original', async () => {
    const { provider, create, poll, peek } = build();
    create.mockResolvedValueOnce('head-4' as never);
    poll.mockRejectedValueOnce(new Error('moderation: sexual/minors') as never);
    peek.mockResolvedValueOnce(failedPeek('moderation: sexual/minors') as never);
    const error = await provider.generateHeadSwap(input).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(HeadSwapRefusedError);
    expect((error as Error).message).toMatch(/sexual\/minors/);
  });

  it('cabeça ainda em curso quando a espera acaba (ou rede): falha comum, a fila retoma a mesma previsão', async () => {
    const { provider, create, poll } = build();
    create.mockResolvedValueOnce('head-5' as never);
    poll.mockRejectedValueOnce(new Error('A geração de vídeo demorou mais que o esperado.') as never);
    const error = await provider.generateHeadSwap(input).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(HeadSwapRefusedError);
    expect((error as Error).message).toMatch(/demorou/);
  });

  it('pedido recusado na criação (400/422) = recusa de vez; 429, 5xx e rede = falha comum', async () => {
    for (const [detail, refused] of [
      ['422 {"message":"content policy"}', true],
      ['400 bad video', true],
      ['429 slow down', false],
      ['500 internal', false],
    ] as const) {
      const { provider, create } = build();
      create.mockRejectedValueOnce(new ProviderFailureError('Não foi possível gerar o vídeo agora.', detail) as never);
      const error = await provider.generateHeadSwap(input).catch((e: unknown) => e);
      expect(error instanceof HeadSwapRefusedError).toBe(refused);
    }
  });

  it('nova tentativa do job retoma a cabeça guardada que ainda pode entregar: não cria outra (não paga 2 vezes)', async () => {
    const { provider, create, poll, peek } = build();
    peek.mockResolvedValueOnce({ ok: true, json: async () => ({ data: { id: 'head-9', status: 'processing' } }) } as never);
    create.mockResolvedValueOnce('face-9' as never);
    poll.mockResolvedValueOnce('https://ws.example/head.mp4' as never).mockResolvedValueOnce('https://ws.example/face.mp4' as never);
    await provider.generateHeadSwap({ ...input, resume: { headPredictionId: 'head-9' } });
    const calls = create.mock.calls as unknown as Array<[string]>;
    expect(calls.map((c) => c[0])).toEqual([FACE_SWAP_VIDEO_MODEL]);
    expect((poll.mock.calls[0] as unknown[])[0]).toBe('head-9');
  });

  it('a WaveSpeed não conhece a guardada (404): cria outra', async () => {
    const { provider, create, poll, peek } = build();
    peek.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}) } as never);
    create.mockResolvedValueOnce('head-new' as never).mockResolvedValueOnce('face-new' as never);
    poll.mockResolvedValue('https://ws.example/x.mp4' as never);
    await provider.generateHeadSwap({ ...input, resume: { headPredictionId: 'head-8' } });
    expect((create.mock.calls[0] as unknown[])[0]).toBe(HEAD_SWAP_MODEL);
    expect((poll.mock.calls[0] as unknown[])[0]).toBe('head-new');
  });

  it('a cabeça guardada já falhou na tentativa anterior: é a mesma recusa, sem criar outra', async () => {
    const { provider, create, peek } = build();
    peek.mockResolvedValueOnce(failedPeek('nsfw content') as never);
    const error = await provider.generateHeadSwap({ ...input, resume: { headPredictionId: 'head-8' } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HeadSwapRefusedError);
    expect(create).not.toHaveBeenCalled();
  });

  it('o passe de rosto guardado já falhou: entrega a cabeça sem pagar outro passe', async () => {
    const { provider, create, poll, upload, peek } = build();
    peek
      .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { id: 'head-10', status: 'completed' } }) } as never)
      .mockResolvedValueOnce(failedPeek('face not found') as never);
    poll.mockResolvedValueOnce('https://ws.example/head.mp4' as never);
    await provider.generateHeadSwap({ ...input, resume: { headPredictionId: 'head-10', facePredictionId: 'face-10' } });
    expect(create).not.toHaveBeenCalled();
    expect(poll).toHaveBeenCalledTimes(1);
    expect((upload.mock.calls[0] as unknown[])[0]).toBe('https://ws.example/head.mp4');
  });

  it('consulta da guardada sem resposta (rede): retoma em vez de pagar outra', async () => {
    const { provider, create, poll, peek } = build();
    peek.mockRejectedValueOnce(new Error('ECONNRESET') as never);
    create.mockResolvedValueOnce('face-7' as never);
    poll.mockResolvedValue('https://ws.example/x.mp4' as never);
    await provider.generateHeadSwap({ ...input, resume: { headPredictionId: 'head-7' } });
    expect((poll.mock.calls[0] as unknown[])[0]).toBe('head-7');
  });

  it('erro ao guardar o id não derruba a geração', async () => {
    const { provider, create, poll } = build();
    create.mockResolvedValueOnce('head-6' as never).mockResolvedValueOnce('face-6' as never);
    poll.mockResolvedValue('https://ws.example/x.mp4' as never);
    const result = await provider.generateHeadSwap({
      ...input,
      resume: { onPredictionCreated: async () => Promise.reject(new Error('db down')) },
    });
    expect(result.outputUrls).toEqual(['https://s3.example/out.mp4']);
  });

  it('sem a chave da WaveSpeed recusa antes de criar a tarefa', async () => {
    const noKey = { get: (_key: string, fallback?: string) => fallback ?? '' } as unknown as ConfigService;
    const provider = new WavespeedVideoProvider(noKey, {} as never);
    const create = jest.spyOn(provider as never, 'createPrediction' as never);
    await expect(provider.generateHeadSwap(input)).rejects.toThrow();
    expect(create).not.toHaveBeenCalled();
  });
});

describe('troca de pessoa na kie: etapa do erro e retomada pelo id', () => {
  const config = { get: (_key: string, fallback?: string) => fallback ?? 'chave' } as unknown as ConfigService;
  const input = { id: 'g2', videoUrl: 'https://s3.example/in.mp4', imageUrl: 'https://s3.example/in.jpg', resolution: '720p' as const };

  it('createTask recusado = "create" (pode ir à WaveSpeed, nada cobrado)', async () => {
    const provider = new WanProvider(config, {} as never);
    jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({ ok: true, json: async () => ({ code: 402, msg: 'insufficient', data: null }) } as never);
    const error = await provider.generateWanAnimateReplace(input).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Wan3KieError);
    expect((error as Wan3KieError).stage).toBe('create');
  });

  it('falha declarada = "fail"; tempo esgotado ou download com a tarefa criada = "unknown" (não paga 2 vezes)', async () => {
    const provider = new WanProvider(config, {} as never);
    jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({ ok: true, json: async () => ({ code: 200, msg: 'ok', data: { taskId: 't7' } }) } as never);
    const poll = jest.spyOn(provider as never, 'pollTaskStatus' as never);

    poll.mockRejectedValueOnce(new Error('Wan Animate (kie) generation failed: content') as never);
    expect(((await provider.generateWanAnimateReplace(input).catch((e: unknown) => e)) as Wan3KieError).stage).toBe('fail');

    poll.mockRejectedValueOnce(new Error('Wan Animate (kie) generation timed out.') as never);
    const timedOut = (await provider.generateWanAnimateReplace(input).catch((e: unknown) => e)) as Wan3KieError;
    expect(timedOut.stage).toBe('unknown');
    expect(timedOut.message).toContain('t7');

    poll.mockResolvedValueOnce(['https://kie.example/out.mp4'] as never);
    jest.spyOn(provider as never, 'downloadAndUpload' as never).mockRejectedValueOnce(new Error('403') as never);
    expect(((await provider.generateWanAnimateReplace(input).catch((e: unknown) => e)) as Wan3KieError).stage).toBe('unknown');
  });

  it('guarda o id logo depois de criar e, na nova tentativa, retoma a tarefa viva sem criar outra', async () => {
    const provider = new WanProvider(config, {} as never);
    const fetchMock = jest.spyOn(provider as never, 'fetchWithTimeout' as never);
    jest.spyOn(provider as never, 'pollTaskStatus' as never).mockResolvedValue(['https://kie.example/out.mp4'] as never);
    jest.spyOn(provider as never, 'downloadAndUpload' as never).mockResolvedValue('https://s3.example/out.mp4' as never);

    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, msg: 'ok', data: { taskId: 't8' } }) } as never);
    const saved: string[] = [];
    await provider.generateWanAnimateReplace({ ...input, resume: { onTaskCreated: async (id) => void saved.push(id) } });
    expect(saved).toEqual(['t8']);

    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, msg: 'ok', data: { taskId: 't8', state: 'waiting' } }) } as never);
    await provider.generateWanAnimateReplace({ ...input, resume: { taskId: 't8' } });
    const urls = (fetchMock.mock.calls as unknown as Array<[string]>).map((c) => c[0]);
    expect(urls).toEqual(['https://api.kie.ai/api/v1/jobs/recordInfo?taskId=t8']);
  });

  it('a guardada falhou de vez (nada cobrado): cria outra', async () => {
    const provider = new WanProvider(config, {} as never);
    const fetchMock = jest.spyOn(provider as never, 'fetchWithTimeout' as never);
    jest.spyOn(provider as never, 'pollTaskStatus' as never).mockResolvedValue(['https://kie.example/out.mp4'] as never);
    jest.spyOn(provider as never, 'downloadAndUpload' as never).mockResolvedValue('https://s3.example/out.mp4' as never);
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, msg: 'ok', data: { taskId: 't9', state: 'fail' } }) } as never)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ code: 200, msg: 'ok', data: { taskId: 't10' } }) } as never);
    await provider.generateWanAnimateReplace({ ...input, resume: { taskId: 't9' } });
    const urls = (fetchMock.mock.calls as unknown as Array<[string]>).map((c) => c[0]);
    expect(urls[1]).toBe('https://api.kie.ai/api/v1/jobs/createTask');
  });
});

describe('processador: troca de pessoa na kie e head-swap', () => {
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
    (processor as unknown as { processMotionControl: (d: MotionControlJobData) => Promise<void> }).processMotionControl(data);

  function build(overrides: { kie?: jest.Mock; headSwap?: jest.Mock; parameters?: unknown; status?: string } = {}) {
    const processor = Object.create(GenerationProcessor.prototype) as GenerationProcessor;
    const wavespeed = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/ws.mp4'], modelUsed: 'wavespeed-ai/wan-2.2/animate' });
    const completeGeneration = jest.fn().mockResolvedValue(undefined);
    const update = jest.fn().mockResolvedValue(undefined);
    Object.assign(processor, {
      logger: { log: jest.fn(), warn: jest.fn() },
      markProcessingStarted: jest.fn().mockResolvedValue(undefined),
      completeGeneration,
      wavespeedVideoProvider: { generateWanAnimate: wavespeed, generateHeadSwap: overrides.headSwap ?? jest.fn() },
      wanProvider: { generateWanAnimateReplace: overrides.kie ?? jest.fn() },
      configService: { get: (key: string) => (key === 'WAN_ANIMATE_PROVIDER' ? 'kie' : undefined) },
      prisma: {
        generation: {
          findUnique: jest.fn().mockResolvedValue({ status: overrides.status ?? 'PROCESSING', parameters: overrides.parameters ?? null }),
          update,
        },
      },
    });
    return { processor, wavespeed, completeGeneration, update };
  }

  it('kie recusou ou declarou falha = a mesma troca na WaveSpeed', async () => {
    for (const stage of ['create', 'fail'] as const) {
      const { processor, wavespeed } = build({ kie: jest.fn().mockRejectedValue(new Wan3KieError('x', stage)) });
      await run(processor, { ...base, engine: 'wan-replace' } as MotionControlJobData);
      expect(wavespeed).toHaveBeenCalledTimes(1);
    }
  });

  it('tarefa criada sem resposta clara não vai à WaveSpeed: a fila tenta de novo e retoma a tarefa', async () => {
    const kie = jest.fn().mockRejectedValue(new Wan3KieError('timed out (task t1)', 'unknown'));
    const { processor, wavespeed } = build({ kie, parameters: { provider_tasks: { kie: 't1' } } });
    await expect(run(processor, { ...base, engine: 'wan-replace' } as MotionControlJobData)).rejects.toThrow(/timed out/);
    expect(wavespeed).not.toHaveBeenCalled();
    expect(kie).toHaveBeenCalledWith(expect.objectContaining({ resume: expect.objectContaining({ taskId: 't1' }) }));
  });

  it('head-swap: roda as duas etapas na WaveSpeed com as previsões guardadas e guarda as novas', async () => {
    const headSwap = jest.fn(async (args: { resume: { onPredictionCreated: (s: 'head' | 'face', id: string) => Promise<void> } }) => {
      await args.resume.onPredictionCreated('face', 'face-1');
      return { outputUrls: ['https://s3.example/hs.mp4'], modelUsed: HEAD_SWAP_MODEL };
    });
    const { processor, completeGeneration, update, wavespeed } = build({
      headSwap,
      parameters: { engine: 'head-swap', provider_tasks: { head: 'head-1' } },
    });
    await run(processor, { ...base, engine: 'head-swap', resolution: '480p' } as MotionControlJobData);
    expect(headSwap).toHaveBeenCalledWith(
      expect.objectContaining({ resolution: '480p', resume: expect.objectContaining({ headPredictionId: 'head-1', facePredictionId: null }) }),
    );
    expect(update).toHaveBeenCalledWith({
      where: { id: 'g9' },
      data: { parameters: { engine: 'head-swap', provider_tasks: { head: 'head-1', face: 'face-1' } } },
    });
    expect(wavespeed).not.toHaveBeenCalled();
    expect(completeGeneration).toHaveBeenCalledWith('g9', expect.objectContaining({ modelUsed: HEAD_SWAP_MODEL }), expect.anything());
  });

  it('head-swap recusado de vez: a troca de pessoa SÓ na kie (retoma a tarefa guardada), nunca outro modelo da WaveSpeed', async () => {
    const kie = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/kie.mp4'], modelUsed: 'wan/2-2-animate-replace' });
    const { processor, wavespeed, completeGeneration } = build({
      headSwap: jest.fn().mockRejectedValue(new HeadSwapRefusedError('a cabeça head-1 falhou: nsfw')),
      kie,
      parameters: { provider_tasks: { head: 'head-1', kie: 't5' } },
    });
    await run(processor, { ...base, engine: 'head-swap' } as MotionControlJobData);
    expect(kie).toHaveBeenCalledWith(expect.objectContaining({ resolution: '720p', resume: expect.objectContaining({ taskId: 't5' }) }));
    expect(wavespeed).not.toHaveBeenCalled();
    expect(completeGeneration).toHaveBeenCalledWith('g9', expect.objectContaining({ modelUsed: 'wan/2-2-animate-replace' }), expect.anything());
  });

  it('head-swap recusado com arquivo grande demais para a kie: sobe a recusa (a fila estorna)', async () => {
    const kie = jest.fn();
    const { processor } = build({ headSwap: jest.fn().mockRejectedValue(new HeadSwapRefusedError('x')), kie });
    await expect(run(processor, { ...base, engine: 'head-swap', videoBytes: 50_000_000 } as MotionControlJobData)).rejects.toBeInstanceOf(
      HeadSwapRefusedError,
    );
    expect(kie).not.toHaveBeenCalled();
  });

  it('head-swap com falha comum (rede, tempo) não desvia; geração já encerrada pelo vigia também não', async () => {
    const kie = jest.fn();
    const common = build({ headSwap: jest.fn().mockRejectedValue(new Error('rede caiu')), kie });
    await expect(run(common.processor, { ...base, engine: 'head-swap' } as MotionControlJobData)).rejects.toThrow(/rede caiu/);
    const closed = build({ headSwap: jest.fn().mockRejectedValue(new HeadSwapRefusedError('x')), kie, status: 'FAILED' });
    await run(closed.processor, { ...base, engine: 'head-swap' } as MotionControlJobData);
    expect(kie).not.toHaveBeenCalled();
    expect(closed.completeGeneration).not.toHaveBeenCalled();
  });

  describe('banco oscila na hora do id guardado (TKT-557)', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const findUniqueOf = (processor: GenerationProcessor) =>
      (processor as unknown as { prisma: { generation: { findUnique: jest.Mock } } }).prisma.generation.findUnique;

    it('leitura falha uma vez: repete e retoma a tarefa paga', async () => {
      const headSwap = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/hs.mp4'], modelUsed: HEAD_SWAP_MODEL });
      const { processor } = build({ headSwap, parameters: { provider_tasks: { head: 'head-1' } } });
      findUniqueOf(processor).mockRejectedValueOnce(new Error('conexão caiu'));
      const done = run(processor, { ...base, engine: 'head-swap' } as MotionControlJobData);
      await jest.runAllTimersAsync();
      await done;
      expect(headSwap).toHaveBeenCalledTimes(1);
      expect(headSwap).toHaveBeenCalledWith(expect.objectContaining({ resume: expect.objectContaining({ headPredictionId: 'head-1' }) }));
    });

    it('leitura segue falhando: sobe o erro e não chama provedor nenhum', async () => {
      for (const engine of ['head-swap', 'wan-replace'] as const) {
        const headSwap = jest.fn();
        const kie = jest.fn();
        const { processor, wavespeed } = build({ headSwap, kie });
        findUniqueOf(processor).mockRejectedValue(new Error('banco fora'));
        const outcome = expect(run(processor, { ...base, engine } as MotionControlJobData)).rejects.toThrow(/banco fora/);
        await jest.runAllTimersAsync();
        await outcome;
        expect(headSwap).not.toHaveBeenCalled();
        expect(kie).not.toHaveBeenCalled();
        expect(wavespeed).not.toHaveBeenCalled();
      }
    });

    it('gravação do id falha uma vez: repete e guarda', async () => {
      const headSwap = jest.fn(async (args: { resume: { onPredictionCreated: (s: 'head' | 'face', id: string) => Promise<void> } }) => {
        await args.resume.onPredictionCreated('head', 'head-2');
        return { outputUrls: ['https://s3.example/hs.mp4'], modelUsed: HEAD_SWAP_MODEL };
      });
      const { processor, update, completeGeneration } = build({ headSwap });
      update.mockRejectedValueOnce(new Error('conexão caiu'));
      const done = run(processor, { ...base, engine: 'head-swap' } as MotionControlJobData);
      await jest.runAllTimersAsync();
      await done;
      expect(update).toHaveBeenCalledTimes(2);
      expect(update).toHaveBeenLastCalledWith({ where: { id: 'g9' }, data: { parameters: { provider_tasks: { head: 'head-2' } } } });
      expect(completeGeneration).toHaveBeenCalledTimes(1);
    });
  });
});
