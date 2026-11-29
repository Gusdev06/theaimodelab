import { FreeGenerationType, Resolution } from '@prisma/client';
import { freeGenCapSummary } from '../free-gen-caps';

/** C4 (29/11): o teto da grátis em 2 números para a tela do site ("o grátis vale até 720p / 5 s"). */
describe('freeGenCapSummary', () => {
  it('Kling: até 720p e 5 s (padrão do FREE_GEN_MAX_SECONDS)', () => {
    expect(freeGenCapSummary(FreeGenerationType.KLING_V3_TURBO, {})).toEqual({
      maxResolution: Resolution.RES_720P,
      maxSeconds: 5,
    });
  });

  it('Veo kie: até 1080p e 8 s; Grok: até 720p e 6 s', () => {
    expect(freeGenCapSummary(FreeGenerationType.VEO_FAST, {})).toEqual({ maxResolution: Resolution.RES_1080P, maxSeconds: 8 });
    expect(freeGenCapSummary(FreeGenerationType.GROK_IMAGINE, {})).toEqual({ maxResolution: Resolution.RES_720P, maxSeconds: 6 });
  });

  it('imagem: até 2K, sem duração', () => {
    expect(freeGenCapSummary(FreeGenerationType.SEM_CENSURA, {})).toEqual({ maxResolution: Resolution.RES_2K, maxSeconds: null });
  });

  it('FREE_GEN_CAP=off: sem teto, null', () => {
    expect(freeGenCapSummary(FreeGenerationType.KLING_V3_TURBO, { FREE_GEN_CAP: 'off' })).toBeNull();
  });
});
