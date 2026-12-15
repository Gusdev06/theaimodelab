import { ConfigService } from '@nestjs/config';
import { HEAD_SWAP_MODEL } from '../motion-control-engine';
import { HeadSwapRefusedError, WavespeedVideoProvider } from '../providers/wavespeed-video.provider';
import { GenerationProcessor } from '../queue/generation.processor';
import type { MotionControlJobData } from '../queue/generation-queue.constants';
import * as headSwapCheck from '../utils/head-swap-check.util';
import { classifyHeadSwap, measureFramePair } from '../utils/head-swap-check.util';

/**
 * Conferência da cabeça pronta (bancada 18+ de 14/12/2026): rosto colado em retângulo (molde C058) e troca que não mudou
 * nada (molde C073) viram recusa e seguem na troca de pessoa da kie, antes de pagar o passe de rosto.
 * Os limiares vieram dos vídeos reais (12 pares de quadros cada); aqui os quadros são desenhados.
 */

const WIDTH = 288;
const HEIGHT = 512;

/** Cena com textura suave (gradiente + ondas), como um quarto ou pele: sem bordas retas fortes. */
function scene(seed = 0): Uint8Array {
  const frame = new Uint8Array(WIDTH * HEIGHT);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      frame[y * WIDTH + x] = Math.round(110 + 40 * Math.sin((x + seed) / 23) * Math.cos((y - seed) / 31) + y / 12);
    }
  }
  return frame;
}

/** Retângulo escuro com um "rosto" claro no meio, colado por cima (o defeito do C058). */
function withPastedRectangle(base: Uint8Array): Uint8Array {
  const frame = new Uint8Array(base);
  for (let y = 150; y < 310; y++) {
    for (let x = 90; x < 200; x++) {
      const inFace = (x - 145) ** 2 / 35 ** 2 + (y - 230) ** 2 / 50 ** 2 < 1;
      frame[y * WIDTH + x] = inFace ? 200 : 25;
    }
  }
  return frame;
}

/** Cabeça trocada de verdade: elipse com borda suave (contorno curvo, sem linhas retas). */
function withSwappedHead(base: Uint8Array): Uint8Array {
  const frame = new Uint8Array(base);
  for (let y = 120; y < 320; y++) {
    for (let x = 70; x < 220; x++) {
      const distance = (x - 145) ** 2 / 60 ** 2 + (y - 220) ** 2 / 85 ** 2;
      if (distance < 1) frame[y * WIDTH + x] = Math.round(base[y * WIDTH + x] + 70 * (1 - distance));
    }
  }
  return frame;
}

const frames = (count: number, make: (index: number) => Uint8Array) => Array.from({ length: count }, (_, index) => make(index));

describe('conferência da cabeça (head-swap-check.util)', () => {
  it('rosto colado em retângulo = "pasted": 4 bordas retas novas', () => {
    const source = frames(12, (i) => scene(i));
    const output = source.map(withPastedRectangle);
    const check = classifyHeadSwap(source, output);
    expect(check.verdict).toBe('pasted');
    expect(check.vertical).toBeGreaterThanOrEqual(headSwapCheck.PASTED_VERTICAL_MIN);
    expect(check.horizontal).toBeGreaterThanOrEqual(headSwapCheck.PASTED_HORIZONTAL_MIN);
  });

  it('cabeça trocada de verdade (contorno curvo) = "ok"', () => {
    const source = frames(12, (i) => scene(i));
    const check = classifyHeadSwap(source, source.map(withSwappedHead));
    expect(check.verdict).toBe('ok');
    expect(check.changed).toBeGreaterThan(headSwapCheck.UNCHANGED_MAX);
  });

  it('vídeo que não mudou (rosto não achado) = "unchanged"', () => {
    const source = frames(12, (i) => scene(i));
    const check = classifyHeadSwap(source, source.map((frame) => new Uint8Array(frame)));
    expect(check.verdict).toBe('unchanged');
    expect(check.changed).toBe(0);
  });

  it('mudança geral de brilho não conta como troca nem como colagem', () => {
    const source = frames(12, (i) => scene(i));
    const brighter = source.map((frame) => frame.map((value) => Math.min(255, value + 15)));
    expect(classifyHeadSwap(source, brighter).verdict).toBe('unchanged');
  });

  it('menos de 4 pares de quadros: não dá para julgar, fica "ok" (não trava a troca)', () => {
    const source = frames(3, (i) => scene(i));
    expect(classifyHeadSwap(source, source.map(withPastedRectangle))).toEqual(
      expect.objectContaining({ verdict: 'ok', pairs: 3, vertical: null }),
    );
  });

  it('usa no máximo 12 pares espalhados pelo vídeo', () => {
    const source = frames(30, (i) => scene(i));
    expect(classifyHeadSwap(source, source.map(withSwappedHead)).pairs).toBe(12);
  });

  it('quadro de tamanho errado sobe erro (quem chama entrega sem a conferência)', () => {
    expect(() => measureFramePair(new Uint8Array(10), new Uint8Array(10))).toThrow(/tamanho errado/);
  });
});

