import { Test } from '@nestjs/testing';
import type { Job } from 'bullmq';
import { GenerationStatus } from '@prisma/client';
import { GenerationProcessor } from '../queue/generation.processor';
import { GenerationJobName } from '../queue/generation-queue.constants';
import { GenerationUnrecoverableError } from '../queue/unrecoverable.error';
import { PrismaService } from '../../prisma/prisma.service';
import { CreditsService } from '../../credits/credits.service';
import { UploadsService } from '../../uploads/uploads.service';
import { TheaimodelabProvider } from '../providers/theaimodelab.provider';
import { NanoBananaProvider } from '../providers/nano-banana.provider';
import { WanProvider } from '../providers/wan.provider';
import { FaceSwapProvider } from '../providers/face-swap.provider';
import { VeoProvider } from '../providers/veo.provider';
import { GrokImagineProvider } from '../providers/grok-imagine.provider';
import { GeminiOmniVideoProvider } from '../providers/gemini-omni-video.provider';
import { BytedanceSeedanceProvider } from '../providers/bytedance-seedance.provider';
import { KlingProvider } from '../providers/kling.provider';
import { ComfyDeployProvider } from '../providers/comfydeploy.provider';
import { WavespeedVideoProvider } from '../providers/wavespeed-video.provider';
import { SeedreamLiteProvider } from '../providers/seedream-lite.provider';
import { SeedreamProvider } from '../providers/seedream.provider';
import { GptImageProvider } from '../providers/gpt-image.provider';
import { DeepDeepProvider } from '../providers/deepdeep.provider';
import { WavespeedAudioProvider } from '../providers/wavespeed-audio.provider';
import { GenerationEventsService } from '../generation-events.service';
import { PromptEnhancerService } from '../../prompt-enhancer/prompt-enhancer.service';
import { ContentSafetyService } from '../../content-safety/content-safety.service';
import { PlansService } from '../../plans/plans.service';
import { ConfigService } from '@nestjs/config';
import { ContentSafetyError, MINOR_BLOCK_USER_MESSAGE } from '../errors/content-safety.error';
import {
  CONTENT_BLOCKED_NEEDS_CONSENT_MESSAGE,
  CONTENT_BLOCKED_USER_MESSAGE,
  GenerationFailureCode,
} from '../errors/failure-reason';
import { VOS_WHITE_POLICY_TERMINAL_KEY, whitePolicyBlocksFallbackFor } from './white-policy';

/**
 * R49 · A1: recusa de política no escopo white encerra a geração (sem desvio de fornecedor, sem modelo sem censura,
 * sem reescrita do texto). Mesmo processor das specs vizinhas (generation.processor.safety.spec.ts e
 * generation-processor-fallback.spec.ts), com a chave lida do ConfigService na hora.
 * Modelo do comportamento: caso C20 do laboratório R49 (recusa do fornecedor → terminal, sem desvio nem reescrita).
 */

const GEN_ID = 'gen-1';
const USER_ID = 'user-1';
const CREDITS = 120;

const WHITE = { vos_scope: { brand: 'funvmake', permitted_scope: 'commercial_white' } };
const TAML = { vos_scope: { brand: 'taml', permitted_scope: 'taml' } };

type ScopeCase = 'white' | 'taml' | 'sem carimbo';
const parametersOf = (scope: ScopeCase): Record<string, unknown> =>
  scope === 'white' ? { ...WHITE } : scope === 'taml' ? { ...TAML } : {};

