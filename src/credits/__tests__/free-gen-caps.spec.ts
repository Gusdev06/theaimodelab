import { FreeGenerationType, GenerationType, Resolution } from '@prisma/client';
import { CreditsService } from '../credits.service';
import { freeGenWithinCap, isFreeGenCapEnabled, VEO_FIXED_SECONDS } from '../free-gen-caps';

/** C4 (auditoria de brindes 29/11, tetos da verificação): teto da grátis POR MODELO, ligado por padrão. */

const ON = {};
const OFF = { FREE_GEN_CAP: 'off' };
const cap = (type: FreeGenerationType, request: Parameters<typeof freeGenWithinCap>[2], env: Record<string, string> = ON) =>
  freeGenWithinCap(type, null, request, env);

describe('freeGenWithinCap', () => {
  it('ligado por padrão; FREE_GEN_CAP=off desliga e tudo volta a ser grátis (igual hoje)', () => {
    expect(isFreeGenCapEnabled({})).toBe(true);
    expect(isFreeGenCapEnabled({ FREE_GEN_CAP: 'off' })).toBe(false);
    expect(isFreeGenCapEnabled({ FREE_GEN_CAP: 'false' })).toBe(false);
    expect(cap(FreeGenerationType.MOTION_CONTROL, { resolution: '1080p', durationSeconds: 30 }, OFF)).toBe(true);
    expect(cap(FreeGenerationType.THEAIMODELAB_QUALITY, { resolution: Resolution.RES_4K, sampleCount: 4 }, OFF)).toBe(true);
  });

  it('imagem: até 2K (1K e 2K grátis; 3K e 4K cobram)', () => {
    for (const type of [
      FreeGenerationType.NB2,
      FreeGenerationType.NB_PRO,
      FreeGenerationType.SEEDREAM_LITE,
      FreeGenerationType.GPT_IMAGE_2,
      FreeGenerationType.SEM_CENSURA,
    ]) {
      expect(cap(type, { resolution: Resolution.RES_1K })).toBe(true);
      expect(cap(type, { resolution: Resolution.RES_2K })).toBe(true);
      expect(cap(type, { resolution: Resolution.RES_3K })).toBe(false);
      expect(cap(type, { resolution: Resolution.RES_4K })).toBe(false);
    }
  });

  it('Veo theaimodelab: até 1080p, duração livre, sample_count 1', () => {
    for (const type of [FreeGenerationType.THEAIMODELAB_FAST, FreeGenerationType.THEAIMODELAB_QUALITY]) {
      expect(cap(type, { resolution: Resolution.RES_1080P, durationSeconds: 8, sampleCount: 1 })).toBe(true);
      expect(cap(type, { resolution: Resolution.RES_720P, durationSeconds: 30 })).toBe(true);
      expect(cap(type, { resolution: Resolution.RES_4K, sampleCount: 1 })).toBe(false);
      expect(cap(type, { resolution: Resolution.RES_1080P, sampleCount: 2 })).toBe(false);
      expect(cap(type, { resolution: Resolution.RES_1080P, sampleCount: 4 })).toBe(false);
    }
  });

  it('Veo kie (Fast e Max): até 1080p, 8 s; 4K cobra', () => {
    for (const type of [FreeGenerationType.VEO_FAST, FreeGenerationType.VEO_MAX]) {
      expect(cap(type, { resolution: Resolution.RES_720P, durationSeconds: VEO_FIXED_SECONDS })).toBe(true);
      expect(cap(type, { resolution: Resolution.RES_1080P, durationSeconds: VEO_FIXED_SECONDS })).toBe(true);
      expect(cap(type, { resolution: Resolution.RES_4K, durationSeconds: VEO_FIXED_SECONDS })).toBe(false);
      expect(cap(type, { resolution: Resolution.RES_1080P, durationSeconds: 9 })).toBe(false);
    }
  });

  it('Gemini Omni: até 1080p, até 8 s, sem vídeo de entrada', () => {
    expect(cap(FreeGenerationType.GEMINI_OMNI, { resolution: Resolution.RES_1080P, durationSeconds: 8 })).toBe(true);
    expect(cap(FreeGenerationType.GEMINI_OMNI, { resolution: Resolution.RES_1080P, durationSeconds: 10 })).toBe(false);
    expect(cap(FreeGenerationType.GEMINI_OMNI, { resolution: Resolution.RES_4K, durationSeconds: 4 })).toBe(false);
    expect(cap(FreeGenerationType.GEMINI_OMNI, { resolution: Resolution.RES_720P, durationSeconds: 4, hasVideoInput: true })).toBe(false);
  });

  it('Grok: 720p, até 6 s (o mínimo do modelo)', () => {
    expect(cap(FreeGenerationType.GROK_IMAGINE, { resolution: Resolution.RES_720P, durationSeconds: 6 })).toBe(true);
    expect(cap(FreeGenerationType.GROK_IMAGINE, { resolution: Resolution.RES_480P, durationSeconds: 6 })).toBe(true);
    expect(cap(FreeGenerationType.GROK_IMAGINE, { resolution: Resolution.RES_720P, durationSeconds: 7 })).toBe(false);
    expect(cap(FreeGenerationType.GROK_IMAGINE, { resolution: Resolution.RES_720P, durationSeconds: 30 })).toBe(false);
  });

  it('Kling e Motion Control: 720p, até 5 s; FREE_GEN_MAX_SECONDS afina só esse 5', () => {
    expect(cap(FreeGenerationType.KLING_V3_TURBO, { resolution: Resolution.RES_720P, durationSeconds: 5 })).toBe(true);
    expect(cap(FreeGenerationType.KLING_V3_TURBO, { resolution: Resolution.RES_720P, durationSeconds: 15 })).toBe(false);
    expect(cap(FreeGenerationType.KLING_V3_TURBO, { resolution: Resolution.RES_1080P, durationSeconds: 5 })).toBe(false);
    expect(cap(FreeGenerationType.MOTION_CONTROL, { resolution: '720p', durationSeconds: 4.8 })).toBe(true);
    expect(cap(FreeGenerationType.MOTION_CONTROL, { resolution: '720p', durationSeconds: 30 })).toBe(false);
    expect(cap(FreeGenerationType.MOTION_CONTROL, { resolution: '1080p', durationSeconds: 5 })).toBe(false);
    const ten = { FREE_GEN_MAX_SECONDS: '10' };
    expect(cap(FreeGenerationType.KLING_V3_TURBO, { resolution: Resolution.RES_720P, durationSeconds: 10 }, ten)).toBe(true);
    expect(cap(FreeGenerationType.GROK_IMAGINE, { resolution: Resolution.RES_720P, durationSeconds: 10 }, ten)).toBe(false);
  });

  it('tipos fora da lista da verificação seguem sem teto (Seedance, face swap, try-on, upscale, Wan/LTX)', () => {
    expect(cap(FreeGenerationType.SEEDANCE_2, { resolution: Resolution.RES_1080P, durationSeconds: 15 })).toBe(true);
    expect(cap(FreeGenerationType.FACE_SWAP, { resolution: Resolution.RES_4K })).toBe(true);
    expect(cap(FreeGenerationType.UPSCALE, { resolution: Resolution.RES_4K })).toBe(true);
    expect(cap(FreeGenerationType.COMFYDEPLOY_WAN, { resolution: Resolution.RES_720P, durationSeconds: 5 })).toBe(true);
  });

  it('dado não informado não barra (vale o padrão do modelo)', () => {
    expect(cap(FreeGenerationType.KLING_V3_TURBO, undefined)).toBe(true);
    expect(cap(FreeGenerationType.NB2, { resolution: null })).toBe(true);
  });
});