describe('generateHeadSwap com a conferência da cabeça', () => {
  const config = { get: (key: string, fallback?: string) => (key === 'WAVESPEED_API_KEY' ? 'chave-de-teste' : fallback) } as unknown as ConfigService;
  const input = { id: 'g1', videoUrl: 'https://s3.example/in.mp4', imageUrl: 'https://s3.example/her.jpg', resolution: '720p' as const };

  function build() {
    const provider = new WavespeedVideoProvider(config, {} as never);
    const create = jest.spyOn(provider as never, 'createPrediction' as never);
    const poll = jest.spyOn(provider as never, 'pollPrediction' as never);
    const upload = jest.spyOn(provider as never, 'downloadAndUpload' as never).mockResolvedValue('https://s3.example/out.mp4' as never);
    jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({ ok: true, json: async () => ({ data: { id: 'x', status: 'processing' } }) } as never);
    create.mockResolvedValueOnce('head-1' as never).mockResolvedValueOnce('face-1' as never);
    poll.mockResolvedValueOnce('https://ws.example/head.mp4' as never).mockResolvedValueOnce('https://ws.example/face.mp4' as never);
    return { provider, create, upload };
  }

  it('cabeça ruim: recusa ANTES do passe de rosto (não paga o 2º passe)', async () => {
    const { provider, create, upload } = build();
    const checkHeadOutput = jest.fn().mockResolvedValue('rosto colado em retângulo');
    const error = await provider.generateHeadSwap({ ...input, checkHeadOutput }).catch((e: unknown) => e);
    expect(checkHeadOutput).toHaveBeenCalledWith('https://ws.example/head.mp4');
    expect(error).toBeInstanceOf(HeadSwapRefusedError);
    expect((error as HeadSwapRefusedError).detail).toMatch(/head-1.*colado/);
    expect(create).toHaveBeenCalledTimes(1);
    expect(upload).not.toHaveBeenCalled();
  });

  it('cabeça boa: segue para o passe de rosto e entrega', async () => {
    const { provider, create, upload } = build();
    const result = await provider.generateHeadSwap({ ...input, checkHeadOutput: jest.fn().mockResolvedValue(null) });
    expect(create).toHaveBeenCalledTimes(2);
    expect((upload.mock.calls[0] as unknown[])[0]).toBe('https://ws.example/face.mp4');
    expect(result.modelUsed).toBe(HEAD_SWAP_MODEL);
  });

  it('a conferência quebrou (download, ffmpeg): entrega como antes, não trava a troca', async () => {
    const { provider, create } = build();
    const result = await provider.generateHeadSwap({ ...input, checkHeadOutput: jest.fn().mockRejectedValue(new Error('ffmpeg saiu com 1')) });
    expect(create).toHaveBeenCalledTimes(2);
    expect(result.outputUrls).toEqual(['https://s3.example/out.mp4']);
  });
});

