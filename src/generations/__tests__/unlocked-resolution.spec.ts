import { GenerationType, Resolution } from '@prisma/client';
import { GenerationsService } from '../generations.service';
import { CreditsService } from '../../credits/credits.service';
import type { GenerateImageDto } from '../dto/generate-image.dto';
import type { GenerateFaceSwapDto } from '../dto/generate-face-swap.dto';
import {
  UNLOCKED_CAP_ENV,
  capFaceSwapResolution,
  capSeedreamResolution,
  unlockedCapOn,
} from '../unlocked-resolution';

/**
 * TKT-292: o Unlocked (Seedream na kie) para em 2K, mas o "4K" cobrava 300 créditos. O pedido em 4K nesses modelos
 * é cobrado, gravado e gerado como 2K; os modelos que entregam 4K de verdade não mudam.
 */
describe('Unlocked sem 4K (TKT-292)', () => {
  const savedFlag = process.env[UNLOCKED_CAP_ENV];
  afterEach(() => {
    if (savedFlag === undefined) delete process.env[UNLOCKED_CAP_ENV];
    else process.env[UNLOCKED_CAP_ENV] = savedFlag;
  });

  describe('regra', () => {
    it('ligada por padrão; off ou false desliga', () => {
      expect(unlockedCapOn('')).toBe(true);
      expect(unlockedCapOn(undefined)).toBe(true);
      expect(unlockedCapOn('on')).toBe(true);
      expect(unlockedCapOn(' OFF ')).toBe(false);
      expect(unlockedCapOn('false')).toBe(false);
    });

    it('4K no Unlocked e no despir vira 2K, pelo modelo ou pela variante', () => {
      expect(
        capSeedreamResolution(Resolution.RES_4K, { model: 'sem-censura' }, ''),
      ).toBe(Resolution.RES_2K);
      expect(
        capSeedreamResolution(Resolution.RES_4K, { model: 'deepdeep' }, ''),
      ).toBe(Resolution.RES_2K);
      expect(
        capSeedreamResolution(
          Resolution.RES_4K,
          { modelVariant: 'SEM_CENSURA' },
          '',
        ),
      ).toBe(Resolution.RES_2K);
      expect(
        capSeedreamResolution(
          Resolution.RES_4K,
          { modelVariant: 'DEEPDEEP' },
          '',
        ),
      ).toBe(Resolution.RES_2K);
    });

    it('modelo que entrega 4K de verdade e as outras resoluções passam intactos', () => {
      for (const model of [
        'nano-banana-2',
        'gemini-3-pro-image-preview',
        'gpt-image-2-5',
        'seedream-5-lite',
      ]) {
        expect(capSeedreamResolution(Resolution.RES_4K, { model }, '')).toBe(
          Resolution.RES_4K,
        );
      }
      expect(
        capSeedreamResolution(Resolution.RES_4K, { modelVariant: 'NB2' }, ''),
      ).toBe(Resolution.RES_4K);
      expect(capSeedreamResolution(Resolution.RES_4K, {}, '')).toBe(
        Resolution.RES_4K,
      );
      expect(
        capSeedreamResolution(Resolution.RES_2K, { model: 'sem-censura' }, ''),
      ).toBe(Resolution.RES_2K);
      expect(
        capSeedreamResolution(Resolution.RES_1K, { model: 'sem-censura' }, ''),
      ).toBe(Resolution.RES_1K);
    });

    it('UNLOCKED_CAP_2K=off devolve o 4K', () => {
      expect(
        capSeedreamResolution(
          Resolution.RES_4K,
          { model: 'sem-censura' },
          'off',
        ),
      ).toBe(Resolution.RES_4K);
      expect(capFaceSwapResolution('4K', true, 'off')).toBe('4K');
    });

    it('troca de rosto: só a sem censura perde o 4K', () => {
      expect(capFaceSwapResolution('4K', true, '')).toBe('2K');
      expect(capFaceSwapResolution('4K', false, '')).toBe('4K');
      expect(capFaceSwapResolution('2K', true, '')).toBe('2K');
      expect(capFaceSwapResolution(undefined, true, '')).toBeUndefined();
    });
  });

  describe('GenerationsService', () => {
    const PRICE: Partial<Record<Resolution, number>> = {
      [Resolution.RES_2K]: 235,
      [Resolution.RES_4K]: 300,
    };

    function harness() {
      const prisma = {
        generation: {
          create: jest.fn((args: { data: Record<string, unknown> }) =>
            Promise.resolve({ id: 'gen-new', ...args.data }),
          ),
          update: jest.fn().mockResolvedValue({}),
        },
        generationInputImage: {
          createMany: jest.fn().mockResolvedValue({ count: 2 }),
        },
      };
      const creditsService = {
        getBalance: jest
          .fn()
          .mockResolvedValue({ totalCreditsAvailable: 5_000 }),
        debit: jest.fn().mockResolvedValue(undefined),
        hasFreeGeneration: jest.fn().mockResolvedValue(false),
      };
      const plansService = {
        calculateGenerationCost: jest.fn(
          (_type: GenerationType, resolution: Resolution) =>
            Promise.resolve(PRICE[resolution] ?? 0),
        ),
      };
      const generationProcessor = {
        runImageJobDirectly: jest.fn().mockResolvedValue(undefined),
      };
      const generationQueue = { add: jest.fn().mockResolvedValue(undefined) };
      const service = Object.assign(
        Object.create(GenerationsService.prototype),
        {
          prisma,
          creditsService,
          plansService,
          modelsService: {
            assertActiveBySlug: jest.fn().mockResolvedValue(undefined),
          },
          freeFix: { checkEligibility: jest.fn(), confirmClaim: jest.fn() },
          generationProcessor,
          generationQueue,
          uploadBase64Image: jest
            .fn()
            .mockResolvedValue('https://cdn.example/input.jpg'),
          logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        },
      ) as GenerationsService;
      return {
        service,
        prisma,
        creditsService,
        plansService,
        generationProcessor,
        generationQueue,
      };
    }

    const createdResolution = (h: ReturnType<typeof harness>) =>
      h.prisma.generation.create.mock.calls[0][0].data.resolution;

    const imageDto = (
      model: string,
      resolution: Resolution,
    ): GenerateImageDto => ({
      prompt: 'a woman on the beach',
      model,
      resolution,
      aspect_ratio: '9:16',
      mime_type: 'image/png',
    });

    describe.each(['generateImage', 'generateImageWithFallback'] as const)(
      '%s',
      (method) => {
        it('Unlocked em 4K: cobra, grava e gera em 2K (235, não 300)', async () => {
          const h = harness();
          const result = await h.service[method](
            'u-1',
            imageDto('sem-censura', Resolution.RES_4K),
          );

          expect(result.creditsConsumed).toBe(235);
          expect(h.plansService.calculateGenerationCost).toHaveBeenCalledWith(
            GenerationType.TEXT_TO_IMAGE,
            Resolution.RES_2K,
            undefined,
            false,
            1,
            'SEM_CENSURA',
          );
          expect(createdResolution(h)).toBe(Resolution.RES_2K);
          expect(h.creditsService.debit).toHaveBeenCalledWith(
            'u-1',
            235,
            'GENERATION_DEBIT',
            'gen-new',
            expect.stringContaining('RES_2K'),
          );
          expect(
            h.generationProcessor.runImageJobDirectly,
          ).toHaveBeenCalledWith(
            expect.objectContaining({
              resolution: Resolution.RES_2K,
              creditsConsumed: 235,
            }),
          );
        });

        it('com UNLOCKED_CAP_2K=off volta ao 4K de antes', async () => {
          process.env[UNLOCKED_CAP_ENV] = 'off';
          const h = harness();
          const result = await h.service[method](
            'u-1',
            imageDto('sem-censura', Resolution.RES_4K),
          );
          expect(result.creditsConsumed).toBe(300);
          expect(createdResolution(h)).toBe(Resolution.RES_4K);
        });

        it('modelo que entrega 4K continua em 4K', async () => {
          const h = harness();
          await h.service[method](
            'u-1',
            imageDto('gemini-3-pro-image-preview', Resolution.RES_4K),
          );
          expect(h.plansService.calculateGenerationCost.mock.calls[0][1]).toBe(
            Resolution.RES_4K,
          );
          expect(createdResolution(h)).toBe(Resolution.RES_4K);
        });
      },
    );

    const faceSwapDto = (nsfw: boolean): GenerateFaceSwapDto => ({
      source_image: 'AAAA',
      target_image: 'BBBB',
      resolution: '4K',
      ...(nsfw ? { model_variant: 'SEM_CENSURA' } : {}),
      consent_confirmed: true,
    });

    it('troca de rosto sem censura em 4K: cobra, grava e manda à fila em 2K', async () => {
      const h = harness();
      const result = await h.service.generateFaceSwap('u-1', faceSwapDto(true));

      expect(result.creditsConsumed).toBe(235);
      expect(
        h.plansService.calculateGenerationCost.mock.calls[0].slice(0, 2),
      ).toEqual([GenerationType.FACE_SWAP, Resolution.RES_2K]);
      expect(createdResolution(h)).toBe(Resolution.RES_2K);
      expect(h.generationQueue.add).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          resolution: '2K',
          nsfw: true,
          creditsConsumed: 235,
        }),
      );
    });

    it('troca de rosto comum (Nano Banana, entrega 4K) segue em 4K', async () => {
      const h = harness();
      const result = await h.service.generateFaceSwap(
        'u-1',
        faceSwapDto(false),
      );

      expect(result.creditsConsumed).toBe(300);
      expect(createdResolution(h)).toBe(Resolution.RES_4K);
      expect(h.generationQueue.add).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ resolution: '4K', nsfw: false }),
      );
    });
  });

  describe('estimativa (POST /credits/estimate)', () => {
    function estimator() {
      const plansService = {
        calculateGenerationCost: jest
          .fn<Promise<number>, unknown[]>()
          .mockResolvedValue(235),
      };
      const service = Object.assign(Object.create(CreditsService.prototype), {
        plansService,
        getBalance: jest.fn().mockResolvedValue({
          totalCreditsAvailable: 1_000,
          freeGenerations: { SEM_CENSURA: 0 },
        }),
        isLockedByExpiredPrepaid: jest.fn().mockResolvedValue(false),
      }) as CreditsService;
      return { service, plansService };
    }

    it('Unlocked em 4K é estimado como 2K, pela variante ou pelo modelo', async () => {
      const byVariant = estimator();
      await byVariant.service.estimateCost(
        'u-1',
        GenerationType.TEXT_TO_IMAGE,
        Resolution.RES_4K,
        undefined,
        false,
        1,
        'SEM_CENSURA',
      );
      expect(
        byVariant.plansService.calculateGenerationCost.mock.calls[0][1],
      ).toBe(Resolution.RES_2K);

      const byModel = estimator();
      await byModel.service.estimateCost(
        'u-1',
        GenerationType.IMAGE_TO_IMAGE,
        Resolution.RES_4K,
        undefined,
        false,
        1,
        undefined,
        undefined,
        false,
        'sem-censura',
      );
      expect(
        byModel.plansService.calculateGenerationCost.mock.calls[0][1],
      ).toBe(Resolution.RES_2K);
    });

    it('Nano Banana em 4K segue estimado em 4K', async () => {
      const h = estimator();
      await h.service.estimateCost(
        'u-1',
        GenerationType.TEXT_TO_IMAGE,
        Resolution.RES_4K,
        undefined,
        false,
        1,
        'NB2',
      );
      expect(h.plansService.calculateGenerationCost.mock.calls[0][1]).toBe(
        Resolution.RES_4K,
      );
    });
  });
});
