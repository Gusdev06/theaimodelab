import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { GenerationStatus, GenerationType } from '@prisma/client';
import { GenerationProcessor } from '../queue/generation.processor';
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

/**
 * VOS_TRACE_PARAMS no fim da geração: o rastro que o provedor devolveu entra em `parameters.vos_trace`, mesclado com o
 * que já existe. Chave off (ou ausente): a escrita de conclusão é a mesma de hoje.
 */

const GEN_ID = 'gen-1';
const USER_ID = 'user-1';

type Op = { op: string; args: Record<string, any> };

function createPrisma(existingParameters: Record<string, unknown> | null) {
  return {
    generation: {
      findUnique: jest.fn(async (args: { select: Record<string, unknown> }) => {
        if (args.select.status) return { status: GenerationStatus.PROCESSING };
        if (args.select.parameters) return { parameters: existingParameters };
        return {
          type: GenerationType.VOICE_CLONE,
          quantity: 1,
          creditsConsumed: 10,
          userId: USER_ID,
          user: { isActive: true },
        };
      }),
      update: jest.fn(
        (args: Record<string, any>): Op => ({ op: 'update', args }),
      ),
      updateMany: jest.fn(
        (args: Record<string, any>): Op => ({ op: 'updateMany', args }),
      ),
    },
    generationOutput: {
      createMany: jest.fn(
        (args: Record<string, any>): Op => ({ op: 'createMany', args }),
      ),
    },
    generationInputImage: {
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    subscription: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ plan: { galleryRetentionDays: 30 } }),
    },
    $transaction: jest.fn(async (ops: Op[]) =>
      ops.map((item) =>
        item.op === 'update' ? { id: GEN_ID, userId: USER_ID } : { count: 1 },
      ),
    ),
  };
}

async function buildProcessor(
  prisma: ReturnType<typeof createPrisma>,
  env: Record<string, string>,
) {
  const moduleRef = await Test.createTestingModule({
    providers: [
      GenerationProcessor,
      { provide: PrismaService, useValue: prisma },
      { provide: CreditsService, useValue: {} },
      {
        provide: UploadsService,
        useValue: { deleteByPrefix: jest.fn().mockResolvedValue(0) },
      },
      { provide: TheaimodelabProvider, useValue: {} },
      { provide: NanoBananaProvider, useValue: {} },
      { provide: WanProvider, useValue: {} },
      { provide: FaceSwapProvider, useValue: {} },
      { provide: VeoProvider, useValue: {} },
      { provide: GrokImagineProvider, useValue: {} },
      { provide: GeminiOmniVideoProvider, useValue: {} },
      { provide: BytedanceSeedanceProvider, useValue: {} },
      { provide: KlingProvider, useValue: {} },
      { provide: ComfyDeployProvider, useValue: {} },
      { provide: WavespeedVideoProvider, useValue: {} },
      { provide: SeedreamLiteProvider, useValue: {} },
      { provide: SeedreamProvider, useValue: {} },
      { provide: GptImageProvider, useValue: {} },
      { provide: DeepDeepProvider, useValue: {} },
      { provide: WavespeedAudioProvider, useValue: {} },
      { provide: GenerationEventsService, useValue: { emit: jest.fn() } },
      { provide: PromptEnhancerService, useValue: {} },
      {
        provide: PlansService,
        useValue: { calculateGenerationCost: jest.fn(async () => 0) },
      },
      {
        provide: ConfigService,
        useValue: {
          get: jest.fn(
            (key: string, fallback?: string) => env[key] ?? fallback,
          ),
        },
      },
      { provide: ContentSafetyService, useValue: {} },
    ],
  }).compile();
  return moduleRef.get(GenerationProcessor);
}

type CompleteFn = (
  generationId: string,
  result: { outputUrls: string[]; modelUsed: string },
  startTime: number,
  provider?: string,
) => Promise<void>;

async function complete(
  env: Record<string, string>,
  existing: Record<string, unknown> | null,
  result: Record<string, unknown>,
  provider?: string,
) {
  const prisma = createPrisma(existing);
  const processor = await buildProcessor(prisma, env);
  await (
    processor as unknown as { completeGeneration: CompleteFn }
  ).completeGeneration(
    GEN_ID,
    { outputUrls: ['https://cdn.test/out.mp4'], modelUsed: 'veo3', ...result },
    Date.now(),
    provider,
  );
  const completion = prisma.generation.update.mock.calls
    .map(([args]) => args)
    .find((args) => args.data?.status === GenerationStatus.COMPLETED);
  return completion?.data as Record<string, unknown>;
}

const TRACE = {
  requested_model: 'veo3',
  effective_model: 'veo3_lite',
  prompt_delivered: true,
};

describe('GenerationProcessor · parameters.vos_trace na conclusão', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each<Record<string, string>>([{}, { VOS_TRACE_PARAMS: 'off' }])(
    'chave off (%p): rastro ignorado, conclusão igual à de hoje',
    async (env) => {
      const data = await complete(
        env,
        { resolution: '1080p' },
        { vosTrace: TRACE },
      );
      expect(data).not.toHaveProperty('parameters');
      expect(data.modelUsed).toBe('veo3');
    },
  );

  it('chave off com provider: só o provider entra, como hoje', async () => {
    const data = await complete(
      {},
      { resolution: '1080p' },
      { vosTrace: TRACE },
      'kie',
    );
    expect(data.parameters).toEqual({ resolution: '1080p', provider: 'kie' });
  });

  it('chave on sem rastro do provedor: nada novo é escrito', async () => {
    const data = await complete(
      { VOS_TRACE_PARAMS: 'on' },
      { resolution: '1080p' },
      {},
    );
    expect(data).not.toHaveProperty('parameters');
  });

  it('chave on: grava vos_trace mesclado, sem perder o que já estava em parameters', async () => {
    const existing = {
      resolution: '1080p',
      provider_tasks: { kie: 't1' },
      vos_trace: { other: 'x', prompt_delivered: false },
    };
    const data = await complete(
      { VOS_TRACE_PARAMS: 'on' },
      existing,
      { vosTrace: TRACE },
      'kie',
    );
    expect(data.parameters).toEqual({
      resolution: '1080p',
      provider_tasks: { kie: 't1' },
      provider: 'kie',
      vos_trace: { other: 'x', ...TRACE },
    });
    // o rastro não vira coluna nem chave solta
    expect(data).not.toHaveProperty('vosTrace');
  });

  it('chave on e parameters vazio: cria só o vos_trace', async () => {
    const data = await complete({ VOS_TRACE_PARAMS: 'on' }, null, {
      vosTrace: { prompt_delivered: false, seed: 42 },
    });
    expect(data.parameters).toEqual({
      vos_trace: { prompt_delivered: false, seed: 42 },
    });
  });
});
