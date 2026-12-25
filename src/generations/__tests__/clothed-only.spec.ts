import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { assertNotClothedOnly, clothedOnlyParameters, isClothedOnly } from '../clothed-only';
import { GenerateFaceSwapDto } from '../dto/generate-face-swap.dto';
import { GenerateImageNanoBananaDto } from '../dto/generate-image-nano-banana.dto';
import { GenerateImageDto } from '../dto/generate-image.dto';
import { GenerateVirtualTryOnDto } from '../dto/generate-virtual-try-on.dto';
import { UpscaleImageDto } from '../dto/upscale-image.dto';

describe('clothed_only', () => {
  it('só true liga a regra; ausente ou false não grava nada nos parâmetros', () => {
    expect(clothedOnlyParameters({ clothed_only: true })).toEqual({ clothedOnly: true });
    expect(clothedOnlyParameters({ clothed_only: false })).toEqual({});
    expect(clothedOnlyParameters({})).toEqual({});
  });

  it('lê os parâmetros gravados sem confiar no formato', () => {
    expect(isClothedOnly({ clothedOnly: true, freeFix: true })).toBe(true);
    for (const value of [null, undefined, 'x', [], {}, { clothedOnly: 'true' }, { clothedOnly: false }]) {
      expect(isClothedOnly(value)).toBe(false);
    }
  });

  it('a ferramenta de despir recusa o campo; sem ele, segue', () => {
    expect(() => assertNotClothedOnly({ clothed_only: true })).toThrow(BadRequestException);
    expect(() => assertNotClothedOnly({})).not.toThrow();
  });

  it.each([
    ['generate-image', GenerateImageDto],
    ['nano-banana', GenerateImageNanoBananaDto],
    ['face-swap', GenerateFaceSwapDto],
    ['virtual-try-on', GenerateVirtualTryOnDto],
    ['upscale', UpscaleImageDto],
  ])('o DTO de %s aceita o campo, mas só como booleano', async (_name, Dto) => {
    const failures = async (value: unknown) =>
      (await validate(plainToInstance(Dto as new () => object, { clothed_only: value })))
        .filter((error) => error.property === 'clothed_only').length;
    expect(await failures(true)).toBe(0);
    expect(await failures(undefined)).toBe(0);
    expect(await failures('true')).toBe(1);
  });
});
