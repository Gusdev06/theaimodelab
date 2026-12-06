import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FreeGenerationType, GenerationType, Resolution } from '@prisma/client';
import {
  resolveMotionControlRequest,
  wan3BilledSeconds,
  wan3ReferenceCredits,
  wanAnimateCredits,
  WAN_ANIMATE_MODEL_VARIANT,
  WAN_ANIMATE_PROMPT_MAX_LENGTH,
  WAN3_REFERENCE_MODEL_VARIANT,
  WAN3_REFERENCE_PROMPT_MAX_LENGTH,
} from '../motion-control-engine';
import { GenerationProcessor } from '../queue/generation.processor';
import { WavespeedVideoProvider } from '../providers/wavespeed-video.provider';
import { adultSafePrompt } from '../../content-safety/adult-anchor';
import { resolveFreeGenerationType } from '../../credits/credits.service';
import { planFallback } from '../queue/generation-fallback';
import { GenerationJobName, MotionControlJobData } from '../queue/generation-queue.constants';

describe('Motion Control · motor Wan 2.2 Animate (troca de pessoa no vídeo)', () => {
  describe('resolveMotionControlRequest', () => {
    it('sem motor continua no Kling 720p, como sempre', () => {
      expect(resolveMotionControlRequest({})).toEqual({
        engine: 'kling',
        mode: null,
        resolution: '720p',
        dbResolution: Resolution.RES_720P,
        prompt: null,
      });
      expect(resolveMotionControlRequest({ resolution: '1080p' }).dbResolution).toBe(Resolution.RES_1080P);
    });

    it('Kling ignora o texto e recusa 480p', () => {
      expect(resolveMotionControlRequest({ engine: 'kling', prompt: 'qualquer coisa' }).prompt).toBeNull();
      expect(() => resolveMotionControlRequest({ engine: 'kling', resolution: '480p' })).toThrow(BadRequestException);
    });

    it('wan-replace troca a pessoa; wan-animate anima a foto; 1080p é recusado', () => {
      const replace = resolveMotionControlRequest({ engine: 'wan-replace', resolution: '480p', prompt: '  keep   the outfit ' });
      expect(replace).toEqual({
        engine: 'wan-replace',
        mode: 'replace',
        resolution: '480p',
        dbResolution: Resolution.RES_480P,
        prompt: 'keep the outfit',
      });
      expect(resolveMotionControlRequest({ engine: 'wan-animate' }).mode).toBe('animate');
      expect(resolveMotionControlRequest({ engine: 'wan-animate' }).dbResolution).toBe(Resolution.RES_720P);
      expect(() => resolveMotionControlRequest({ engine: 'wan-replace', resolution: '1080p' })).toThrow(BadRequestException);
    });

    it('texto do Wan vazio vira null e o longo é cortado no teto', () => {
      expect(resolveMotionControlRequest({ engine: 'wan-replace', prompt: '   ' }).prompt).toBeNull();
      const long = 'a'.repeat(WAN_ANIMATE_PROMPT_MAX_LENGTH + 50);
      expect(resolveMotionControlRequest({ engine: 'wan-replace', prompt: long }).prompt).toHaveLength(WAN_ANIMATE_PROMPT_MAX_LENGTH);
    });

    it('motor desconhecido é recusado antes de cobrar', () => {
      expect(() => resolveMotionControlRequest({ engine: 'sora' })).toThrow(BadRequestException);
    });
  });

  describe('preço (por segundo do vídeo, mínimo 3 s)', () => {
    it('720p = 270/s, 480p = 135/s, segundos arredondados para cima', () => {
      expect(wanAnimateCredits(Resolution.RES_720P, 5)).toBe(1350);
      expect(wanAnimateCredits(Resolution.RES_480P, 5)).toBe(675);
      expect(wanAnimateCredits(Resolution.RES_720P, 5.2)).toBe(6 * 270);
    });

    it('vídeo curto cobra o mínimo de 3 s, como a WaveSpeed', () => {
      expect(wanAnimateCredits(Resolution.RES_720P, 1.4)).toBe(3 * 270);
      expect(wanAnimateCredits(Resolution.RES_480P, 0)).toBe(3 * 135);
      expect(wanAnimateCredits(Resolution.RES_480P, Number.NaN)).toBe(3 * 135);
    });
  });

  describe('Wan 3.0 por referência (engine wan3-reference)', () => {
    it('aceita 480p/720p/1080p e leva o texto; 1080p no Kling continua, 4K não existe', () => {
      const request = resolveMotionControlRequest({ engine: 'wan3-reference', resolution: '1080p', prompt: 'Image 1 is the woman.' });
      expect(request).toEqual({ engine: 'wan3-reference', mode: null, resolution: '1080p', dbResolution: Resolution.RES_1080P, prompt: 'Image 1 is the woman.', speechText: null });
      expect(resolveMotionControlRequest({ engine: 'wan3-reference' }).dbResolution).toBe(Resolution.RES_720P);
      expect(() => resolveMotionControlRequest({ engine: 'wan3-reference', resolution: '4k' })).toThrow(BadRequestException);
    });

    it('cobra referência (teto 15 s) + saída, por segundo: 5 s em 720p = 10 × 335', () => {
      expect(wan3BilledSeconds(5)).toEqual({ input: 5, output: 5 });
      expect(wan3BilledSeconds(0.4)).toEqual({ input: 1, output: 2 });
      expect(wan3BilledSeconds(22)).toEqual({ input: 15, output: 15 });
      expect(wan3ReferenceCredits(Resolution.RES_720P, 5)).toBe(10 * 335);
      expect(wan3ReferenceCredits(Resolution.RES_480P, 5.2)).toBe(12 * 170);
      expect(wan3ReferenceCredits(Resolution.RES_1080P, 3)).toBe(6 * 670);
    });

    it('sem geração grátis e sem desvio', () => {
      expect(resolveFreeGenerationType(GenerationType.MOTION_CONTROL, WAN3_REFERENCE_MODEL_VARIANT)).toBeNull();
      const base = { generationId: 'g1', userId: 'u1', creditsConsumed: 1, usedFreeGeneration: false, videoUrl: 'v', imageUrl: 'i', resolution: '720p', engine: 'wan3-reference' } as MotionControlJobData;
      const ctx = { durationSeconds: 5, aspectRatio: null } as unknown as Parameters<typeof planFallback>[2];
      expect(planFallback(GenerationJobName.MOTION_CONTROL, base, ctx)).toBeNull();
    });

    it('manda Image 1 + Video 1 ao alibaba/wan-3.0/reference-to-video em 9:16 com áudio', async () => {
      const config = { get: (key: string, fallback?: string) => (key === 'WAVESPEED_API_KEY' ? 'chave-de-teste' : fallback) } as unknown as ConfigService;
      const provider = new WavespeedVideoProvider(config, {} as never);
      const create = jest.spyOn(provider as never, 'createPrediction' as never).mockResolvedValue('pred-3' as never);
      jest.spyOn(provider as never, 'pollPrediction' as never).mockResolvedValue('https://wavespeed.example/out.mp4' as never);
      jest.spyOn(provider as never, 'downloadAndUpload' as never).mockResolvedValue('https://s3.example/out.mp4' as never);
      const result = await provider.generateWan3Reference({
        id: 'g1',
        prompt: 'Image 1 is the woman. Recreate Video 1.',
        imageUrls: ['https://s3.example/her.jpg'],
        videoUrls: ['https://s3.example/example.mp4'],
        resolution: '720p',
        aspectRatio: '9:16',
        durationSeconds: 5,
      });
      const [model, body] = create.mock.calls[0] as unknown as [string, Record<string, unknown>];
      expect(model).toBe('alibaba/wan-3.0/reference-to-video');
      expect(body).toEqual({
        prompt: adultSafePrompt('Image 1 is the woman. Recreate Video 1.'),
        resolution: '720p',
        aspect_ratio: '9:16',
        duration: 5,
        generate_audio: true,
        enable_prompt_expansion: false,
        seed: -1,
        reference_images: ['https://s3.example/her.jpg'],
        reference_videos: ['https://s3.example/example.mp4'],
      });
      expect(result.modelUsed).toBe('alibaba/wan-3.0/reference-to-video');
    });

    it('casal e trio: só o Wan 3.0 aceita fotos das outras pessoas, e o texto de papéis passa de 600', () => {
      const roles = 'Image 1 is the woman. Image 2 is her partner. Image 3 is the second woman. '.repeat(12);
      const wan3 = resolveMotionControlRequest({ engine: 'wan3-reference', prompt: roles, extra_images: ['AAAA', 'BBBB'] });
      expect(wan3.prompt!.length).toBeGreaterThan(WAN_ANIMATE_PROMPT_MAX_LENGTH);
      expect(wan3.prompt!.length).toBeLessThanOrEqual(WAN3_REFERENCE_PROMPT_MAX_LENGTH);
      expect(resolveMotionControlRequest({ engine: 'wan-replace', prompt: roles }).prompt!.length).toBe(WAN_ANIMATE_PROMPT_MAX_LENGTH);
      expect(() => resolveMotionControlRequest({ engine: 'wan-replace', extra_images: ['AAAA'] })).toThrow(BadRequestException);
      expect(() => resolveMotionControlRequest({ engine: 'kling', extra_images: ['AAAA'] })).toThrow(BadRequestException);
      expect(resolveMotionControlRequest({ engine: 'kling', extra_images: [] }).engine).toBe('kling');
    });

    it('o job leva Image 1 + as outras pessoas, na ordem, ao Wan 3.0', async () => {
      const processor = Object.create(GenerationProcessor.prototype) as GenerationProcessor;
      const generateWan3Reference = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/out.mp4'], modelUsed: 'alibaba/wan-3.0/reference-to-video' });
      Object.assign(processor, {
        logger: { log: jest.fn() },
        markProcessingStarted: jest.fn().mockResolvedValue(undefined),
        completeGeneration: jest.fn().mockResolvedValue(undefined),
        wavespeedVideoProvider: { generateWan3Reference },
        // sem WAN3_REFERENCE_PROVIDER = WaveSpeed, como antes (o caminho da kie está em wan3-reference-kie.spec.ts)
        configService: { get: () => undefined },
      });
      const data = {
        generationId: 'g1',
        userId: 'u1',
        creditsConsumed: 1,
        usedFreeGeneration: false,
        videoUrl: 'https://s3.example/example.mp4',
        imageUrl: 'https://s3.example/her.jpg',
        extraImageUrls: ['https://s3.example/him.jpg', 'https://s3.example/her2.jpg'],
        resolution: '720p',
        engine: 'wan3-reference',
        prompt: 'roles',
        durationSeconds: 8,
      } as MotionControlJobData;
      await (processor as unknown as { processMotionControl: (d: MotionControlJobData) => Promise<void> }).processMotionControl(data);
      expect(generateWan3Reference).toHaveBeenCalledWith(
        expect.objectContaining({
          imageUrls: ['https://s3.example/her.jpg', 'https://s3.example/him.jpg', 'https://s3.example/her2.jpg'],
          videoUrls: ['https://s3.example/example.mp4'],
          durationSeconds: 8,
        }),
      );
    });
  });

  it('o Wan não usa a geração grátis do Motion Control; o Kling continua usando', () => {
    expect(resolveFreeGenerationType(GenerationType.MOTION_CONTROL, WAN_ANIMATE_MODEL_VARIANT)).toBeNull();
    expect(resolveFreeGenerationType(GenerationType.MOTION_CONTROL, null)).toBe(FreeGenerationType.MOTION_CONTROL);
  });

  it('falha no Wan não desvia para o MiniMax (ele não troca a pessoa); o Kling segue com o desvio de sempre', () => {
    const base: MotionControlJobData = {
      generationId: 'g1',
      userId: 'u1',
      creditsConsumed: 1350,
      usedFreeGeneration: false,
      videoUrl: 'https://cdn.example/v.mp4',
      imageUrl: 'https://cdn.example/i.jpg',
      resolution: '720p',
    } as MotionControlJobData;
    const ctx = { durationSeconds: 5, aspectRatio: null } as unknown as Parameters<typeof planFallback>[2];
    expect(planFallback(GenerationJobName.MOTION_CONTROL, { ...base, engine: 'wan-replace' }, ctx)).toBeNull();
    expect(planFallback(GenerationJobName.MOTION_CONTROL, { ...base, engine: 'wan-animate' }, ctx)).toBeNull();
  });

  describe('WavespeedVideoProvider.generateWanAnimate', () => {
    const config = { get: (key: string, fallback?: string) => (key === 'WAVESPEED_API_KEY' ? 'chave-de-teste' : fallback) } as unknown as ConfigService;
    const uploads = {} as never;

    it('manda foto, vídeo, modo e resolução ao wan-2.2/animate e devolve o vídeo guardado', async () => {
      const provider = new WavespeedVideoProvider(config, uploads);
      const create = jest.spyOn(provider as never, 'createPrediction' as never).mockResolvedValue('pred-1' as never);
      jest.spyOn(provider as never, 'pollPrediction' as never).mockResolvedValue('https://wavespeed.example/out.mp4' as never);
      jest.spyOn(provider as never, 'downloadAndUpload' as never).mockResolvedValue('https://s3.example/out.mp4' as never);

      const result = await provider.generateWanAnimate({
        id: 'g1',
        imageUrl: 'https://s3.example/in.jpg',
        videoUrl: 'https://s3.example/in.mp4',
        mode: 'replace',
        resolution: '720p',
        prompt: 'Keep the outfit and background of the video.',
      });

      expect(create).toHaveBeenCalledTimes(1);
      const [model, body] = create.mock.calls[0] as unknown as [string, Record<string, unknown>];
      expect(model).toBe('wavespeed-ai/wan-2.2/animate');
      expect(body).toEqual({
        image: 'https://s3.example/in.jpg',
        video: 'https://s3.example/in.mp4',
        mode: 'replace',
        resolution: '720p',
        seed: -1,
        prompt: adultSafePrompt('Keep the outfit and background of the video.'),
      });
      expect(result).toEqual({ outputUrls: ['https://s3.example/out.mp4'], modelUsed: 'wavespeed-ai/wan-2.2/animate' });
    });

    it('sem texto, o campo prompt não vai', async () => {
      const provider = new WavespeedVideoProvider(config, uploads);
      const create = jest.spyOn(provider as never, 'createPrediction' as never).mockResolvedValue('pred-2' as never);
      jest.spyOn(provider as never, 'pollPrediction' as never).mockResolvedValue('https://wavespeed.example/out.mp4' as never);
      jest.spyOn(provider as never, 'downloadAndUpload' as never).mockResolvedValue('https://s3.example/out.mp4' as never);
      await provider.generateWanAnimate({ id: 'g2', imageUrl: 'a', videoUrl: 'b', mode: 'animate', resolution: '480p' });
      const [, body] = create.mock.calls[0] as unknown as [string, Record<string, unknown>];
      expect(body).not.toHaveProperty('prompt');
      expect(body.mode).toBe('animate');
    });

    it('sem a chave da WaveSpeed recusa antes de criar a tarefa', async () => {
      const noKey = { get: (_key: string, fallback?: string) => fallback ?? '' } as unknown as ConfigService;
      const provider = new WavespeedVideoProvider(noKey, uploads);
      const create = jest.spyOn(provider as never, 'createPrediction' as never);
      await expect(
        provider.generateWanAnimate({ id: 'g3', imageUrl: 'a', videoUrl: 'b', mode: 'replace', resolution: '720p' }),
      ).rejects.toThrow();
      expect(create).not.toHaveBeenCalled();
    });
  });
});