describe('processador: conferência ligada por padrão e desligável', () => {
  const base = {
    generationId: 'g9',
    userId: 'u1',
    creditsConsumed: 2400,
    usedFreeGeneration: false,
    videoUrl: 'https://s3.example/v.mp4',
    imageUrl: 'https://s3.example/her.jpg',
    resolution: '720p',
    videoBytes: 3_000_000,
    imageBytes: 300_000,
    engine: 'head-swap',
  } as MotionControlJobData;
  const run = (processor: GenerationProcessor, data: MotionControlJobData = base) =>
    (processor as unknown as { processMotionControl: (d: MotionControlJobData) => Promise<void> }).processMotionControl(data);

  function build(env: Record<string, string> = {}, headSwap?: jest.Mock, kie?: jest.Mock, parameters: unknown = null) {
    const processor = Object.create(GenerationProcessor.prototype) as GenerationProcessor;
    const completeGeneration = jest.fn().mockResolvedValue(undefined);
    Object.assign(processor, {
      logger: { log: jest.fn(), warn: jest.fn() },
      markProcessingStarted: jest.fn().mockResolvedValue(undefined),
      completeGeneration,
      wavespeedVideoProvider: {
        generateHeadSwap: headSwap ?? jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/hs.mp4'], modelUsed: HEAD_SWAP_MODEL }),
      },
      wanProvider: { generateWanAnimateReplace: kie ?? jest.fn() },
      configService: { get: (key: string, fallback?: string) => env[key] ?? fallback },
      prisma: {
        generation: {
          findUnique: jest.fn().mockResolvedValue({ status: 'PROCESSING', parameters }),
          update: jest.fn().mockResolvedValue(undefined),
        },
      },
    });
    return { processor, completeGeneration };
  }

  afterEach(() => jest.restoreAllMocks());

  it('ligada: compara a cabeça com o vídeo de origem; "pasted" e "unchanged" viram motivo, "ok" passa', async () => {
    const headSwap = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/hs.mp4'], modelUsed: HEAD_SWAP_MODEL });
    const { processor } = build({}, headSwap);
    await run(processor);
    const { checkHeadOutput } = headSwap.mock.calls[0][0] as { checkHeadOutput: (url: string) => Promise<string | null> };
    const inspect = jest.spyOn(headSwapCheck, 'inspectHeadSwapOutput');
    for (const [verdict, expected] of [
      ['pasted', /colado em retângulo/],
      ['unchanged', /quase não mudou/],
    ] as const) {
      inspect.mockResolvedValueOnce({ verdict, pairs: 12, vertical: 0.11, horizontal: 0.17, changed: 0.01 });
      await expect(checkHeadOutput('https://ws.example/head.mp4')).resolves.toMatch(expected);
    }
    inspect.mockResolvedValueOnce({ verdict: 'ok', pairs: 12, vertical: 0.03, horizontal: 0.05, changed: 0.1 });
    await expect(checkHeadOutput('https://ws.example/head.mp4')).resolves.toBeNull();
    expect(inspect).toHaveBeenCalledWith('https://s3.example/v.mp4', 'https://ws.example/head.mp4');
  });

  it('HEAD_SWAP_OUTPUT_CHECK=off desliga sem deploy', async () => {
    const headSwap = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/hs.mp4'], modelUsed: HEAD_SWAP_MODEL });
    const { processor } = build({ HEAD_SWAP_OUTPUT_CHECK: 'off' }, headSwap);
    await run(processor);
    expect((headSwap.mock.calls[0][0] as { checkHeadOutput?: unknown }).checkHeadOutput).toBeUndefined();
  });

  it('nova tentativa com a tarefa da kie guardada: retoma a kie, não julga a cabeça de novo nem volta à WaveSpeed', async () => {
    const kie = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/kie.mp4'], modelUsed: 'wan/2-2-animate-replace' });
    const headSwap = jest.fn();
    const { processor, completeGeneration } = build({}, headSwap, kie, { provider_tasks: { head: 'head-1', kie: 't7' } });
    await run(processor);
    expect(headSwap).not.toHaveBeenCalled();
    expect(kie).toHaveBeenCalledWith(expect.objectContaining({ resume: expect.objectContaining({ taskId: 't7' }) }));
    expect(completeGeneration).toHaveBeenCalledWith('g9', expect.objectContaining({ modelUsed: 'wan/2-2-animate-replace' }), expect.anything());
  });

  it('passe de rosto já criado: a decisão foi tomada, não confere de novo', async () => {
    const headSwap = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/hs.mp4'], modelUsed: HEAD_SWAP_MODEL });
    const { processor } = build({}, headSwap, undefined, { provider_tasks: { head: 'head-1', face: 'face-1' } });
    await run(processor);
    expect((headSwap.mock.calls[0][0] as { checkHeadOutput?: unknown }).checkHeadOutput).toBeUndefined();
  });

  it('arquivo grande demais para a kie: sem conferência (o desvio não caberia; entrega como antes)', async () => {
    const headSwap = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/hs.mp4'], modelUsed: HEAD_SWAP_MODEL });
    const { processor } = build({}, headSwap);
    await run(processor, { ...base, videoBytes: 500 * 1024 * 1024 } as MotionControlJobData);
    expect((headSwap.mock.calls[0][0] as { checkHeadOutput?: unknown }).checkHeadOutput).toBeUndefined();
  });

  it('cabeça recusada pela conferência segue na troca de pessoa da kie e entrega', async () => {
    const kie = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/kie.mp4'], modelUsed: 'wan/2-2-animate-replace' });
    const headSwap = jest.fn().mockRejectedValue(new HeadSwapRefusedError('a cabeça head-1 saiu ruim: rosto colado em retângulo'));
    const { processor, completeGeneration } = build({}, headSwap, kie);
    await run(processor);
    expect(kie).toHaveBeenCalledTimes(1);
    expect(completeGeneration).toHaveBeenCalledWith('g9', expect.objectContaining({ modelUsed: 'wan/2-2-animate-replace' }), expect.anything());
  });
});
