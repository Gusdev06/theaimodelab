import { ConfigService } from '@nestjs/config';
import { Resolution } from '@prisma/client';
import {
  fitsWan3ReferenceKie,
  WAN3_REFERENCE_KIE_MAX_VIDEO_BYTES,
  WAN3_REFERENCE_KIE_MODEL,
  wan3PromptForKie,
  wan3ReferenceCredits,
  wan3ReferenceOnKie,
} from '../motion-control-engine';
import { Wan3KieError, WanProvider } from '../providers/wan.provider';
import { GenerationProcessor } from '../queue/generation.processor';
import type { MotionControlJobData } from '../queue/generation-queue.constants';

const config = { get: (_key: string, fallback?: string) => fallback ?? 'chave' } as unknown as ConfigService;

describe('Wan 3.0 por referência na kie (estudo 05/12/2026)', () => {
  it('interruptor: só "kie" liga; vazio ou outro valor segue na WaveSpeed', () => {
    expect(wan3ReferenceOnKie('kie')).toBe(true);
    expect(wan3ReferenceOnKie(' KIE ')).toBe(true);
    expect(wan3ReferenceOnKie(undefined)).toBe(false);
    expect(wan3ReferenceOnKie('wavespeed')).toBe(false);
  });

  it('arquivos: vídeo até 100 MB e foto até 20 MB; tamanho desconhecido passa (a kie recusa e cai)', () => {
    expect(fitsWan3ReferenceKie(50_000_000, 5_000_000)).toBe(true);
    expect(fitsWan3ReferenceKie(undefined, undefined)).toBe(true);
    expect(fitsWan3ReferenceKie(WAN3_REFERENCE_KIE_MAX_VIDEO_BYTES + 1, 1)).toBe(false);
    expect(fitsWan3ReferenceKie(1, 21 * 1024 * 1024)).toBe(false);
  });

  it('marcadores viram o formato da kie (Image1, Video1) sem mexer no resto do texto', () => {
    expect(wan3PromptForKie('Image 1 is the woman. Recreate Video 1 with Image 2 and Image  3.')).toBe(
      'Image1 is the woman. Recreate Video1 with Image2 and Image3.',
    );
    expect(wan3PromptForKie('a woman in 1 image')).toBe('a woman in 1 image');
  });

  it('preço com a kie: 135/270/535 cr/s sobre referência + saída; sem ela, o de hoje (170/335/670)', () => {
    expect(wan3ReferenceCredits(Resolution.RES_720P, 5, { kie: true })).toBe(10 * 270);
    expect(wan3ReferenceCredits(Resolution.RES_480P, 5, { kie: true })).toBe(10 * 135);
    expect(wan3ReferenceCredits(Resolution.RES_1080P, 5, { kie: true })).toBe(10 * 535);
    expect(wan3ReferenceCredits(Resolution.RES_720P, 5)).toBe(10 * 335);
  });

  it('prejuízo zero: no crédito mais barato a kie fica acima de 40% de margem e a reserva na WaveSpeed acima do piso de 15%', () => {
    const cheapestCreditUsd = 0.0005;
    const kieUsd = { [Resolution.RES_480P]: 0.04, [Resolution.RES_720P]: 0.08, [Resolution.RES_1080P]: 0.16 } as const;
    const wavespeedUsd = { [Resolution.RES_480P]: 0.05, [Resolution.RES_720P]: 0.1, [Resolution.RES_1080P]: 0.2 } as const;
    for (const resolution of [Resolution.RES_480P, Resolution.RES_720P, Resolution.RES_1080P] as const) {
      const revenue = wan3ReferenceCredits(resolution, 15, { kie: true }) * cheapestCreditUsd;
      expect(1 - (kieUsd[resolution] * 30) / revenue).toBeGreaterThanOrEqual(0.4);
      expect(1 - (wavespeedUsd[resolution] * 30) / revenue).toBeGreaterThanOrEqual(0.15);
    }
  });

  it('manda foto, vídeo, resolução em maiúscula, áudio e nsfw_checker=false ao wan/3-0-video', async () => {
    const provider = new WanProvider(config, {} as never);
    const fetchMock = jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({ ok: true, json: async () => ({ code: 200, msg: 'ok', data: { taskId: 't3' } }) } as never);
    const poll = jest.spyOn(provider as never, 'pollTaskStatus' as never).mockResolvedValue(['https://kie.example/o.mp4'] as never);
    jest.spyOn(provider as never, 'downloadAndUpload' as never).mockResolvedValue('https://s3.example/o.mp4' as never);

    const result = await provider.generateWan3ReferenceKie({
      id: 'g3',
      prompt: 'Image 1 is the woman. Recreate Video 1.',
      imageUrls: ['https://s3.example/a.jpg', 'https://s3.example/b.jpg'],
      videoUrls: ['https://s3.example/in.mp4'],
      resolution: '720p',
      aspectRatio: '9:16',
      durationSeconds: 7.4,
    });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { body: string }];
    expect(url).toBe('https://api.kie.ai/api/v1/jobs/createTask');
    const sent = JSON.parse(init.body);
    expect(sent.model).toBe(WAN3_REFERENCE_KIE_MODEL);
    expect(sent.input).toMatchObject({
      reference_image_urls: ['https://s3.example/a.jpg', 'https://s3.example/b.jpg'],
      reference_video_urls: ['https://s3.example/in.mp4'],
      resolution: '720P',
      aspect_ratio: '9:16',
      duration: 7,
      audio: true,
      nsfw_checker: false,
    });
    expect(sent.input.prompt).toContain('Image1');
    expect(sent.input.prompt).toContain('Video1');
    expect((poll.mock.calls[0] as unknown[])[0]).toBe('t3');
    expect(result).toEqual({ outputUrls: ['https://s3.example/o.mp4'], modelUsed: 'wan/3-0-video' });
  });

  it('createTask recusado = estágio "create" (o processador pode ir à WaveSpeed)', async () => {
    const provider = new WanProvider(config, {} as never);
    jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({ ok: true, json: async () => ({ code: 402, msg: 'insufficient', data: null }) } as never);
    const error = await provider
      .generateWan3ReferenceKie({ id: 'g4', prompt: 'x', imageUrls: ['a'], videoUrls: ['b'], resolution: '480p', aspectRatio: '9:16', durationSeconds: 5 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Wan3KieError);
    expect((error as Wan3KieError).stage).toBe('create');
  });

  it('falha declarada pela kie = "fail"; tempo esgotado depois da tarefa criada = "unknown" (não paga 2 vezes)', async () => {
    const provider = new WanProvider(config, {} as never);
    jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({ ok: true, json: async () => ({ code: 200, msg: 'ok', data: { taskId: 't5' } }) } as never);
    const poll = jest.spyOn(provider as never, 'pollTaskStatus' as never);
    const input = { id: 'g5', prompt: 'x', imageUrls: ['a'], videoUrls: ['b'], resolution: '480p' as const, aspectRatio: '9:16' as const, durationSeconds: 5 };

    poll.mockRejectedValueOnce(new Error('Wan 3.0 (kie) generation failed: content') as never);
    const failed = await provider.generateWan3ReferenceKie(input).catch((e: unknown) => e);
    expect((failed as Wan3KieError).stage).toBe('fail');

    poll.mockRejectedValueOnce(new Error('Wan 3.0 (kie) generation timed out.') as never);
    const timedOut = await provider.generateWan3ReferenceKie(input).catch((e: unknown) => e);
    expect((timedOut as Wan3KieError).stage).toBe('unknown');
    expect((timedOut as Wan3KieError).message).toContain('t5');
  });

  describe('processador com WAN3_REFERENCE_PROVIDER=kie', () => {
    const data = {
      generationId: 'g9',
      userId: 'u1',
      creditsConsumed: 2700,
      usedFreeGeneration: false,
      videoUrl: 'https://s3.example/v.mp4',
      imageUrl: 'https://s3.example/her.jpg',
      resolution: '720p',
      engine: 'wan3-reference',
      durationSeconds: 5,
    } as MotionControlJobData;
    const run = (processor: GenerationProcessor) =>
      (processor as unknown as { processMotionControl: (d: MotionControlJobData) => Promise<void> }).processMotionControl(data);

    function build(kie: jest.Mock) {
      const processor = Object.create(GenerationProcessor.prototype) as GenerationProcessor;
      const wavespeed = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/ws.mp4'], modelUsed: 'alibaba/wan-3.0/reference-to-video' });
      const completeGeneration = jest.fn().mockResolvedValue(undefined);
      Object.assign(processor, {
        logger: { log: jest.fn(), warn: jest.fn() },
        markProcessingStarted: jest.fn().mockResolvedValue(undefined),
        completeGeneration,
        wavespeedVideoProvider: { generateWan3Reference: wavespeed },
        wanProvider: { generateWan3ReferenceKie: kie },
        configService: { get: (key: string) => (key === 'WAN3_REFERENCE_PROVIDER' ? 'kie' : undefined) },
        prisma: { generation: { findUnique: jest.fn().mockResolvedValue({ status: 'PROCESSING' }) } },
      });
      return { processor, wavespeed, completeGeneration };
    }

    it('roda na kie e não toca a WaveSpeed', async () => {
      const kie = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/k.mp4'], modelUsed: 'wan/3-0-video' });
      const { processor, wavespeed, completeGeneration } = build(kie);
      await run(processor);
      expect(kie).toHaveBeenCalledWith(
        expect.objectContaining({ imageUrls: ['https://s3.example/her.jpg'], videoUrls: ['https://s3.example/v.mp4'], resolution: '720p', durationSeconds: 5 }),
      );
      expect(wavespeed).not.toHaveBeenCalled();
      expect(completeGeneration).toHaveBeenCalledWith('g9', expect.objectContaining({ modelUsed: 'wan/3-0-video' }), expect.anything());
    });

    it('kie recusou ou declarou falha = a mesma geração na WaveSpeed', async () => {
      for (const stage of ['create', 'fail'] as const) {
        const kie = jest.fn().mockRejectedValue(new Wan3KieError('x', stage));
        const { processor, wavespeed } = build(kie);
        await run(processor);
        expect(wavespeed).toHaveBeenCalledTimes(1);
      }
    });

    it('tarefa criada sem resposta clara não vai à WaveSpeed (não paga 2 vezes)', async () => {
      const kie = jest.fn().mockRejectedValue(new Wan3KieError('timed out (task t1)', 'unknown'));
      const { processor, wavespeed } = build(kie);
      await expect(run(processor)).rejects.toThrow(/timed out/);
      expect(wavespeed).not.toHaveBeenCalled();
    });
  });
});
