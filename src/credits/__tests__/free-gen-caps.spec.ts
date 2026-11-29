import { FreeGenerationType, Resolution } from '@prisma/client';
import { freeGenBlockedTypes, freeGenWithinCaps, isFreeGenCapsEnabled } from '../free-gen-caps';

const ON = { FREE_GEN_CAPS: 'on' };

describe('free-gen-caps (C4 · teto da geração grátis)', () => {
  it('sem FREE_GEN_CAPS=on tudo continua grátis como hoje', () => {
    for (const env of [{}, { FREE_GEN_CAPS: 'off' }, { FREE_GEN_CAPS: '' }]) {
      expect(isFreeGenCapsEnabled(env)).toBe(false);
      expect(
        freeGenWithinCaps(FreeGenerationType.GROK_IMAGINE, { resolution: Resolution.RES_1080P, durationSeconds: 30 }, env),
      ).toBe(true);
      expect(freeGenWithinCaps(FreeGenerationType.VEO_MAX, { resolution: Resolution.RES_4K }, env)).toBe(true);
      expect(freeGenWithinCaps(FreeGenerationType.NB2, { resolution: Resolution.RES_4K }, env)).toBe(true);
    }
  });

  it('vídeo: até 5 s e até 720p', () => {
    expect(freeGenWithinCaps(FreeGenerationType.KLING_V3_TURBO, { resolution: Resolution.RES_720P, durationSeconds: 5 }, ON)).toBe(true);
    expect(freeGenWithinCaps(FreeGenerationType.KLING_V3_TURBO, { resolution: Resolution.RES_720P, durationSeconds: 15 }, ON)).toBe(false);
    expect(freeGenWithinCaps(FreeGenerationType.KLING_V3_TURBO, { resolution: Resolution.RES_1080P, durationSeconds: 5 }, ON)).toBe(false);
    expect(freeGenWithinCaps(FreeGenerationType.SEEDANCE_2, { resolution: Resolution.RES_480P, durationSeconds: 4 }, ON)).toBe(true);
    expect(freeGenWithinCaps(FreeGenerationType.GEMINI_OMNI, { resolution: Resolution.RES_4K, durationSeconds: 4 }, ON)).toBe(false);
  });

  it('modelo com mínimo acima de 5 s (Grok Imagine, 6 s) vale no mínimo dele', () => {
    expect(freeGenWithinCaps(FreeGenerationType.GROK_IMAGINE, { resolution: Resolution.RES_720P, durationSeconds: 6 }, ON)).toBe(true);
    expect(freeGenWithinCaps(FreeGenerationType.GROK_IMAGINE, { resolution: Resolution.RES_720P, durationSeconds: 30 }, ON)).toBe(false);
  });

  it('motion control lê a resolução em texto ("720p")', () => {
    expect(freeGenWithinCaps(FreeGenerationType.MOTION_CONTROL, { resolution: '720p', durationSeconds: 5 }, ON)).toBe(true);
    expect(freeGenWithinCaps(FreeGenerationType.MOTION_CONTROL, { resolution: '1080p', durationSeconds: 5 }, ON)).toBe(false);
  });

  it('Veo de duração fixa (sem duration no pedido) passa pelo teto de resolução', () => {
    expect(freeGenWithinCaps(FreeGenerationType.VEO_FAST, { resolution: Resolution.RES_720P }, ON)).toBe(true);
    expect(freeGenWithinCaps(FreeGenerationType.VEO_FAST, { resolution: Resolution.RES_4K }, ON)).toBe(false);
  });

  it('tiers caros (Veo MAX e Veo Quality) não saem de graça; a lista vem da env', () => {
    expect(freeGenWithinCaps(FreeGenerationType.VEO_MAX, { resolution: Resolution.RES_720P }, ON)).toBe(false);
    expect(freeGenWithinCaps(FreeGenerationType.THEAIMODELAB_QUALITY, { resolution: Resolution.RES_720P }, ON)).toBe(false);
    const semBloqueio = { ...ON, FREE_GEN_BLOCKED_TYPES: '' };
    expect(freeGenBlockedTypes(semBloqueio).size).toBe(0);
    expect(freeGenWithinCaps(FreeGenerationType.VEO_MAX, { resolution: Resolution.RES_720P }, semBloqueio)).toBe(true);
  });

  it('imagem: até 2K (o Unlocked 2K continua grátis), 3K e 4K cobrados', () => {
    expect(freeGenWithinCaps(FreeGenerationType.NB2, { resolution: Resolution.RES_2K }, ON)).toBe(true);
    expect(freeGenWithinCaps(FreeGenerationType.SEM_CENSURA, { resolution: Resolution.RES_2K }, ON)).toBe(true);
    expect(freeGenWithinCaps(FreeGenerationType.NB_PRO, { resolution: Resolution.RES_1K }, ON)).toBe(true);
    expect(freeGenWithinCaps(FreeGenerationType.NB_PRO, { resolution: Resolution.RES_4K }, ON)).toBe(false);
    expect(freeGenWithinCaps(FreeGenerationType.FACE_SWAP, { resolution: Resolution.RES_3K }, ON)).toBe(false);
  });

  it('FREE_GEN_MAX_SECONDS muda o teto de duração', () => {
    const env = { ...ON, FREE_GEN_MAX_SECONDS: '8' };
    expect(freeGenWithinCaps(FreeGenerationType.KLING_V3_TURBO, { resolution: Resolution.RES_720P, durationSeconds: 8 }, env)).toBe(true);
    expect(freeGenWithinCaps(FreeGenerationType.KLING_V3_TURBO, { resolution: Resolution.RES_720P, durationSeconds: 9 }, env)).toBe(false);
  });
});