const createPrisma = (parameters: Record<string, unknown>) => ({
  generation: {
    findUnique: jest.fn().mockResolvedValue({
      status: GenerationStatus.PROCESSING,
      modelUsed: 'modelo-da-geracao',
      prompt: 'prompt gravado',
      parameters,
    }),
    update: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
  generationInputImage: {
    findMany: jest.fn().mockResolvedValue([]),
    count: jest.fn().mockResolvedValue(0),
    deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
  },
});

type PrismaMock = ReturnType<typeof createPrisma>;

const failedUpdateOf = (prisma: PrismaMock) =>
  prisma.generation.update.mock.calls
    .map(([arg]) => arg as { data: Record<string, unknown> })
    .find((arg) => arg.data.status === GenerationStatus.FAILED);

const imageJob = (overrides: Record<string, unknown> = {}): Job =>
  ({
    id: 'job-1',
    name: GenerationJobName.IMAGE,
    attemptsMade: 0,
    opts: { attempts: 2 },
    data: {
      generationId: GEN_ID,
      userId: USER_ID,
      creditsConsumed: CREDITS,
      usedFreeGeneration: false,
      prompt: 'garrafa de perfume em mesa de mármore',
      model: 'gpt-image-2',
      resolution: 'RES_2K',
      aspectRatio: '1:1',
      hasInputImages: false,
      ...overrides,
    },
  }) as unknown as Job;

const grokJob = (overrides: Record<string, unknown> = {}): Job =>
  ({
    id: 'job-2',
    name: GenerationJobName.IMAGE_TO_VIDEO_GROK,
    attemptsMade: 0,
    opts: { attempts: 2 },
    data: {
      generationId: GEN_ID,
      userId: USER_ID,
      creditsConsumed: CREDITS,
      usedFreeGeneration: false,
      prompt: 'mascote acenando na vitrine',
      resolution: '720p',
      durationSeconds: 6,
      imageUrls: ['https://cdn.test/mascote.png'],
      ...overrides,
    },
  }) as unknown as Job;

async function buildProcessor(parameters: Record<string, unknown>, config: Record<string, string>) {
  const prisma = createPrisma(parameters);
  const credits = {
    refund: jest.fn().mockResolvedValue(undefined),
    refundFreeGeneration: jest.fn().mockResolvedValue(undefined),
  };
  const contentSafety = {
    record: jest.fn().mockResolvedValue('evt-1'),
    hasConsentForGeneration: jest.fn().mockResolvedValue(false),
  };
  const promptEnhancer = { refinePromptForSafety: jest.fn() };
  const gptImage = { generateImage: jest.fn() };
  const seedream = { generateImage: jest.fn() };
  const grok = { generateImageToVideo: jest.fn(), generateTextToVideo: jest.fn() };
  const configService = {
    get: jest.fn((key: string, fallback?: string) => config[key] ?? fallback),
  };

  const moduleRef = await Test.createTestingModule({
    providers: [
      GenerationProcessor,
      { provide: PrismaService, useValue: prisma },
      { provide: CreditsService, useValue: credits },
      { provide: UploadsService, useValue: { deleteByPrefix: jest.fn().mockResolvedValue(0) } },
      { provide: TheaimodelabProvider, useValue: {} },
      { provide: NanoBananaProvider, useValue: {} },
      { provide: WanProvider, useValue: {} },
      { provide: FaceSwapProvider, useValue: {} },
      { provide: VeoProvider, useValue: {} },
      { provide: GrokImagineProvider, useValue: grok },
      { provide: GeminiOmniVideoProvider, useValue: {} },
      { provide: BytedanceSeedanceProvider, useValue: {} },
      { provide: KlingProvider, useValue: {} },
      { provide: ComfyDeployProvider, useValue: {} },
      { provide: WavespeedVideoProvider, useValue: {} },
      { provide: SeedreamLiteProvider, useValue: {} },
      { provide: SeedreamProvider, useValue: seedream },
      { provide: GptImageProvider, useValue: gptImage },
      { provide: DeepDeepProvider, useValue: {} },
      { provide: WavespeedAudioProvider, useValue: {} },
      { provide: GenerationEventsService, useValue: { emit: jest.fn() } },
      { provide: PromptEnhancerService, useValue: promptEnhancer },
      { provide: PlansService, useValue: { calculateGenerationCost: jest.fn(async () => 0) } },
      { provide: ConfigService, useValue: configService },
      { provide: ContentSafetyService, useValue: contentSafety },
    ],
  }).compile();

  const processor = moduleRef.get(GenerationProcessor);
  const ownMedia = {
    matchOwnClean: jest.fn(async (): Promise<unknown> => null),
    recordGeneration: jest.fn(async () => undefined),
  };
  (processor as unknown as { ownMediaInstance: unknown }).ownMediaInstance = ownMedia;
  const completeGeneration = jest
    .spyOn(processor as any, 'completeGeneration')
    .mockResolvedValue(undefined);
  const dispatch = jest.spyOn(processor, 'dispatch');
  return {
    processor,
    prisma,
    credits,
    contentSafety,
    promptEnhancer,
    gptImage,
    seedream,
    grok,
    ownMedia,
    completeGeneration,
    dispatch,
  };
}

const ON = { [VOS_WHITE_POLICY_TERMINAL_KEY]: 'on' };

/** Roda o job como o BullMQ: process() e, se lançar, onFailed() com o mesmo erro (job descartado: finishedOn). */
async function runLikeBullmq(processor: GenerationProcessor, job: Job): Promise<Error | undefined> {
  const error = await processor.process(job).then(
    () => undefined,
    (e: Error) => e,
  );
  if (error) {
    await processor.onFailed(Object.assign(job, { attemptsMade: 1, finishedOn: Date.now() }), error);
  }
  return error;
}

describe('R49 · A1 · recusa terminal no escopo white (VOS_WHITE_POLICY_TERMINAL)', () => {
  afterEach(() => jest.restoreAllMocks());

  const safetyRefusal = () => new ContentSafetyError('Your request was rejected by the safety system');

  describe('desvio para o modelo sem censura (fallbackToSeedream)', () => {
    it.each<[string, Record<string, string>, ScopeCase]>([
      ['chave ausente, pedido white', {}, 'white'],
      ['chave off, pedido white', { [VOS_WHITE_POLICY_TERMINAL_KEY]: 'off' }, 'white'],
      ['chave com grafia diferente de on, pedido white', { [VOS_WHITE_POLICY_TERMINAL_KEY]: 'true' }, 'white'],
      ['chave on, pedido TAML', ON, 'taml'],
      ['chave on, pedido sem carimbo', ON, 'sem carimbo'],
    ])('%s: segue para o Unlocked como hoje', async (_name, config, scope) => {
      const h = await buildProcessor(parametersOf(scope), config);
      h.gptImage.generateImage.mockRejectedValue(safetyRefusal());
      h.seedream.generateImage.mockResolvedValue({ outputUrls: ['https://cdn.test/saida.png'], modelUsed: 'seedream' });

      await expect(h.processor.process(imageJob())).resolves.toBeUndefined();

      expect(h.seedream.generateImage).toHaveBeenCalledTimes(1);
      expect(h.completeGeneration).toHaveBeenCalled();
      expect(failedUpdateOf(h.prisma)).toBeUndefined();
    });

    it('chave off: nenhuma leitura a mais do banco (mesmo número de findUnique de hoje)', async () => {
      const off = await buildProcessor(parametersOf('white'), {});
      off.gptImage.generateImage.mockRejectedValue(safetyRefusal());
      off.seedream.generateImage.mockResolvedValue({ outputUrls: ['https://cdn.test/saida.png'], modelUsed: 'seedream' });
      await off.processor.process(imageJob());

      const taml = await buildProcessor(parametersOf('taml'), ON);
      taml.gptImage.generateImage.mockRejectedValue(safetyRefusal());
      taml.seedream.generateImage.mockResolvedValue({ outputUrls: ['https://cdn.test/saida.png'], modelUsed: 'seedream' });
      await taml.processor.process(imageJob());

      // com a chave on, a TAML paga só a leitura do escopo (1 findUnique de parameters)
      expect(taml.prisma.generation.findUnique.mock.calls.length).toBe(
        off.prisma.generation.findUnique.mock.calls.length + 1,
      );
      expect(taml.prisma.generation.findUnique).toHaveBeenCalledWith({
        where: { id: GEN_ID },
        select: { parameters: true },
      });
    });

    it('chave on, pedido white: encerra sem Unlocked, com o código de bloqueio de hoje e o estorno', async () => {
      const h = await buildProcessor(parametersOf('white'), ON);
      h.gptImage.generateImage.mockRejectedValue(safetyRefusal());

      const error = await runLikeBullmq(h.processor, imageJob());

      expect(h.seedream.generateImage).not.toHaveBeenCalled();
      expect(h.gptImage.generateImage).toHaveBeenCalledTimes(1);
      // sem retry do BullMQ: o erro sai irrecuperável e é o ORIGINAL do provedor
      expect(error).toBeInstanceOf(GenerationUnrecoverableError);
      expect((error as GenerationUnrecoverableError).original).toBeInstanceOf(ContentSafetyError);
      expect(failedUpdateOf(h.prisma)?.data).toEqual({
        status: GenerationStatus.FAILED,
        errorCode: GenerationFailureCode.CONTENT_SAFETY_BLOCKED,
        errorMessage: CONTENT_BLOCKED_USER_MESSAGE,
      });
      expect(h.credits.refund).toHaveBeenCalledWith(USER_ID, CREDITS, GEN_ID);
      // nenhum desvio registrado nem tentado
      expect(h.dispatch.mock.calls.map(([name]) => name)).toEqual([GenerationJobName.IMAGE]);
      expect(h.contentSafety.record).not.toHaveBeenCalled();
    });

    it('chave on, pedido white, banco fora na leitura do escopo: na dúvida, sem desvio', async () => {
      const h = await buildProcessor(parametersOf('white'), ON);
      h.gptImage.generateImage.mockRejectedValue(safetyRefusal());
      const statusRow = { status: GenerationStatus.PROCESSING, parameters: {}, createdAt: new Date() };
      h.prisma.generation.findUnique.mockImplementation(async (args: { select?: Record<string, unknown> }) => {
        if (args?.select && 'parameters' in args.select && Object.keys(args.select).length === 1) {
          throw Object.assign(new Error('conexão caiu com o prompt dentro'), { code: 'P1001' });
        }
        return statusRow;
      });

      await runLikeBullmq(h.processor, imageJob());

      expect(h.seedream.generateImage).not.toHaveBeenCalled();
      expect(failedUpdateOf(h.prisma)?.data.errorCode).toBe(GenerationFailureCode.CONTENT_SAFETY_BLOCKED);
    });
  });

  describe('reescrita do texto no mesmo provedor (retryWithRefinedPrompt)', () => {
    it('chave off, pedido white: reescreve e entrega como hoje', async () => {
      const h = await buildProcessor(parametersOf('white'), {});
      h.grok.generateImageToVideo
        .mockRejectedValueOnce(new ContentSafetyError('content policy violation'))
        .mockResolvedValueOnce({ outputUrls: ['https://cdn.test/video.mp4'], modelUsed: 'grok' });
      h.promptEnhancer.refinePromptForSafety.mockResolvedValue('mascote acenando, enquadramento aberto');

      await expect(h.processor.process(grokJob())).resolves.toBeUndefined();

      expect(h.promptEnhancer.refinePromptForSafety).toHaveBeenCalledTimes(1);
      expect(h.grok.generateImageToVideo).toHaveBeenCalledTimes(2);
      expect(h.completeGeneration).toHaveBeenCalled();
    });

    it('chave on, pedido TAML: reescreve e entrega como hoje', async () => {
      const h = await buildProcessor(parametersOf('taml'), ON);
      h.grok.generateImageToVideo
        .mockRejectedValueOnce(new ContentSafetyError('content policy violation'))
        .mockResolvedValueOnce({ outputUrls: ['https://cdn.test/video.mp4'], modelUsed: 'grok' });
      h.promptEnhancer.refinePromptForSafety.mockResolvedValue('mascote acenando, enquadramento aberto');

      await expect(h.processor.process(grokJob())).resolves.toBeUndefined();

      expect(h.promptEnhancer.refinePromptForSafety).toHaveBeenCalledTimes(1);
      expect(h.completeGeneration).toHaveBeenCalled();
    });

    it('chave on, pedido white: não reescreve, não troca de fornecedor e encerra com estorno', async () => {
      const h = await buildProcessor(parametersOf('white'), ON);
      h.grok.generateImageToVideo.mockRejectedValue(new ContentSafetyError('content policy violation'));

      const error = await runLikeBullmq(h.processor, grokJob());

      expect(h.promptEnhancer.refinePromptForSafety).not.toHaveBeenCalled();
      expect(h.grok.generateImageToVideo).toHaveBeenCalledTimes(1);
      expect(h.dispatch.mock.calls.map(([name]) => name)).toEqual([GenerationJobName.IMAGE_TO_VIDEO_GROK]);
      expect(error).toBeInstanceOf(GenerationUnrecoverableError);
      expect(failedUpdateOf(h.prisma)?.data.errorCode).toBe(GenerationFailureCode.CONTENT_SAFETY_BLOCKED);
      expect(h.credits.refund).toHaveBeenCalledWith(USER_ID, CREDITS, GEN_ID);
    });
  });

  describe('as travas de hoje decidem antes e continuam iguais', () => {
    it('chave on, pedido white, recusa por MENOR: CONTENT_POLICY_MINOR e 1 MINOR_BLOCKED, como hoje', async () => {
      const h = await buildProcessor(parametersOf('white'), ON);
      h.gptImage.generateImage.mockRejectedValue(new ContentSafetyError('Request blocked (support code: 58061214)'));

      await expect(h.processor.process(imageJob())).resolves.toBeUndefined();

      expect(h.seedream.generateImage).not.toHaveBeenCalled();
      expect(failedUpdateOf(h.prisma)?.data).toEqual({
        status: GenerationStatus.FAILED,
        errorCode: GenerationFailureCode.CONTENT_POLICY_MINOR,
        errorMessage: MINOR_BLOCK_USER_MESSAGE,
      });
      expect(h.contentSafety.record).toHaveBeenCalledTimes(1);
    });

    /** Foto do pedido guardada na geração; a leitura do processor devolve também dona e fotos (prepareOwnImagesForUnlocked). */
    const withStoredPhoto = (h: Awaited<ReturnType<typeof buildProcessor>>, parameters: Record<string, unknown>) => {
      h.prisma.generationInputImage.findMany.mockResolvedValue([{ url: 'https://cdn.test/foto.png' }]);
      h.prisma.generationInputImage.count.mockResolvedValue(1);
      h.prisma.generation.findUnique.mockResolvedValue({
        status: GenerationStatus.PROCESSING,
        modelUsed: 'modelo-da-geracao',
        prompt: 'prompt gravado',
        userId: USER_ID,
        parameters,
        inputImages: [{ url: 'https://cdn.test/foto.png' }],
      });
    };

    it.each<[string, Record<string, string>, ScopeCase]>([
      ['chave off, pedido white', {}, 'white'],
      ['chave on, pedido TAML', ON, 'taml'],
    ])('%s, foto sem atestado: CONTENT_BLOCKED_NEEDS_CONSENT, como hoje', async (_name, config, scope) => {
      const h = await buildProcessor(parametersOf(scope), config);
      withStoredPhoto(h, parametersOf(scope));
      h.gptImage.generateImage.mockRejectedValue(safetyRefusal());

      await expect(h.processor.process(imageJob({ hasInputImages: true }))).resolves.toBeUndefined();

      expect(h.seedream.generateImage).not.toHaveBeenCalled();
      expect(failedUpdateOf(h.prisma)?.data).toEqual({
        status: GenerationStatus.FAILED,
        errorCode: GenerationFailureCode.CONTENT_BLOCKED_NEEDS_CONSENT,
        errorMessage: CONTENT_BLOCKED_NEEDS_CONSENT_MESSAGE,
      });
    });

    // Revisão E02-R3: o white encerra ANTES de conferir e preparar as fotos para o Unlocked. Sem isso a trilha dizia
    // "Unlocked com a cópia guardada" (fallbackMedia gravado) numa geração que nunca foi ao Unlocked. No white o
    // atestado não destrava desvio nenhum, então a recusa encerra com o código de política (não pede atestado).
    it('chave on, pedido white, foto (própria ou não) sem atestado: encerra pela recusa, sem conferir a origem da foto nem gravar fallbackMedia', async () => {
      const h = await buildProcessor(parametersOf('white'), ON);
      withStoredPhoto(h, parametersOf('white'));
      h.ownMedia.matchOwnClean.mockResolvedValue([
        {
          inputUrl: 'https://cdn.test/foto.png',
          generationId: 'gen-modelo',
          outputOrder: 0,
          outputUrl: 'https://s3.test/gen-modelo/0.png',
          distance: 2,
          thumbDiff: 3,
        },
      ]);
      h.gptImage.generateImage.mockRejectedValue(safetyRefusal());
      const logs = jest.spyOn((h.processor as unknown as { logger: { log: (m: string) => void } }).logger, 'log');

      const error = await runLikeBullmq(h.processor, imageJob({ hasInputImages: true }));

      expect(h.seedream.generateImage).not.toHaveBeenCalled();
      expect(h.ownMedia.matchOwnClean).not.toHaveBeenCalled();
      const wroteFallbackMedia = h.prisma.generation.update.mock.calls.some(([arg]) =>
        JSON.stringify((arg as { data: unknown }).data).includes('fallbackMedia'),
      );
      expect(wroteFallbackMedia).toBe(false);
      expect(logs.mock.calls.some(([m]) => String(m).includes('Unlocked com a cópia guardada'))).toBe(false);
      expect(error).toBeInstanceOf(GenerationUnrecoverableError);
      expect((error as GenerationUnrecoverableError).original).toBeInstanceOf(ContentSafetyError);
      expect(failedUpdateOf(h.prisma)?.data.errorCode).toBe(GenerationFailureCode.CONTENT_SAFETY_BLOCKED);
      expect(h.credits.refund).toHaveBeenCalledWith(USER_ID, CREDITS, GEN_ID);
    });
  });
});

describe('R49 · A1 · troca de fornecedor no tryFallback (Veo recusado → MiniMax)', () => {
  type GenerationRecord = {
    id: string;
    userId: string;
    status: string;
    type: string;
    modelUsed: string;
    durationSeconds: number | null;
    aspectRatio: string | null;
    createdAt: Date;
    creditsConsumed: number;
    usedFreeGeneration: boolean;
    parameters: Record<string, unknown> | null;
  };

  const makeRecord = (parameters: Record<string, unknown>): GenerationRecord => ({
    id: GEN_ID,
    userId: USER_ID,
    status: 'PROCESSING',
    type: 'TEXT_TO_VIDEO',
    modelUsed: 'veo3_fast',
    durationSeconds: null,
    aspectRatio: '9:16',
    createdAt: new Date(),
    creditsConsumed: 1920,
    usedFreeGeneration: false,
    parameters: { provider: 'kie', ...parameters },
  });

  const veoJob = () => ({
    generationId: GEN_ID,
    userId: USER_ID,
    creditsConsumed: 1920,
    usedFreeGeneration: false,
    prompt: 'garrafa girando sobre fundo branco',
    model: 'veo3_fast',
    resolution: 'RES_1080P',
    aspectRatio: '9:16',
    generateAudio: true,
  });

  // mesmo construtor posicional da generation-processor-fallback.spec.ts
  function setup(record: GenerationRecord, config: Record<string, string>) {
    const prisma = {
      generation: {
        findUnique: jest.fn(async () => ({ ...record, parameters: record.parameters ? { ...record.parameters } : null })),
        update: jest.fn(async ({ data }: { data: Partial<GenerationRecord> }) => {
          Object.assign(record, data);
          return record;
        }),
      },
      generationInputImage: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    };
    const creditsService = {
      adjustGenerationCost: jest.fn(async () => undefined),
      refund: jest.fn(async () => undefined),
      refundFreeGeneration: jest.fn(async () => undefined),
    };
    const plansService = { calculateGenerationCost: jest.fn(async () => 0) };
    const configService = { get: jest.fn((key: string, fallback?: string) => config[key] ?? fallback) };
    const contentSafety = { hasConsentForGeneration: jest.fn(async () => false) };
    const middle = Array.from({ length: 17 }, () => ({}));
    const ProcessorCtor = GenerationProcessor as unknown as new (...args: unknown[]) => GenerationProcessor;
    const processor = new ProcessorCtor(
      prisma,
      creditsService,
      ...middle,
      { emit: jest.fn() },
      {},
      plansService,
      configService,
      contentSafety,
    );
    const ownMedia = {
      matchOwnClean: jest.fn(async (): Promise<unknown> => null),
      recordGeneration: jest.fn(async () => undefined),
    };
    (processor as unknown as { ownMediaInstance: unknown }).ownMediaInstance = ownMedia;
    const calls: string[] = [];
    return { processor, prisma, calls, ownMedia };
  }

  function scriptDispatch(processor: GenerationProcessor, record: GenerationRecord, calls: string[], primaryError: Error) {
    jest.spyOn(processor, 'dispatch').mockImplementation(async (jobName: string) => {
      calls.push(jobName);
      if (calls.length === 1) throw primaryError;
      record.status = 'COMPLETED';
      record.modelUsed = 'wavespeed-ai/minimax-h3/text-to-video';
    });
  }

  afterEach(() => jest.restoreAllMocks());

  const blocked = () => new ContentSafetyError('Veo generation failed: public error unsafe image upload.');

  it.each<[string, Record<string, string>, Record<string, unknown>]>([
    ['chave ausente, pedido white', {}, WHITE],
    ['chave on, pedido TAML', ON, TAML],
    ['chave on, pedido sem carimbo', ON, {}],
  ])('%s: bloqueio de conteúdo cai no MiniMax como hoje', async (_name, config, parameters) => {
    const record = makeRecord(parameters);
    const { processor, calls } = setup(record, config);
    scriptDispatch(processor, record, calls, blocked());

    await processor.dispatchWithFallback(GenerationJobName.TEXT_TO_VIDEO_KIE, veoJob() as any, { queued: true });

    expect(calls).toEqual([GenerationJobName.TEXT_TO_VIDEO_KIE, GenerationJobName.MINIMAX_H3_TEXT_TO_VIDEO]);
    // o carimbo sobrevive à conclusão pelo desvio (merge, nunca sobrescrita)
    expect(record.parameters).toMatchObject({ fallbackKind: 'safety', ...parameters });
  });

  it('chave on, pedido white: sem MiniMax, irrecuperável com o erro original, nada gravado como desvio', async () => {
    const record = makeRecord(WHITE);
    const { processor, calls } = setup(record, ON);
    const original = blocked();
    scriptDispatch(processor, record, calls, original);

    const error = await processor
      .dispatchWithFallback(GenerationJobName.TEXT_TO_VIDEO_KIE, veoJob() as any, { queued: true })
      .catch((e: Error) => e);

    expect(calls).toEqual([GenerationJobName.TEXT_TO_VIDEO_KIE]);
    expect(error).toBeInstanceOf(GenerationUnrecoverableError);
    expect((error as GenerationUnrecoverableError).original).toBe(original);
    expect(record.parameters).toEqual({ provider: 'kie', ...WHITE });
  });

  it('chave on, pedido white, falha TÉCNICA (não é recusa de política): o desvio de hoje continua', async () => {
    const record = makeRecord(WHITE);
    const { processor, calls } = setup(record, ON);
    scriptDispatch(processor, record, calls, new Error('Veo generation failed: internal error, please try again later.'));

    await processor.dispatchWithFallback(GenerationJobName.TEXT_TO_VIDEO_KIE, veoJob() as any, { queued: true });

    expect(calls).toEqual([GenerationJobName.TEXT_TO_VIDEO_KIE, GenerationJobName.MINIMAX_H3_TEXT_TO_VIDEO]);
    expect(record.parameters).toMatchObject({ fallbackKind: 'provider', ...WHITE });
  });

  // Revisão E02-R1: a foto própria faz a falha TÉCNICA passar pela guarda de segurança (allow_fallback). A regra do
  // white só vale para recusa de política; antes do conserto, com a chave on, o white perdia aqui o desvio de hoje.
  it.each<[string, Record<string, string>]>([
    ['chave off', {}],
    ['chave on', ON],
  ])('%s, pedido white, falha TÉCNICA com foto própria: desvia para o MiniMax como hoje', async (_name, config) => {
    const record = { ...makeRecord(WHITE), type: 'IMAGE_TO_VIDEO' };
    const { processor, calls, ownMedia } = setup(record, config);
    ownMedia.matchOwnClean.mockResolvedValue([
      {
        inputUrl: 'https://cdn/in.jpg',
        generationId: 'gen-modelo',
        outputOrder: 0,
        outputUrl: 'https://s3/gen-modelo/0.png',
        distance: 2,
        thumbDiff: 3,
      },
    ]);
    scriptDispatch(processor, record, calls, new Error('Veo generation failed: internal error, please try again later.'));

    await processor.dispatchWithFallback(
      GenerationJobName.IMAGE_TO_VIDEO_KIE,
      { ...veoJob(), imageUrls: ['https://cdn/in.jpg'] } as any,
      { queued: true },
    );

    expect(calls).toEqual([GenerationJobName.IMAGE_TO_VIDEO_KIE, GenerationJobName.MINIMAX_H3_IMAGE_TO_VIDEO]);
    expect(record.parameters).toMatchObject({ fallbackKind: 'provider', ...WHITE });
  });
});

describe('whitePolicyBlocksFallbackFor', () => {
  const deps = (config: Record<string, string>, findUnique: jest.Mock) => ({
    config: { get: (key: string, fallback: string) => config[key] ?? fallback },
    prisma: { generation: { findUnique } },
    logger: { warn: jest.fn() },
  });

  it('chave off: não lê o banco', async () => {
    const findUnique = jest.fn();
    await expect(whitePolicyBlocksFallbackFor(deps({}, findUnique), GEN_ID)).resolves.toBe(false);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it.each<[unknown, boolean]>([
    [WHITE, true],
    [TAML, false],
    [{}, false],
    [null, false],
    [{ vos_scope: 'commercial_white' }, false],
    [{ vos_scope: { permitted_scope: 'COMMERCIAL_WHITE' } }, false],
  ])('parâmetros %j → %s', async (parameters, expected) => {
    const findUnique = jest.fn(async () => ({ parameters }));
    await expect(whitePolicyBlocksFallbackFor(deps(ON, findUnique), GEN_ID)).resolves.toBe(expected);
  });

  it('erro de banco: conta como white e o log não traz a mensagem do Prisma', async () => {
    const findUnique = jest.fn(async () => {
      throw Object.assign(new Error('falhou com prompt secreto'), { code: 'P1001' });
    });
    const d = deps(ON, findUnique);
    await expect(whitePolicyBlocksFallbackFor(d, GEN_ID)).resolves.toBe(true);
    expect(d.logger.warn).toHaveBeenCalledWith(expect.stringContaining('P1001'));
    expect(d.logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('prompt secreto'));
  });
});
