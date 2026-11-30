import { Resolution } from '@prisma/client';
import { GenerationsService } from '../generations.service';
import type { GenerateImageDto } from '../dto/generate-image.dto';

/**
 * Foto de entrada que não sobe ANTES da cobrança: a linha sem cobrança some (como no débito que falha) em vez de ficar
 * PROCESSING sem início até o cron de presas (60 min). 56 Unlocked em 30 dias até 30/11, nenhuma com débito.
 */
describe('GenerationsService · upload da foto falhou antes da cobrança', () => {
  const ENV = 'GENERATION_UPLOAD_ROLLBACK';
  const original = process.env[ENV];
  afterEach(() => {
    if (original === undefined) delete process.env[ENV];
    else process.env[ENV] = original;
  });

  function harness(uploadOk: boolean) {
    const prisma = {
      generation: {
        create: jest.fn(async (args: any) => ({ id: 'gen-new', ...args.data })),
        update: jest.fn(async () => ({})),
        delete: jest.fn(async () => ({})),
      },
      generationInputImage: { createMany: jest.fn(async () => ({ count: 1 })) },
    };
    const uploadsService = {
      uploadBuffer: jest.fn(async () => {
        if (!uploadOk) throw new Error('storage fora do ar');
        return 'https://cdn/inputs/gen-new/input.png';
      }),
    };
    const creditsService = {
      getBalance: jest.fn(async () => ({ totalCreditsAvailable: 5_000 })),
      debit: jest.fn(async () => undefined),
      hasFreeGeneration: jest.fn(async () => false),
    };
    const generationProcessor = {
      runImageJobDirectly: jest.fn(async () => undefined),
    };
    const service = Object.assign(Object.create(GenerationsService.prototype), {
      prisma,
      uploadsService,
      creditsService,
      plansService: { calculateGenerationCost: jest.fn(async () => 235) },
      modelsService: { assertActiveBySlug: jest.fn(async () => undefined) },
      freeFix: { checkEligibility: jest.fn(), confirmClaim: jest.fn() },
      generationProcessor,
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    }) as GenerationsService;
    return { service, prisma, creditsService, generationProcessor };
  }

  const dto = (): GenerateImageDto =>
    ({
      prompt: 'mesma mulher, 30 anos, na praia',
      model: 'sem-censura',
      resolution: Resolution.RES_2K,
      aspect_ratio: '9:16',
      mime_type: 'image/png',
      images: [
        {
          base64: Buffer.from('foto').toString('base64'),
          mime_type: 'image/png',
        },
      ],
    }) as GenerateImageDto;

  describe.each(['generateImage', 'generateImageWithFallback'] as const)(
    '%s',
    (metodo) => {
      it('upload falhou: erro na hora, linha apagada, nada cobrado, nada roda', async () => {
        const h = harness(false);
        await expect(h.service[metodo]('u-1', dto())).rejects.toThrow(
          'storage fora do ar',
        );
        expect(h.prisma.generation.delete).toHaveBeenCalledWith({
          where: { id: 'gen-new' },
        });
        expect(h.creditsService.debit).not.toHaveBeenCalled();
        expect(
          h.generationProcessor.runImageJobDirectly,
        ).not.toHaveBeenCalled();
      });

      it('GENERATION_UPLOAD_ROLLBACK=off: comportamento antigo (a linha fica para o cron)', async () => {
        process.env[ENV] = 'off';
        const h = harness(false);
        await expect(h.service[metodo]('u-1', dto())).rejects.toThrow(
          'storage fora do ar',
        );
        expect(h.prisma.generation.delete).not.toHaveBeenCalled();
        expect(h.creditsService.debit).not.toHaveBeenCalled();
      });

      it('upload ok: segue igual (cobra e roda), sem apagar nada', async () => {
        const h = harness(true);
        await h.service[metodo]('u-1', dto());
        expect(h.prisma.generation.delete).not.toHaveBeenCalled();
        expect(h.creditsService.debit).toHaveBeenCalledTimes(1);
        expect(h.generationProcessor.runImageJobDirectly).toHaveBeenCalledTimes(
          1,
        );
      });
    },
  );

  it('face swap grátis do Unlocked: upload falhou apaga a linha sem gastar a cota e sem enfileirar', async () => {
    const h = harness(false);
    const consumeFreeGeneration = jest.fn(async () => undefined);
    const generationQueue = { add: jest.fn(async () => undefined) };
    h.creditsService.hasFreeGeneration.mockResolvedValue(true);
    Object.assign(h.service, {
      creditsService: { ...h.creditsService, consumeFreeGeneration },
      generationQueue,
    });

    await expect(
      h.service.generateFaceSwap('u-1', {
        source_image: Buffer.from('rosto').toString('base64'),
        target_image: Buffer.from('cena').toString('base64'),
        model_variant: 'SEM_CENSURA',
        resolution: '2K',
      } as any),
    ).rejects.toThrow('storage fora do ar');

    expect(h.prisma.generation.delete).toHaveBeenCalledWith({
      where: { id: 'gen-new' },
    });
    // antes o cron "devolvia" uma cota grátis que nunca tinha sido gasta
    expect(consumeFreeGeneration).not.toHaveBeenCalled();
    expect(generationQueue.add).not.toHaveBeenCalled();
  });
});