describe('estimateCost usa o mesmo teto da geração', () => {
  function makeService(freeGenerations: Partial<Record<FreeGenerationType, number>>) {
    const plansService = { calculateGenerationCost: jest.fn(async () => 2520) };
    const service = new CreditsService({} as never, plansService as never);
    jest.spyOn(service, 'getBalance').mockResolvedValue({
      totalCreditsAvailable: 200,
      freeGenerations,
    } as never);
    jest
      .spyOn(service as unknown as { isLockedByExpiredPrepaid: () => Promise<boolean> }, 'isLockedByExpiredPrepaid')
      .mockResolvedValue(false);
    return service;
  }

  const ORIGINAL = process.env.FREE_GEN_CAP;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.FREE_GEN_CAP;
    else process.env.FREE_GEN_CAP = ORIGINAL;
  });

  it('Kling 5 s 720p: Grátis; Kling 15 s: preço em créditos e a cota não aparece como usável', async () => {
    delete process.env.FREE_GEN_CAP;
    const service = makeService({ KLING_V3_TURBO: 2 });
    const short = await service.estimateCost('u1', GenerationType.TEXT_TO_VIDEO, Resolution.RES_720P, 5, false, 1, 'KLING_V3_TURBO');
    expect(short.canUseFreeGeneration).toBe(true);
    const long = await service.estimateCost('u1', GenerationType.TEXT_TO_VIDEO, Resolution.RES_720P, 15, false, 1, 'KLING_V3_TURBO');
    expect(long.canUseFreeGeneration).toBe(false);
    expect(long.freeGenerationType).toBeNull();
    expect(long.creditsRequired).toBe(2520);
    expect(long.hasSufficientBalance).toBe(false);
  });

  it('Veo theaimodelab com 4 amostras: não é grátis na tela', async () => {
    delete process.env.FREE_GEN_CAP;
    const service = makeService({ THEAIMODELAB_QUALITY: 2 });
    const four = await service.estimateCost('u1', GenerationType.TEXT_TO_VIDEO, Resolution.RES_1080P, 8, true, 4, 'THEAIMODELAB_QUALITY');
    expect(four.canUseFreeGeneration).toBe(false);
    const one = await service.estimateCost('u1', GenerationType.TEXT_TO_VIDEO, Resolution.RES_1080P, 8, true, 1, 'THEAIMODELAB_QUALITY');
    expect(one.canUseFreeGeneration).toBe(true);
  });

  it('Omni com vídeo de entrada: não é grátis; FREE_GEN_CAP=off: volta a ser', async () => {
    delete process.env.FREE_GEN_CAP;
    const service = makeService({ GEMINI_OMNI: 2 });
    const args = ['u1', GenerationType.REFERENCE_VIDEO, Resolution.RES_720P, 4, false, 1, 'GEMINI_OMNI', undefined, true] as const;
    expect((await service.estimateCost(...args)).canUseFreeGeneration).toBe(false);
    process.env.FREE_GEN_CAP = 'off';
    expect((await service.estimateCost(...args)).canUseFreeGeneration).toBe(true);
  });
});
