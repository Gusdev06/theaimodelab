import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Optional,
} from '@nestjs/common';
import { liftFaceSwapResolution, liftImageResolution } from './image-min-resolution';
import { capFaceSwapResolution, capSeedreamResolution } from './unlocked-resolution';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import * as sharp from 'sharp';
import { PrismaService } from '../prisma/prisma.service';
import {
  CreditsService,
  resolveFreeGenerationType,
  wanFreeOnLtxType,
} from '../credits/credits.service';
import { freeGenWithinCap, VEO_FIXED_SECONDS, type FreeGenRequestShape } from '../credits/free-gen-caps';
import { PlansService } from '../plans/plans.service';
import {
  FREE_FIX_UNLOCKED_IMAGE_REQUEST,
  FreeFixService,
  type FreeFixEligibility,
} from '../credits/free-fix.service';
import { ModelsService } from '../models/models.service';
import { VoicesService } from '../voices/voices.service';
import { ContentSafetyService } from '../content-safety/content-safety.service';
import { safetyExcerpt } from '../content-safety/content-safety.interceptor';
import { PromptJudgeService } from '../content-safety/prompt-judge/prompt-judge.service';
import { BusinessException } from '../common/exceptions/business.exception';
import {
  AiModelType,
  ContentSafetyEventKind,
  FreeGenerationType,
  GenerationType,
  GenerationStatus,
  CreditTransactionType,
  Resolution,
  GenerationImageRole,
  Prisma,
  SubscriptionStatus,
} from '@prisma/client';
import { GenerationFiltersDto } from './dto/generation-filters.dto';
import {
  GenerationResponseDto,
  CreateGenerationResponseDto,
} from './dto/generation-response.dto';
import { publicGenerationParameters } from './utils/public-parameters';
import { PaginatedResponseDto } from '../common/dto/paginated-response.dto';
import { UploadsService } from '../uploads/uploads.service';
import { GenerateVideoTextToVideoDto } from './dto/videos/generate-video-text-to-video.dto';
import { GenerateVideoImageToVideoDto } from './dto/videos/generate-video-image-to-video.dto';
import { GenerateVideoWithReferencesDto } from './dto/videos/generate-video-with-references.dto';
import { GenerateMotionControlDto } from './dto/videos/generate-motion-control.dto';
import {
  fitsWan3ReferenceKie,
  HEAD_SWAP_MAX_INPUT_SECONDS,
  HEAD_SWAP_MODEL,
  HEAD_SWAP_MODEL_VARIANT,
  HEAD_SWAP_SLUG,
  isHeadSwapEngine,
  isWan3Engine,
  isWanEngine,
  resolveMotionControlRequest,
  wan3ReferenceOnKie,
  WAN_ANIMATE_MODEL,
  WAN_ANIMATE_MODEL_VARIANT,
  WAN_ANIMATE_SLUG,
  WAN3_REFERENCE_MODEL,
  WAN3_REFERENCE_MODEL_VARIANT,
  WAN3_REFERENCE_SLUG,
  WAN3_VOICE_MAX_SECONDS,
  WAN3_VOICE_MAX_UPLOAD_BYTES,
  WAN3_VOICE_MIN_SECONDS,
  WAN3_REFERENCE_MAX_INPUT_SECONDS,
} from './motion-control-engine';
import { prepareBilledVideo } from './utils/billed-video.util';
import { getVideoDurationSeconds } from './utils/video-duration.util';
import { normalizeVoiceSample } from './utils/voice-sample.util';

const MOTION_CONTROL_MIN_SECONDS = 3;
const MOTION_CONTROL_MAX_SECONDS = 30;
import { GenerateImageDto } from './dto/generate-image.dto';
import { UpscaleImageDto } from './dto/upscale-image.dto';
import { GenerateImageNanoBananaDto } from './dto/generate-image-nano-banana.dto';
import { GenerateVirtualTryOnDto } from './dto/generate-virtual-try-on.dto';
import { GenerateFaceSwapDto } from './dto/generate-face-swap.dto';
import { assertNotClothedOnly, clothedOnlyParameters } from './clothed-only';
import { withVosScope, withVosScopeData } from './visual-os/vos-scope';
import { GenerateVeoKieTextToVideoDto } from './dto/videos/generate-veo-kie-text-to-video.dto';
import { GenerateVeoKieImageToVideoDto } from './dto/videos/generate-veo-kie-image-to-video.dto';
import { GenerateVeoKieReferenceToVideoDto } from './dto/videos/generate-veo-kie-reference-to-video.dto';
import { GenerateGrokImagineImageToVideoDto } from './dto/videos/generate-grok-imagine-image-to-video.dto';
import { GenerateGrokImagineTextToVideoDto } from './dto/videos/generate-grok-imagine-text-to-video.dto';
import { GenerateGeminiOmniVideoDto } from './dto/videos/generate-gemini-omni-video.dto';
import {
  GenerateSeedanceVideoDto,
  SEEDANCE_MAX_DURATION,
} from './dto/videos/generate-seedance-video.dto';
import { GenerateKlingImageToVideoDto } from './dto/videos/generate-kling-image-to-video.dto';
import { GenerateComfyDeployImageToVideoDto } from './dto/videos/generate-comfydeploy-image-to-video.dto';
import { GenerateWavespeedImageToVideoDto } from './dto/videos/generate-wavespeed-image-to-video.dto';
import { GenerateWavespeedSeedanceImageToVideoDto } from './dto/videos/generate-wavespeed-seedance-image-to-video.dto';
import { GenerateMinimaxH3TextToVideoDto } from './dto/videos/generate-minimax-h3-text-to-video.dto';
import { GenerateMinimaxH3ImageToVideoDto } from './dto/videos/generate-minimax-h3-image-to-video.dto';
import { GenerateMinimaxH3ReferenceToVideoDto } from './dto/videos/generate-minimax-h3-reference-to-video.dto';
import { GenerateTextToSpeechDto } from './dto/generate-text-to-speech.dto';
import { GenerateTalkingAvatarDto } from './dto/generate-talking-avatar.dto';
import { GenerateMultipleAnglesDto } from './dto/generate-multiple-angles.dto';
import {
  MULTIPLE_ANGLES_CREDITS,
  MULTIPLE_ANGLES_JUDGE_MATCH,
  MULTIPLE_ANGLES_MODEL,
  MULTIPLE_ANGLES_ROUTE,
  MULTIPLE_ANGLES_SLUG,
  MULTIPLE_ANGLES_SOURCE_MATCH_PREFIX,
  MULTIPLE_ANGLES_SOURCE_MESSAGE,
  type MultipleAnglesLineage,
  type MultipleAnglesSourceProblem,
  multipleAnglesJudgeTexts,
  multipleAnglesPrompt,
  multipleAnglesSafety,
  multipleAnglesSourceProblem,
  resolveMultipleAnglesLineage,
} from './multiple-angles.constants';
import {
  TALKING_AVATAR_MODEL,
  TALKING_AVATAR_SLUG,
  estimateTalkingAvatarCost,
  talkingAvatarPlanAllowed,
  talkingAvatarPlansFrom,
  talkingAvatarSeconds,
  talkingAvatarVoiceFor,
} from './talking-avatar.constants';
import { GenerateVoiceCloneDto } from './dto/generate-voice-clone.dto';
import { getModelVariant, resolveModelVariant } from './model-variant';



/**
 * Normaliza nomes legados de modelos para os slugs atuais do banco (tabela ai_models).
 * Necessário porque alguns DTOs ainda aceitam nomes antigos do Vertex AI.
 */
function normalizeVideoModelSlug(model: string): string {
  const LEGACY_SLUG_MAP: Record<string, string> = {
    'veo-3.1-fast-generate-001': 'theaimodelab-fast',
    'veo-3.1-generate-001': 'theaimodelab-quality',
  };
  return LEGACY_SLUG_MAP[model] ?? model;
}

/**
 * Para modelos The AI Model Lab (THEAIMODELAB_FAST / THEAIMODELAB_QUALITY), a resolução 4K
 * é gerada internamente como 1080p no provider, mas cobrada como 4K.
 * O registro no banco mantém RES_4K para exibição no frontend.
 */
function effectiveVideoResolution(
  resolution: Resolution,
  modelVariant: string | null,
): Resolution {
  const isTheaimodelab =
    modelVariant === 'THEAIMODELAB_FAST' || modelVariant === 'THEAIMODELAB_QUALITY';
  if (isTheaimodelab && resolution === Resolution.RES_4K) {
    return Resolution.RES_1080P;
  }
  return resolution;
}
import { GenerationProcessor } from './queue/generation.processor';
import {
  GENERATION_QUEUE,
  GENERATION_UNLIMITED_QUEUE,
  GenerationJobName,
  ImageJobData,
  ImageNanoBananaJobData,
  TextToVideoJobData,
  ImageToVideoJobData,
  ReferenceVideoJobData,
  MotionControlJobData,
  VirtualTryOnJobData,
  FaceSwapJobData,
  TextToVideoKieJobData,
  ImageToVideoKieJobData,
  ReferenceToVideoKieJobData,
  ImageToVideoGrokJobData,
  KlingImageToVideoJobData,
  ComfyDeployImageToVideoJobData,
  WavespeedImageToVideoJobData,
  WavespeedSeedanceImageToVideoJobData,
  MinimaxH3TextToVideoJobData,
  MinimaxH3ImageToVideoJobData,
  MinimaxH3ReferenceToVideoJobData,
  TextToVideoGrokJobData,
  OmniVideoJobData,
  OmniVideoClipData,
  SeedanceVideoJobData,
  TalkingAvatarJobData,
  MultipleAnglesJobData,
  TextToSpeechJobData,
  VoiceCloneJobData,
} from './queue/generation-queue.constants';
import { UnlimitedService } from '../unlimited/unlimited.service';
import { UnlimitedEligibility } from '../unlimited/unlimited.types';
import { InflightRunsService } from '../shutdown/inflight-runs.service';
import { UPSCALE_TOOL_PROMPT } from './quality-edit';
import { OwnMediaProvenance } from './provenance/own-media';

type GenerationWithRelations = {
  id: string;
  type: GenerationType;
  status: GenerationStatus;
  prompt: string | null;
  negativePrompt: string | null;
  resolution: Resolution;
  durationSeconds: number | null;
  hasAudio: boolean;
  modelUsed: string;
  parameters: unknown;
  hasWatermark: boolean;
  creditsConsumed: number;
  processingTimeMs: number | null;
  errorMessage: string | null;
  errorCode: string | null;
  isFavorited: boolean;
  createdAt: Date;
  completedAt: Date | null;
  outputs: Array<{
    id: string;
    url: string;
    thumbnailUrl: string | null;
    mimeType: string | null;
    order: number;
  }>;
};

@Injectable()
export class GenerationsService {
  private readonly logger = new Logger(GenerationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly creditsService: CreditsService,
    private readonly plansService: PlansService,
    private readonly uploadsService: UploadsService,
    private readonly modelsService: ModelsService,
    private readonly voicesService: VoicesService,
    private readonly freeFix: FreeFixService,
    @InjectQueue(GENERATION_QUEUE) private readonly generationQueue: Queue,
    @InjectQueue(GENERATION_UNLIMITED_QUEUE)
    private readonly unlimitedQueue: Queue,
    private readonly generationProcessor: GenerationProcessor,
    private readonly unlimitedService: UnlimitedService,
    private readonly contentSafety: ContentSafetyService,
    @Optional() private readonly promptJudge?: PromptJudgeService,
    @Optional() private readonly inflightRuns?: InflightRunsService,
  ) {}

  /** Registra a execução fora da fila para o deploy esperar ela terminar (TKT-306). */
  private trackDirectRun<T>(label: string, run: Promise<T>): Promise<T> {
    return this.inflightRuns ? this.inflightRuns.track(label, run) : run;
  }

  private isSeedream(model: string | undefined | null): boolean {
    return model === 'sem-censura';
  }

  private runSeedreamDirectly(data: ImageJobData): void {
    this.trackDirectRun(
      `image:${data.generationId}`,
      this.generationProcessor.runImageJobDirectly(data),
    )
      .catch((err) =>
        this.logger.error(
          `Seedream direct run failed for ${data.generationId}: ${(err as Error).message}`,
          (err as Error).stack,
        ),
      );
  }

  private runTalkingAvatarDirectly(data: TalkingAvatarJobData): void {
    this.trackDirectRun(
      `talking-avatar:${data.generationId}`,
      this.generationProcessor.runTalkingAvatarDirectly(data),
    )
      .catch((err) =>
        this.logger.error(
          `Talking avatar direct run failed for ${data.generationId}: ${(err as Error).message}`,
          (err as Error).stack,
        ),
      );
  }

  private runMultipleAnglesDirectly(data: MultipleAnglesJobData): void {
    this.trackDirectRun(
      `multiple-angles:${data.generationId}`,
      this.generationProcessor.runMultipleAnglesDirectly(data),
    )
      .catch((err) =>
        this.logger.error(
          `Multiple angles direct run failed for ${data.generationId}: ${(err as Error).message}`,
          (err as Error).stack,
        ),
      );
  }

  private runTextToSpeechDirectly(data: TextToSpeechJobData): void {
    this.trackDirectRun(
      `tts:${data.generationId}`,
      this.generationProcessor.runTextToSpeechDirectly(data),
    )
      .catch((err) =>
        this.logger.error(
          `TTS direct run failed for ${data.generationId}: ${(err as Error).message}`,
          (err as Error).stack,
        ),
      );
  }

  private runVoiceCloneDirectly(data: VoiceCloneJobData): void {
    this.generationProcessor
      .runVoiceCloneDirectly(data)
      .catch((err) =>
        this.logger.error(
          `Voice clone direct run failed for ${data.generationId}: ${(err as Error).message}`,
          (err as Error).stack,
        ),
      );
  }

  // ─── Unlimited mode: status público ───────────────────────────

  async getUnlimitedStatus(userId: string) {
    const planContext = await this.unlimitedService.getPlanContext(userId);
    if (!planContext) {
      return {
        eligible: false,
        planSlug: null as string | null,
        models: [],
        usageCount: 0,
        hasActiveJob: false,
      };
    }

    const [usageCount, hasActiveJob] = await Promise.all([
      this.unlimitedService.countUsageWindow(userId),
      this.unlimitedService.isLocked(userId),
    ]);

    return {
      eligible: true,
      planSlug: planContext.planSlug,
      models: planContext.models,
      usageCount,
      hasActiveJob,
    };
  }

  // ─── Unlimited mode helpers ───────────────────────────────────

  /**
   * Valida elegibilidade do usuário para o modo ilimitado. Throws com HTTP
   * apropriado quando bloqueado, retorna `UnlimitedEligibility` quando ok.
   */
  private async validateUnlimitedOrThrow(
    userId: string,
    modelVariant: string | null,
    resolution: Resolution,
  ): Promise<UnlimitedEligibility> {
    if (!modelVariant) {
      throw new BadRequestException({
        code: 'UNLIMITED_MODEL_NOT_ALLOWED',
        message: 'Este modelo não está disponível no modo ilimitado.',
      });
    }

    const eligibility = await this.unlimitedService.checkEligibility(
      userId,
      modelVariant,
      resolution,
    );

    if (eligibility.allowed) return eligibility;

    switch (eligibility.reason) {
      case 'plan_not_unlimited':
        throw new ForbiddenException({
          code: 'UNLIMITED_PLAN_REQUIRED',
          message:
            'Seu plano atual não inclui o modo ilimitado. Faça upgrade para Creator, Pro, Advanced ou Studio.',
        });
      case 'model_not_allowed':
        throw new ForbiddenException({
          code: 'UNLIMITED_MODEL_NOT_ALLOWED',
          message:
            'Este modelo/resolução não está disponível no modo ilimitado do seu plano.',
        });
      case 'daily_budget_reached':
        throw new HttpException(
          {
            code: 'UNLIMITED_DAILY_BUDGET_REACHED',
            message:
              'Você usou a cota diária de imagens ilimitadas do seu plano. Ela volta em até 24 horas; enquanto isso, dá para gerar usando os créditos do plano.',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      case 'hard_cap_reached':
        throw new HttpException(
          {
            code: 'UNLIMITED_DAILY_CAP_REACHED',
            message:
              'Nossos servidores estão sobrecarregados no momento. Tente novamente em alguns minutos.',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      default:
        throw new ForbiddenException({
          code: 'UNLIMITED_NOT_ALLOWED',
          message: 'Geração ilimitada indisponível.',
        });
    }
  }

  /**
   * Combina elegibilidade + acquire lock numa única chamada. Garante que o
   * lock é adquirido ANTES de qualquer escrita no banco (Generation), evitando
   * registros órfãos em PROCESSING quando há concorrência (2 cliques rápidos,
   * 2 abas, etc.).
   */
  private async reserveUnlimitedOrThrow(
    userId: string,
    modelVariant: string | null,
    resolution: Resolution,
  ): Promise<UnlimitedEligibility> {
    const eligibility = await this.validateUnlimitedOrThrow(
      userId,
      modelVariant,
      resolution,
    );
    const locked = await this.unlimitedService.acquireLock(userId);
    if (!locked) {
      throw new HttpException(
        {
          code: 'UNLIMITED_LOCK_HELD',
          message:
            'Você já tem uma geração ilimitada em andamento. Aguarde ela terminar antes de iniciar outra.',
        },
        HttpStatus.CONFLICT,
      );
    }
    return eligibility;
  }

  /**
   * Registra o uso e enfileira o job na queue ilimitada. **Pré-condição:**
   * o lock já foi adquirido (via `reserveUnlimitedOrThrow`). Em caso de erro
   * aqui, libera o lock pro usuário não ficar preso até o TTL expirar.
   * O worker libera o lock no completed/failed normal.
   */
  private async enqueueUnlimitedJob(
    eligibility: UnlimitedEligibility,
    args: {
      userId: string;
      generationId: string;
      modelVariant: string;
      resolution: Resolution;
      jobName: string;
      jobData: object;
    },
  ): Promise<void> {
    try {
      await this.unlimitedService.recordUsage({
        userId: args.userId,
        generationId: args.generationId,
        modelVariant: args.modelVariant,
        resolution: args.resolution,
      });

      await this.unlimitedQueue.add(args.jobName, args.jobData, {
        priority: eligibility.planContext!.unlimitedPriority,
        delay: eligibility.delayMs,
      });
    } catch (err) {
      await this.unlimitedService
        .releaseLock(args.userId)
        .catch(() => undefined);
      throw err;
    }
  }

  // ─── Image generation (text-to-image / image-to-image) ────

  async generateImage(
    userId: string,
    dto: GenerateImageDto,
  ): Promise<CreateGenerationResponseDto> {
    // dono 19/11 (TKT-291): imagem em 1K vira 2K (o desvio do Unlocked em 1K deformava)
    dto.resolution = liftImageResolution(GenerationType.TEXT_TO_IMAGE, dto.resolution, { model: dto.model, aspectRatio: dto.aspect_ratio });
    // TKT-292: o Seedream da kie não tem 4K; o pedido em 4K é cobrado e gravado como o 2K que sai
    dto.resolution = capSeedreamResolution(dto.resolution, { model: dto.model });
    if (
      dto.model === 'sem-censura' &&
      dto.resolution !== Resolution.RES_2K &&
      dto.resolution !== Resolution.RES_4K
    ) {
      throw new BadRequestException(
        'Este modelo suporta apenas resoluções 2K ou 4K.',
      );
    }



    if (dto.model === 'sem-censura') {
      await this.modelsService.assertActiveBySlug(dto.model, AiModelType.IMAGE);
    }

    if (dto.model === 'gpt-image-2') {
      if (dto.aspect_ratio === '1:1' && dto.resolution === Resolution.RES_4K) {
        throw new BadRequestException(
          'GPT Image 2 não suporta 4K com proporção 1:1. Use 2K ou outra proporção.',
        );
      }
    }

    // GPT Image 2.5 (Flare): a KIE só restringe 27:16, 16:27, 9:8 e 8:9 a 1K.
    // O DTO ainda não expõe essas proporções, então a checagem é preventiva.
    if (dto.model === 'gpt-image-2-5') {
      const oneKOnly = ['27:16', '16:27', '9:8', '8:9'];
      if (
        dto.aspect_ratio &&
        oneKOnly.includes(dto.aspect_ratio) &&
        dto.resolution !== Resolution.RES_1K
      ) {
        throw new BadRequestException(
          `GPT Image 2.5 só suporta a proporção ${dto.aspect_ratio} em 1K.`,
        );
      }
    }

    if (dto.model === 'deepdeep') {
      assertNotClothedOnly(dto);
      if (!dto.images?.length) {
        // código estável: o site mostra "adicione a foto" em vez do erro genérico (TKT-514)
        throw new BadRequestException({
          code: 'DEEPDEEP_IMAGE_REQUIRED',
          message: 'O modelo Deepdeep requer uma imagem de input.',
        });
      }
      await this.modelsService.assertActiveBySlug(dto.model, AiModelType.IMAGE);
    }

    const type = dto.images?.length
      ? GenerationType.IMAGE_TO_IMAGE
      : GenerationType.TEXT_TO_IMAGE;

    const modelVariant = resolveModelVariant(dto.model, dto.model_variant);
    const isUnlimited = dto.unlimited === true;

    await this.checkConcurrentLimit(userId);

    let eligibility: UnlimitedEligibility | undefined;
    let creditsRequired = 0;
    let isFreeGeneration = false;
    let freeGenType: FreeGenerationType | null = null;
    // 1ª correção grátis do Unlocked: origem da correção quando ela sai de graça
    const freeFixOf = await this.resolveFreeFixOrigin(userId, dto, type, modelVariant);

    if (isUnlimited) {
      eligibility = await this.reserveUnlimitedOrThrow(
        userId,
        modelVariant,
        dto.resolution,
      );
    } else if (!freeFixOf) {
      freeGenType = await this.resolveFreeGenForRequest(
        userId,
        type,
        modelVariant,
        undefined,
        { resolution: dto.resolution },
      );
      isFreeGeneration = freeGenType !== null;
      creditsRequired = isFreeGeneration
        ? 0
        : await this.plansService.calculateGenerationCost(
            type,
            dto.resolution,
            undefined,
            false,
            1,
            modelVariant,
          );
      if (!isFreeGeneration) {
        await this.ensureSufficientBalance(userId, creditsRequired);
      }
    }

    const imageParameters: Record<string, unknown> = {
      mimeType: dto.mime_type,
      ...(isUnlimited ? { unlimited: true } : {}),
      ...(freeFixOf ? { freeFix: true, freeFixOf } : {}),
      ...clothedOnlyParameters(dto),
    };
    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: dto.model,
        resolution: dto.resolution,
        aspectRatio: dto.aspect_ratio,
        hasAudio: false,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope(imageParameters as Prisma.InputJsonObject),
      },
    });

    if (dto.images?.length) {
      const images = dto.images;
      await this.beforeChargeOrRollback(
        generation.id,
        !isUnlimited,
        async () => {
          const uploadedUrls = await Promise.all(
            images.map((img) =>
              this.uploadBase64Image(
                img.base64,
                img.mime_type ?? 'image/png',
                generation.id,
              ),
            ),
          );
          await this.prisma.generationInputImage.createMany({
            data: images.map((img, i) => ({
              generationId: generation.id,
              role: GenerationImageRole.REFERENCE,
              mimeType: img.mime_type ?? 'image/png',
              order: i,
              url: uploadedUrls[i],
            })),
          });
        },
      );
    }

    if (!isUnlimited) {
      if (freeFixOf) {
        creditsRequired = await this.settleFreeFix(
          userId,
          generation.id,
          freeFixOf,
          {
            type,
            resolution: dto.resolution,
            modelVariant,
            parameters: imageParameters,
          },
        );
      } else if (isFreeGeneration && freeGenType) {
        await this.consumeFreeGenerationOrRollback(
          userId,
          generation.id,
          freeGenType,
        );
      } else {
        await this.debitCredits(
          userId,
          creditsRequired,
          generation.id,
          type,
          dto.resolution,
        );
      }
    }

    const jobData: ImageJobData = {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      model: dto.model,
      resolution: dto.resolution,
      aspectRatio: dto.aspect_ratio,
      mimeType: dto.mime_type,
      hasInputImages: !!dto.images?.length,
    };

    if (isUnlimited) {
      await this.enqueueUnlimitedJob(eligibility!, {
        userId,
        generationId: generation.id,
        modelVariant: modelVariant!,
        resolution: dto.resolution,
        jobName: GenerationJobName.IMAGE,
        jobData,
      });
    } else if (this.isSeedream(dto.model)) {
      this.runSeedreamDirectly(jobData);
    } else {
      await this.generationQueue.add(GenerationJobName.IMAGE, jobData);
    }

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Upscale (image-to-image com prompt fixo, resolução fixa 2K) ──

  async generateUpscale(
    userId: string,
    dto: UpscaleImageDto,
  ): Promise<CreateGenerationResponseDto> {
    const UPSCALE_PROMPT = UPSCALE_TOOL_PROMPT;

    return this.generateImageWithFallback(
      userId,
      {
        prompt: UPSCALE_PROMPT,
        model: dto.model,
        resolution: Resolution.RES_2K,
        mime_type: dto.mime_type ?? 'image/png',
        model_variant: dto.model_variant,
        clothed_only: dto.clothed_only,
        images: [
          {
            base64: dto.image,
            mime_type: dto.mime_type ?? 'image/png',
          },
        ],
      } as GenerateImageDto,
      FreeGenerationType.UPSCALE,
    );
  }

  // ─── Image generation with fallback (theaimodelab → nano-banana) ─

  async generateImageWithFallback(
    userId: string,
    dto: GenerateImageDto,
    freeGenerationTypeOverride?: FreeGenerationType,
  ): Promise<CreateGenerationResponseDto> {
    dto.resolution = liftImageResolution(GenerationType.TEXT_TO_IMAGE, dto.resolution, { model: dto.model, aspectRatio: dto.aspect_ratio });
    dto.resolution = capSeedreamResolution(dto.resolution, { model: dto.model });
    if (dto.model === 'deepdeep') {
      assertNotClothedOnly(dto);
      if (!dto.images?.length) {
        // código estável: o site mostra "adicione a foto" em vez do erro genérico (TKT-514)
        throw new BadRequestException({
          code: 'DEEPDEEP_IMAGE_REQUIRED',
          message: 'O modelo Deepdeep requer uma imagem de input.',
        });
      }
      await this.modelsService.assertActiveBySlug(dto.model, AiModelType.IMAGE);
    }

    const type = dto.images?.length
      ? GenerationType.IMAGE_TO_IMAGE
      : GenerationType.TEXT_TO_IMAGE;

    const modelVariant = resolveModelVariant(dto.model, dto.model_variant);
    const isUnlimited = dto.unlimited === true;

    await this.checkConcurrentLimit(userId);

    let eligibility: UnlimitedEligibility | undefined;
    let creditsRequired = 0;
    let isFreeGeneration = false;
    let freeGenType: FreeGenerationType | null = null;
    // 1ª correção grátis do Unlocked: origem da correção quando ela sai de graça
    const freeFixOf = await this.resolveFreeFixOrigin(userId, dto, type, modelVariant);

    if (isUnlimited) {
      eligibility = await this.reserveUnlimitedOrThrow(
        userId,
        modelVariant,
        dto.resolution,
      );
    } else if (!freeFixOf) {
      freeGenType = await this.resolveFreeGenForRequest(
        userId,
        type,
        modelVariant,
        freeGenerationTypeOverride,
        { resolution: dto.resolution },
      );
      isFreeGeneration = freeGenType !== null;
      creditsRequired = isFreeGeneration
        ? 0
        : await this.plansService.calculateGenerationCost(
            type,
            dto.resolution,
            undefined,
            false,
            1,
            modelVariant,
          );
      if (!isFreeGeneration) {
        await this.ensureSufficientBalance(userId, creditsRequired);
      }
    }

    const imageParameters: Record<string, unknown> = {
      mimeType: dto.mime_type,
      provider: 'theaimodelab',
      ...(isUnlimited ? { unlimited: true } : {}),
      ...(freeFixOf ? { freeFix: true, freeFixOf } : {}),
      ...clothedOnlyParameters(dto),
    };
    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: dto.model,
        resolution: dto.resolution,
        aspectRatio: dto.aspect_ratio,
        hasAudio: false,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope(imageParameters as Prisma.InputJsonObject),
      },
    });

    if (dto.images?.length) {
      const images = dto.images;
      await this.beforeChargeOrRollback(
        generation.id,
        !isUnlimited,
        async () => {
          const uploadedUrls = await Promise.all(
            images.map((img) =>
              this.uploadBase64Image(
                img.base64,
                img.mime_type ?? 'image/png',
                generation.id,
              ),
            ),
          );
          await this.prisma.generationInputImage.createMany({
            data: images.map((img, i) => ({
              generationId: generation.id,
              role: GenerationImageRole.REFERENCE,
              mimeType: img.mime_type ?? 'image/png',
              order: i,
              url: uploadedUrls[i],
            })),
          });
        },
      );
    }

    if (!isUnlimited) {
      if (freeFixOf) {
        creditsRequired = await this.settleFreeFix(
          userId,
          generation.id,
          freeFixOf,
          {
            type,
            resolution: dto.resolution,
            modelVariant,
            parameters: imageParameters,
          },
        );
      } else if (isFreeGeneration && freeGenType) {
        await this.consumeFreeGenerationOrRollback(
          userId,
          generation.id,
          freeGenType,
        );
      } else {
        await this.debitCredits(
          userId,
          creditsRequired,
          generation.id,
          type,
          dto.resolution,
        );
      }
    }

    const jobDataFallback: ImageJobData = {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      model: dto.model,
      resolution: dto.resolution,
      aspectRatio: dto.aspect_ratio,
      mimeType: dto.mime_type,
      hasInputImages: !!dto.images?.length,
    };

    if (isUnlimited) {
      await this.enqueueUnlimitedJob(eligibility!, {
        userId,
        generationId: generation.id,
        modelVariant: modelVariant!,
        resolution: dto.resolution,
        jobName: GenerationJobName.IMAGE_WITH_FALLBACK,
        jobData: jobDataFallback,
      });
    } else if (this.isSeedream(dto.model)) {
      this.runSeedreamDirectly(jobDataFallback);
    } else {
      await this.generationQueue.add(
        GenerationJobName.IMAGE_WITH_FALLBACK,
        jobDataFallback,
      );
    }

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Image generation via Nano Banana 2 (kie-api) ────────

  async generateImageNanoBanana(
    userId: string,
    dto: GenerateImageNanoBananaDto,
  ): Promise<CreateGenerationResponseDto> {
    dto.resolution = liftImageResolution(GenerationType.TEXT_TO_IMAGE, dto.resolution);
    const type = dto.images?.length
      ? GenerationType.IMAGE_TO_IMAGE
      : GenerationType.TEXT_TO_IMAGE;

    const modelVariant =
      resolveModelVariant(dto.model ?? 'nano-banana-2', dto.model_variant);
    const isUnlimited = dto.unlimited === true;

    await this.checkConcurrentLimit(userId);

    let eligibility: UnlimitedEligibility | undefined;
    let creditsRequired = 0;
    let isFreeGeneration = false;
    let freeGenType: FreeGenerationType | null = null;

    if (isUnlimited) {
      eligibility = await this.reserveUnlimitedOrThrow(
        userId,
        modelVariant,
        dto.resolution,
      );
    } else {
      freeGenType = await this.resolveFreeGenForRequest(
        userId,
        type,
        modelVariant,
        undefined,
        { resolution: dto.resolution },
      );
      isFreeGeneration = freeGenType !== null;
      creditsRequired = isFreeGeneration
        ? 0
        : await this.plansService.calculateGenerationCost(
            type,
            dto.resolution,
            undefined,
            false,
            1,
            modelVariant,
          );
      if (!isFreeGeneration) {
        await this.ensureSufficientBalance(userId, creditsRequired);
      }
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: dto.model ?? 'nano-banana-2',
        resolution: dto.resolution,
        aspectRatio: dto.aspect_ratio,
        hasAudio: false,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({
          output_format: dto.output_format,
          google_search: dto.google_search,
          ...(isUnlimited ? { unlimited: true } : {}),
          ...clothedOnlyParameters(dto),
        }),
      },
    });

    let imageUrls: string[] | undefined;
    if (dto.images?.length) {
      const images = dto.images;
      imageUrls = await this.beforeChargeOrRollback(
        generation.id,
        !isUnlimited,
        async () => {
          const uploadedUrls = await Promise.all(
            images.map((img) =>
              this.uploadBase64Image(
                img.base64,
                img.mime_type ?? 'image/png',
                generation.id,
              ),
            ),
          );
          await this.prisma.generationInputImage.createMany({
            data: images.map((img, i) => ({
              generationId: generation.id,
              role: GenerationImageRole.REFERENCE,
              mimeType: img.mime_type ?? 'image/png',
              order: i,
              url: uploadedUrls[i],
            })),
          });
          return uploadedUrls;
        },
      );
    }

    if (!isUnlimited) {
      if (isFreeGeneration && freeGenType) {
        await this.consumeFreeGenerationOrRollback(
          userId,
          generation.id,
          freeGenType,
        );
      } else {
        await this.debitCredits(
          userId,
          creditsRequired,
          generation.id,
          type,
          dto.resolution,
        );
      }
    }

    const jobData: ImageNanoBananaJobData = {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      model: dto.model ?? 'nano-banana-2',
      resolution: dto.resolution,
      aspectRatio: dto.aspect_ratio,
      outputFormat: dto.output_format,
      googleSearch: dto.google_search,
      imageUrls,
    };

    if (isUnlimited) {
      await this.enqueueUnlimitedJob(eligibility!, {
        userId,
        generationId: generation.id,
        modelVariant: modelVariant!,
        resolution: dto.resolution,
        jobName: GenerationJobName.IMAGE_NANO_BANANA,
        jobData,
      });
    } else {
      await this.generationQueue.add(
        GenerationJobName.IMAGE_NANO_BANANA,
        jobData,
      );
    }

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Text to Video ────────────────────────────────────────

  async generateTextToVideo(
    userId: string,
    dto: GenerateVideoTextToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.TEXT_TO_VIDEO;
    const hasAudio = dto.generate_audio ?? true;

    const sampleCount = dto.unlimited === true ? 1 : (dto.sample_count ?? 1);

    const modelVariant = resolveModelVariant(dto.model, dto.model_variant);
    const isUnlimited = dto.unlimited === true;

    await this.modelsService.assertActiveBySlug(
      normalizeVideoModelSlug(dto.model),
      AiModelType.VIDEO,
    );

    // The AI Model Lab models: 4K is generated as 1080p internally, but charged at 4K
    const providerResolution = effectiveVideoResolution(
      dto.resolution,
      modelVariant,
    );

    await this.checkConcurrentLimit(userId);

    let eligibility: UnlimitedEligibility | undefined;
    let creditsRequired = 0;
    let isFreeGeneration = false;

    if (isUnlimited) {
      eligibility = await this.reserveUnlimitedOrThrow(
        userId,
        modelVariant,
        dto.resolution,
      );
    } else {
      const veoAccess = await this.checkVeoAccess(userId, modelVariant, 'theaimodelab', { resolution: dto.resolution, durationSeconds: dto.duration_seconds, sampleCount });
      isFreeGeneration = veoAccess === 'free_generation';
      creditsRequired = isFreeGeneration
        ? 0
        : await this.plansService.calculateGenerationCost(
            type,
            dto.resolution,
            dto.duration_seconds,
            hasAudio,
            sampleCount,
            modelVariant,
          );
      if (!isFreeGeneration) {
        await this.ensureSufficientBalance(userId, creditsRequired);
      }
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        negativePrompt: dto.negative_prompt,
        modelUsed: dto.model,
        resolution: dto.resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio,
        aspectRatio: dto.aspect_ratio,
        quantity: sampleCount,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        ...withVosScopeData(isUnlimited ? { parameters: { unlimited: true } } : {}),
      },
    });

    if (!isUnlimited) {
      if (isFreeGeneration) {
        await this.consumeFreeGenerationOrRollback(
          userId,
          generation.id,
          resolveFreeGenerationType(type, modelVariant)!,
        );
      } else {
        await this.debitCredits(
          userId,
          creditsRequired,
          generation.id,
          type,
          dto.resolution,
        );
      }
    }

    const jobData: TextToVideoJobData = {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      model: dto.model,
      resolution: providerResolution, // The AI Model Lab 4K → 1080p for actual generation
      durationSeconds: dto.duration_seconds,
      aspectRatio: dto.aspect_ratio,
      generateAudio: hasAudio,
      sampleCount,
      negativePrompt: dto.negative_prompt,
    };

    if (isUnlimited) {
      await this.enqueueUnlimitedJob(eligibility!, {
        userId,
        generationId: generation.id,
        modelVariant: modelVariant!,
        resolution: dto.resolution,
        jobName: GenerationJobName.TEXT_TO_VIDEO,
        jobData,
      });
    } else {
      await this.generationQueue.add(GenerationJobName.TEXT_TO_VIDEO, jobData);
    }

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Image to Video ───────────────────────────────────────

  async generateImageToVideo(
    userId: string,
    dto: GenerateVideoImageToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_VIDEO;
    const model = dto.model ?? 'veo-3.1-generate-001';
    const hasAudio = dto.generate_audio ?? true;

    const sampleCount = dto.unlimited === true ? 1 : (dto.sample_count ?? 1);

    const modelVariant = resolveModelVariant(model, dto.model_variant);
    const isUnlimited = dto.unlimited === true;

    await this.modelsService.assertActiveBySlug(
      normalizeVideoModelSlug(model),
      AiModelType.VIDEO,
    );

    // The AI Model Lab models: 4K is generated as 1080p internally, but charged at 4K
    const providerResolution = effectiveVideoResolution(
      dto.resolution,
      modelVariant,
    );

    await this.checkConcurrentLimit(userId);

    let eligibility: UnlimitedEligibility | undefined;
    let creditsRequired = 0;
    let isFreeGeneration = false;

    if (isUnlimited) {
      eligibility = await this.reserveUnlimitedOrThrow(
        userId,
        modelVariant,
        dto.resolution,
      );
    } else {
      const veoAccess = await this.checkVeoAccess(userId, modelVariant, 'theaimodelab', { resolution: dto.resolution, durationSeconds: dto.duration_seconds, sampleCount });
      isFreeGeneration = veoAccess === 'free_generation';
      creditsRequired = isFreeGeneration
        ? 0
        : await this.plansService.calculateGenerationCost(
            type,
            dto.resolution,
            dto.duration_seconds,
            hasAudio,
            sampleCount,
            modelVariant,
          );
      if (!isFreeGeneration) {
        await this.ensureSufficientBalance(userId, creditsRequired);
      }
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        negativePrompt: dto.negative_prompt,
        modelUsed: model,
        resolution: dto.resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio,
        aspectRatio: dto.aspect_ratio,
        quantity: sampleCount,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        ...withVosScopeData(isUnlimited ? { parameters: { unlimited: true } } : {}),
      },
    });

    const firstFrameUrl = await this.uploadBase64Image(
      dto.first_frame,
      dto.first_frame_mime_type ?? 'image/jpeg',
      generation.id,
    );
    const inputImageData: Array<{
      generationId: string;
      role: GenerationImageRole;
      mimeType: string;
      order: number;
      url: string;
    }> = [
      {
        generationId: generation.id,
        role: GenerationImageRole.FIRST_FRAME,
        mimeType: dto.first_frame_mime_type ?? 'image/jpeg',
        order: 0,
        url: firstFrameUrl,
      },
    ];
    if (dto.last_frame) {
      const lastFrameUrl = await this.uploadBase64Image(
        dto.last_frame,
        dto.last_frame_mime_type ?? 'image/jpeg',
        generation.id,
      );
      inputImageData.push({
        generationId: generation.id,
        role: GenerationImageRole.LAST_FRAME,
        mimeType: dto.last_frame_mime_type ?? 'image/jpeg',
        order: 1,
        url: lastFrameUrl,
      });
    }
    await this.prisma.generationInputImage.createMany({ data: inputImageData });

    if (!isUnlimited) {
      if (isFreeGeneration) {
        await this.consumeFreeGenerationOrRollback(
          userId,
          generation.id,
          resolveFreeGenerationType(type, modelVariant)!,
        );
      } else {
        await this.debitCredits(
          userId,
          creditsRequired,
          generation.id,
          type,
          dto.resolution,
        );
      }
    }

    const jobData: ImageToVideoJobData = {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      model: dto.model ?? model,
      resolution: providerResolution, // The AI Model Lab 4K → 1080p for actual generation
      durationSeconds: dto.duration_seconds,
      aspectRatio: dto.aspect_ratio,
      generateAudio: hasAudio,
      sampleCount,
      negativePrompt: dto.negative_prompt,
      resolvedModel: model,
    };

    if (isUnlimited) {
      await this.enqueueUnlimitedJob(eligibility!, {
        userId,
        generationId: generation.id,
        modelVariant: modelVariant!,
        resolution: dto.resolution,
        jobName: GenerationJobName.IMAGE_TO_VIDEO,
        jobData,
      });
    } else {
      await this.generationQueue.add(GenerationJobName.IMAGE_TO_VIDEO, jobData);
    }

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Video with References ────────────────────────────────

  async generateVideoWithReferences(
    userId: string,
    dto: GenerateVideoWithReferencesDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.REFERENCE_VIDEO;
    const model = dto.model ?? 'veo-3.1-generate-001';
    const hasAudio = dto.generate_audio ?? true;

    const sampleCount = dto.unlimited === true ? 1 : (dto.sample_count ?? 1);

    const modelVariant = resolveModelVariant(model, dto.model_variant);
    const isUnlimited = dto.unlimited === true;

    await this.modelsService.assertActiveBySlug(
      normalizeVideoModelSlug(model),
      AiModelType.VIDEO,
    );

    // The AI Model Lab models: 4K is generated as 1080p internally, but charged at 4K
    const providerResolution = effectiveVideoResolution(
      dto.resolution,
      modelVariant,
    );

    await this.checkConcurrentLimit(userId);

    let eligibility: UnlimitedEligibility | undefined;
    let creditsRequired = 0;
    let isFreeGeneration = false;

    if (isUnlimited) {
      eligibility = await this.reserveUnlimitedOrThrow(
        userId,
        modelVariant,
        dto.resolution,
      );
    } else {
      const veoAccess = await this.checkVeoAccess(userId, modelVariant, 'theaimodelab', { resolution: dto.resolution, durationSeconds: dto.duration_seconds, sampleCount });
      isFreeGeneration = veoAccess === 'free_generation';
      creditsRequired = isFreeGeneration
        ? 0
        : await this.plansService.calculateGenerationCost(
            type,
            dto.resolution,
            dto.duration_seconds,
            hasAudio,
            sampleCount,
            modelVariant,
          );
      if (!isFreeGeneration) {
        await this.ensureSufficientBalance(userId, creditsRequired);
      }
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        negativePrompt: dto.negative_prompt,
        modelUsed: model,
        resolution: dto.resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio,
        aspectRatio: dto.aspect_ratio,
        quantity: sampleCount,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        ...withVosScopeData(isUnlimited ? { parameters: { unlimited: true } } : {}),
      },
    });

    if (dto.reference_images?.length) {
      const uploadedUrls = await Promise.all(
        dto.reference_images.map((ref) =>
          this.uploadBase64Image(
            ref.base64,
            ref.mime_type ?? 'image/jpeg',
            generation.id,
          ),
        ),
      );
      await this.prisma.generationInputImage.createMany({
        data: dto.reference_images.map((ref, i) => ({
          generationId: generation.id,
          role: GenerationImageRole.REFERENCE,
          mimeType: ref.mime_type ?? 'image/jpeg',
          order: i,
          referenceType: ref.reference_type,
          url: uploadedUrls[i],
        })),
      });
    }

    if (!isUnlimited) {
      if (isFreeGeneration) {
        await this.consumeFreeGenerationOrRollback(
          userId,
          generation.id,
          resolveFreeGenerationType(type, modelVariant)!,
        );
      } else {
        await this.debitCredits(
          userId,
          creditsRequired,
          generation.id,
          type,
          dto.resolution,
        );
      }
    }

    const jobData: ReferenceVideoJobData = {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      model: dto.model ?? model,
      resolution: providerResolution, // The AI Model Lab 4K → 1080p for actual generation
      durationSeconds: dto.duration_seconds,
      aspectRatio: dto.aspect_ratio,
      generateAudio: hasAudio,
      sampleCount,
      negativePrompt: dto.negative_prompt,
      resolvedModel: model,
    };

    if (isUnlimited) {
      await this.enqueueUnlimitedJob(eligibility!, {
        userId,
        generationId: generation.id,
        modelVariant: modelVariant!,
        resolution: dto.resolution,
        jobName: GenerationJobName.REFERENCE_VIDEO,
        jobData,
      });
    } else {
      await this.generationQueue.add(
        GenerationJobName.REFERENCE_VIDEO,
        jobData,
      );
    }

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Motion Control (Kling 2.6) ───────────────────────────

  async generateMotionControl(
    userId: string,
    dto: GenerateMotionControlDto,
  ): Promise<CreateGenerationResponseDto> {
    // motor (Kling ou Wan 2.2 Animate), resolução e texto: combinação errada é recusada antes de cobrar
    const request = resolveMotionControlRequest(dto);
    const wan = isWanEngine(request.engine);
    const wan3 = isWan3Engine(request.engine);
    const headSwap = isHeadSwapEngine(request.engine);

    // Feature gate — admin can disable motion control via /admin/modelos (cada Wan e o head-swap têm interruptor próprio).
    await this.modelsService.assertActiveBySlug(
      wan3 ? WAN3_REFERENCE_SLUG : headSwap ? HEAD_SWAP_SLUG : wan ? WAN_ANIMATE_SLUG : 'motion-control',
      AiModelType.VIDEO,
    );

    const type = GenerationType.MOTION_CONTROL;
    const resolution = request.resolution;
    const dbResolution = request.dbResolution;

    // Kling Motion Control só aceita vídeo de 3 a 30s (senão o createTask
    // devolve 422). Curto demais: recusa antes de cobrar. Longo: corta em 30s
    // e cobra só o que vai pro provedor.
    const videoMime = dto.video_mime_type ?? 'video/mp4';
    const videoExt =
      videoMime === 'video/quicktime'
        ? 'mov'
        : videoMime === 'video/x-matroska'
          ? 'mkv'
          : 'mp4';
    let videoBuffer: Buffer = Buffer.from(dto.video, 'base64');
    const declaredDurationSeconds = getVideoDurationSeconds(videoBuffer);
    if (declaredDurationSeconds < MOTION_CONTROL_MIN_SECONDS) {
      throw new BadRequestException(
        `O vídeo precisa ter pelo menos ${MOTION_CONTROL_MIN_SECONDS} segundos.`,
      );
    }
    // Wan 3.0: a referência vai cortada em 15 s (a kie cobra os segundos reais da referência e limita referência +
    // saída a 30 s; o preço em créditos já contava só 15). Sem o corte, um vídeo de 30 s custava mais do que cobrava.
    // Head-swap: 15 s cabem na espera pelo provedor (a cabeça leva ~1 min por segundo de vídeo em 720p)
    const maxInputSeconds = wan3
      ? WAN3_REFERENCE_MAX_INPUT_SECONDS
      : headSwap
        ? HEAD_SWAP_MAX_INPUT_SECONDS
        : MOTION_CONTROL_MAX_SECONDS;
    // o arquivo que segue para o provedor tem os mesmos segundos que entram no preço
    const billedVideo = await prepareBilledVideo(videoBuffer, videoExt, maxInputSeconds);
    if (!billedVideo) {
      throw new BadRequestException('Não consegui ler esse vídeo. Exporte de novo em MP4 e tente outra vez.');
    }
    videoBuffer = billedVideo.buffer;
    const durationSeconds = billedVideo.seconds;

    // Voz da modelo (só Wan 3.0): lida e convertida ANTES de criar a geração, para o arquivo ruim voltar 400 sem cobrança
    let voiceSample: { wav: Buffer; seconds: number } | null = null;
    // voz salva da conta (a voz da Minha modelo): vale só sem um áudio novo no mesmo pedido
    const savedVoiceId = wan3 && !dto.reference_audio && dto.voice_profile_id ? dto.voice_profile_id : null;
    let savedVoiceProfileId: string | null = null;
    if (wan3 && (dto.reference_audio || savedVoiceId)) {
      // a voz só vai à kie: sem a kie ligada ou com arquivo grande demais para ela, a voz sumiria depois de cobrar
      const imageBytesEstimate = Math.floor((dto.image.length * 3) / 4);
      if (!wan3ReferenceOnKie(process.env.WAN3_REFERENCE_PROVIDER) || !fitsWan3ReferenceKie(videoBuffer.length, imageBytesEstimate)) {
        throw new BadRequestException('A voz da modelo não está disponível para este vídeo agora. Tire a voz para gerar.');
      }
      let rawVoice: Buffer;
      if (savedVoiceId) {
        let saved: { id: string; buffer: Buffer } | null;
        try {
          saved = await this.voicesService.loadSampleForUse(userId, savedVoiceId);
        } catch (savedError) {
          this.logger.warn(`[MOTION_CONTROL] voz salva ${savedVoiceId} ilegível: ${(savedError as Error).message}`);
          throw new BadRequestException('Não consegui abrir a voz salva agora. Tente de novo ou suba o áudio da voz.');
        }
        if (!saved) {
          throw new BadRequestException('A voz salva não foi encontrada. Escolha outra ou suba o áudio da voz.');
        }
        savedVoiceProfileId = saved.id;
        rawVoice = saved.buffer;
      } else {
        rawVoice = Buffer.from(dto.reference_audio!, 'base64');
      }
      if (!rawVoice.length || rawVoice.length > WAN3_VOICE_MAX_UPLOAD_BYTES) {
        throw new BadRequestException('O áudio da voz precisa ter até 10 MB.');
      }
      try {
        voiceSample = await normalizeVoiceSample(rawVoice, WAN3_VOICE_MAX_SECONDS);
      } catch (voiceError) {
        this.logger.warn(`[MOTION_CONTROL] voz não lida: ${(voiceError as Error).message}`);
        throw new BadRequestException('Não consegui ler o áudio da voz. Envie MP3, WAV ou M4A.');
      }
      if (voiceSample.seconds < WAN3_VOICE_MIN_SECONDS) {
        throw new BadRequestException('O áudio da voz precisa ter pelo menos 1 segundo de fala.');
      }
    }

    // os Wan e o head-swap são pagos sempre (variante própria); o Kling segue com a grátis do Motion Control
    const modelVariant = wan3
      ? WAN3_REFERENCE_MODEL_VARIANT
      : headSwap
        ? HEAD_SWAP_MODEL_VARIANT
        : wan
          ? WAN_ANIMATE_MODEL_VARIANT
          : null;
    const freeGenType = await this.resolveFreeGenForRequest(
      userId,
      type,
      modelVariant,
      undefined,
      { resolution: dbResolution, durationSeconds },
    );
    const isFreeGeneration = freeGenType !== null;

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          dbResolution,
          durationSeconds,
          false,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);
    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        modelUsed: wan3
          ? WAN3_REFERENCE_MODEL
          : headSwap
            ? HEAD_SWAP_MODEL
            : wan
              ? WAN_ANIMATE_MODEL
              : 'kling-2.6/motion-control',
        resolution: dbResolution,
        durationSeconds,
        // a troca de pessoa e o head-swap mantêm o som do vídeo de referência; o Wan 3.0 gera áudio próprio
        hasAudio: request.mode === 'replace' || wan3 || headSwap,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        ...(savedVoiceProfileId ? { voiceProfileId: savedVoiceProfileId } : {}),
        parameters: withVosScope(
          wan || wan3 || headSwap
            ? {
                resolution,
                engine: request.engine,
                mode: request.mode,
                model_variant: modelVariant,
                ...(request.prompt ? { prompt: request.prompt } : {}),
                ...(voiceSample ? { voice: true, voice_seconds: Math.round(voiceSample.seconds * 10) / 10 } : {}),
                ...(voiceSample && savedVoiceProfileId ? { voice_saved: true } : {}),
                ...(request.speechText ? { speech_text: request.speechText } : {}),
              }
            : { resolution }),
        ...(request.prompt ? { prompt: request.prompt } : {}),
      },
    });

    // Subida dos arquivos ANTES do débito: se falhar, a linha vira FAILED na hora (antes ficava PROCESSING sem
    // cobrança até o cron de travadas, e a tela só via o 500; TKT-244, 10/11/2026). Nada a estornar aqui.
    let videoPublicUrl: string;
    let imagePublicUrl: string;
    let imageByteLength: number;
    let extraImages: Array<{ mime: string; publicUrl: string; signedUrl: string }> = [];
    let voicePublicUrl: string | undefined;
    try {
      // Upload video to S3 — public URL for Wan API, signed URL for internal display
      const uploadedVideo =
        await this.uploadsService.uploadBufferPublic(
          videoBuffer,
          `inputs/${generation.id}`,
          `input_video.${videoExt}`,
          videoMime,
        );

      // Upload image to S3 — public URL for Wan API, signed URL for internal display
      const imageMime = dto.image_mime_type ?? 'image/jpeg';
      const imageExt =
        imageMime === 'image/png'
          ? 'png'
          : imageMime === 'image/webp'
            ? 'webp'
            : 'jpg';
      const imageBuffer = Buffer.from(dto.image, 'base64');
      const uploadedImage =
        await this.uploadsService.uploadBufferPublic(
          imageBuffer,
          `inputs/${generation.id}`,
          `input_image.${imageExt}`,
          imageMime,
        );

      // Wan 3.0 com casal ou trio: as outras pessoas da cena ("Image 2", "Image 3"), na ordem em que vieram
      extraImages = await Promise.all(
        (wan3 ? (dto.extra_images ?? []) : []).map(async (base64, index) => {
          const mime = dto.extra_image_mime_types?.[index] ?? 'image/jpeg';
          const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg';
          const uploaded = await this.uploadsService.uploadBufferPublic(
            Buffer.from(base64, 'base64'),
            `inputs/${generation.id}`,
            `input_image_${index + 2}.${ext}`,
            mime,
          );
          return { mime, ...uploaded };
        }),
      );

      if (voiceSample) {
        voicePublicUrl = (
          await this.uploadsService.uploadBufferPublic(voiceSample.wav, `inputs/${generation.id}`, 'input_voice.wav', 'audio/wav')
        ).publicUrl;
      }

      // Save input images for reference (signed URLs for internal display)
      await this.prisma.generationInputImage.createMany({
        data: [
          {
            generationId: generation.id,
            role: GenerationImageRole.REFERENCE,
            mimeType: videoMime,
            order: 0,
            url: uploadedVideo.signedUrl,
          },
          {
            generationId: generation.id,
            role: GenerationImageRole.REFERENCE,
            mimeType: imageMime,
            order: 1,
            url: uploadedImage.signedUrl,
          },
          ...extraImages.map((extra, index) => ({
            generationId: generation.id,
            role: GenerationImageRole.REFERENCE,
            mimeType: extra.mime,
            order: index + 2,
            url: extra.signedUrl,
          })),
        ],
      });
      videoPublicUrl = uploadedVideo.publicUrl;
      imagePublicUrl = uploadedImage.publicUrl;
      imageByteLength = imageBuffer.length;
    } catch (uploadError) {
      await this.prisma.generation
        .update({
          where: { id: generation.id },
          data: {
            status: GenerationStatus.FAILED,
            errorCode: 'GENERATION_FAILED',
            errorMessage: 'Não foi possível enviar os arquivos. Nada foi cobrado: tente de novo.',
          },
        })
        .catch(() => undefined);
      throw uploadError;
    }

    if (isFreeGeneration && freeGenType) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        freeGenType,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        dbResolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.MOTION_CONTROL, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      videoUrl: videoPublicUrl,
      imageUrl: imagePublicUrl,
      resolution,
      engine: request.engine,
      prompt: request.prompt,
      durationSeconds,
      videoBytes: videoBuffer.length,
      imageBytes: imageByteLength,
      ...(extraImages.length ? { extraImageUrls: extraImages.map((extra) => extra.publicUrl) } : {}),
      ...(voicePublicUrl ? { voiceAudioUrl: voicePublicUrl } : {}),
      ...(request.speechText ? { speechText: request.speechText } : {}),
    } satisfies MotionControlJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Virtual Try-On ──────────────────────────────────────

  async generateVirtualTryOn(
    userId: string,
    dto: GenerateVirtualTryOnDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.VIRTUAL_TRY_ON;
    const model = dto.model ?? 'gemini-3.1-flash-image-preview';
    const resolution = liftImageResolution(type, dto.resolution ?? Resolution.RES_2K);

    const modelVariant = resolveModelVariant(model, dto.model_variant);

    const freeGenType = await this.resolveFreeGenForRequest(
      userId,
      type,
      modelVariant,
      undefined,
      { resolution },
    );
    const isFreeGeneration = freeGenType !== null;

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          resolution,
          undefined,
          false,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);
    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const prompt = this.buildVirtualTryOnPrompt(dto.additional_instructions);

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt,
        modelUsed: model,
        resolution,
        aspectRatio: dto.aspect_ratio ?? '3:4',
        hasAudio: false,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({
          feature: 'virtual_try_on',
          mimeType: dto.output_mime_type ?? 'image/png',
          ...clothedOnlyParameters(dto),
        }),
      },
    });

    // Upload influencer image
    const influencerUrl = await this.uploadBase64Image(
      dto.influencer_image,
      dto.influencer_image_mime_type ?? 'image/png',
      generation.id,
    );

    // Upload clothing image
    const clothingUrl = await this.uploadBase64Image(
      dto.clothing_image,
      dto.clothing_image_mime_type ?? 'image/png',
      generation.id,
    );

    await this.prisma.generationInputImage.createMany({
      data: [
        {
          generationId: generation.id,
          role: GenerationImageRole.REFERENCE,
          mimeType: dto.influencer_image_mime_type ?? 'image/png',
          order: 0,
          url: influencerUrl,
        },
        {
          generationId: generation.id,
          role: GenerationImageRole.REFERENCE,
          mimeType: dto.clothing_image_mime_type ?? 'image/png',
          order: 1,
          url: clothingUrl,
        },
      ],
    });

    if (isFreeGeneration) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        freeGenType,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.VIRTUAL_TRY_ON, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt,
      model,
      resolution,
      aspectRatio: dto.aspect_ratio ?? '3:4',
      mimeType: dto.output_mime_type ?? 'image/png',
    } satisfies VirtualTryOnJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  private buildVirtualTryOnPrompt(additionalInstructions?: string): string {
    let prompt = `Virtual try-on: Using the provided images, dress the person from the first image (the model/influencer) in the exact clothing item shown in the second image.

CRITICAL REQUIREMENTS:
- The person's face, body proportions, skin tone, hair, and overall appearance MUST remain exactly the same — do NOT alter them.
- The clothing from the second image must be placed naturally on the person's body, respecting the body's pose, proportions, and perspective.
- Preserve the exact design, color, pattern, texture, and style of the clothing item. Do not modify, simplify, or reinterpret the garment.
- The clothing must fit naturally on the body — proper draping, folds, and shadows that match the body's pose and lighting.
- Maintain the lighting, shadows, and overall photographic quality of the original person image.
- The result should look like a real, high-quality photograph — not a collage or digital overlay.
- Keep the background and environment from the first image (the person's photo).`;

    if (additionalInstructions) {
      prompt += `\n\nAdditional instructions: ${additionalInstructions}`;
    }

    return prompt;
  }

  // ─── Face Swap ──────────────────────────────────────────

  async generateFaceSwap(
    userId: string,
    dto: GenerateFaceSwapDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.FACE_SWAP;
    // Unlocked (NSFW): roda o face swap pelo modelo sem censura (Seedream).
    const nsfw = dto.model_variant === 'SEM_CENSURA';
    dto.resolution = liftFaceSwapResolution(dto.resolution);
    // TKT-292: a sem censura roda no Seedream (até 2K): o 4K dela é cobrado e gravado como 2K
    dto.resolution = capFaceSwapResolution(dto.resolution, nsfw);
    const resolutionMap: Record<string, Resolution> = {
      '1K': Resolution.RES_1K,
      '2K': Resolution.RES_2K,
      '4K': Resolution.RES_4K,
    };
    const resolution =
      resolutionMap[dto.resolution ?? '2K'] ?? Resolution.RES_2K;

    const modelVariant = getModelVariant('nano-banana-2');

    const freeGenType = await this.resolveFreeGenForRequest(
      userId,
      type,
      modelVariant,
      undefined,
      { resolution },
    );
    const isFreeGeneration = freeGenType !== null;

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          resolution,
          undefined,
          false,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);
    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: 'Face Swap',
        modelUsed: nsfw ? 'sem-censura' : 'nano-banana-2',
        resolution,
        hasAudio: false,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({ feature: 'face_swap', nsfw, ...clothedOnlyParameters(dto) }),
      },
    });

    const { sourceUrl, targetUrl } = await this.beforeChargeOrRollback(
      generation.id,
      true,
      async () => {
        // Upload source image (face)
        const source = await this.uploadBase64Image(
          dto.source_image,
          dto.source_image_mime_type ?? 'image/jpeg',
          generation.id,
        );

        // Upload target image (scene/body)
        const target = await this.uploadBase64Image(
          dto.target_image,
          dto.target_image_mime_type ?? 'image/jpeg',
          generation.id,
        );

        await this.prisma.generationInputImage.createMany({
          data: [
            {
              generationId: generation.id,
              role: GenerationImageRole.REFERENCE,
              mimeType: dto.source_image_mime_type ?? 'image/jpeg',
              order: 0,
              url: source,
            },
            {
              generationId: generation.id,
              role: GenerationImageRole.REFERENCE,
              mimeType: dto.target_image_mime_type ?? 'image/jpeg',
              order: 1,
              url: target,
            },
          ],
        });
        return { sourceUrl: source, targetUrl: target };
      },
    );

    if (isFreeGeneration) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        freeGenType,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.FACE_SWAP, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      sourceImageUrl: sourceUrl,
      targetImageUrl: targetUrl,
      resolution: dto.resolution ?? '2K',
      nsfw,
    } satisfies FaceSwapJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Kie Veo — Text to Video ─────────────────────────────

  async generateTextToVideoKie(
    userId: string,
    dto: GenerateVeoKieTextToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.TEXT_TO_VIDEO;
    const model = dto.model ?? 'veo3_fast';
    const hasAudio = dto.generate_audio ?? true;

    const modelVariant = resolveModelVariant(model, dto.model_variant);

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const veoAccess = await this.checkVeoAccess(userId, modelVariant, 'kie', { resolution: dto.resolution, durationSeconds: VEO_FIXED_SECONDS });
    const isFreeGeneration = veoAccess === 'free_generation';

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          dto.resolution,
          undefined,
          hasAudio,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);

    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution: dto.resolution,
        hasAudio,
        aspectRatio: dto.aspect_ratio,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({ provider: 'kie', seed: dto.seed }),
      },
    });

    if (isFreeGeneration) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        resolveFreeGenerationType(type, modelVariant)!,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        dto.resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.TEXT_TO_VIDEO_KIE, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      model,
      resolution: dto.resolution,
      aspectRatio: dto.aspect_ratio,
      generateAudio: hasAudio,
      seed: dto.seed,
    } satisfies TextToVideoKieJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Kie Veo — Image to Video ──────────────────────────────

  async generateImageToVideoKie(
    userId: string,
    dto: GenerateVeoKieImageToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_VIDEO;
    const model = dto.model ?? 'veo3_fast';
    const hasAudio = dto.generate_audio ?? true;

    const modelVariant = resolveModelVariant(model, dto.model_variant);

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const veoAccess = await this.checkVeoAccess(userId, modelVariant, 'kie', { resolution: dto.resolution, durationSeconds: VEO_FIXED_SECONDS });
    const isFreeGeneration = veoAccess === 'free_generation';

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          dto.resolution,
          undefined,
          hasAudio,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);

    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution: dto.resolution,
        hasAudio,
        aspectRatio: dto.aspect_ratio,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({ provider: 'kie', seed: dto.seed, ...clothedOnlyParameters(dto) }),
      },
    });

    // Upload frames to S3 and get public URLs for Kie API
    const firstFrameUrl = await this.uploadBase64ImagePublic(
      dto.first_frame,
      dto.first_frame_mime_type ?? 'image/jpeg',
      generation.id,
    );

    const inputImageData: Array<{
      generationId: string;
      role: GenerationImageRole;
      mimeType: string;
      order: number;
      url: string;
    }> = [
      {
        generationId: generation.id,
        role: GenerationImageRole.FIRST_FRAME,
        mimeType: dto.first_frame_mime_type ?? 'image/jpeg',
        order: 0,
        url: firstFrameUrl,
      },
    ];

    const imageUrls: string[] = [firstFrameUrl];

    if (dto.last_frame) {
      const lastFrameUrl = await this.uploadBase64ImagePublic(
        dto.last_frame,
        dto.last_frame_mime_type ?? 'image/jpeg',
        generation.id,
      );
      inputImageData.push({
        generationId: generation.id,
        role: GenerationImageRole.LAST_FRAME,
        mimeType: dto.last_frame_mime_type ?? 'image/jpeg',
        order: 1,
        url: lastFrameUrl,
      });
      imageUrls.push(lastFrameUrl);
    }

    await this.prisma.generationInputImage.createMany({ data: inputImageData });

    if (isFreeGeneration) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        resolveFreeGenerationType(type, modelVariant)!,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        dto.resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.IMAGE_TO_VIDEO_KIE, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      model,
      resolution: dto.resolution,
      aspectRatio: dto.aspect_ratio,
      generateAudio: hasAudio,
      seed: dto.seed,
      imageUrls,
    } satisfies ImageToVideoKieJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Kie Veo — Reference to Video ───────────────────────────

  async generateReferenceToVideoKie(
    userId: string,
    dto: GenerateVeoKieReferenceToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_VIDEO;
    const model = 'veo3_fast'; // REFERENCE_2_VIDEO only supports veo3_fast
    const hasAudio = dto.generate_audio ?? true;

    const modelVariant = resolveModelVariant(model, dto.model_variant);

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const veoAccess = await this.checkVeoAccess(userId, modelVariant, 'kie', { resolution: dto.resolution, durationSeconds: VEO_FIXED_SECONDS });
    const isFreeGeneration = veoAccess === 'free_generation';

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          dto.resolution,
          undefined,
          hasAudio,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);

    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution: dto.resolution,
        hasAudio,
        aspectRatio: dto.aspect_ratio,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({
          provider: 'kie',
          seed: dto.seed,
          generationType: 'REFERENCE_2_VIDEO',
        }),
      },
    });

    // Upload reference images to S3 and get public URLs for Kie API
    const mimeTypes = dto.reference_images_mime_types ?? [];
    const imageUrls: string[] = [];

    for (let i = 0; i < dto.reference_images.length; i++) {
      const mime = mimeTypes[i] ?? 'image/jpeg';
      const publicUrl = await this.uploadBase64ImagePublic(
        dto.reference_images[i],
        mime,
        generation.id,
      );
      imageUrls.push(publicUrl);
    }

    await this.prisma.generationInputImage.createMany({
      data: dto.reference_images.map((_, i) => ({
        generationId: generation.id,
        role: GenerationImageRole.REFERENCE,
        mimeType: mimeTypes[i] ?? 'image/jpeg',
        order: i,
        url: imageUrls[i],
      })),
    });

    if (isFreeGeneration) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        resolveFreeGenerationType(type, modelVariant)!,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        dto.resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.REFERENCE_TO_VIDEO_KIE, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      model,
      resolution: dto.resolution,
      aspectRatio: dto.aspect_ratio,
      generateAudio: hasAudio,
      seed: dto.seed,
      imageUrls,
    } satisfies ReferenceToVideoKieJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Grok Imagine — Image to Video ──────────────────────────

  async generateImageToVideoGrokImagine(
    userId: string,
    dto: GenerateGrokImagineImageToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_VIDEO;
    const model = 'grok-imagine';
    const modelVariant = resolveModelVariant(model, dto.model_variant);

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const freeGenType = await this.resolveFreeGenForRequest(
      userId,
      type,
      modelVariant,
      undefined,
      { resolution: dto.resolution, durationSeconds: dto.duration_seconds },
    );
    const isFreeGeneration = freeGenType !== null;

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          dto.resolution,
          dto.duration_seconds,
          false,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);
    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution: dto.resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: false,
        aspectRatio: dto.aspect_ratio,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({ provider: 'kie', mode: 'normal', ...clothedOnlyParameters(dto) }),
      },
    });

    const firstFrameUrl = await this.uploadBase64ImagePublic(
      dto.first_frame,
      dto.first_frame_mime_type ?? 'image/jpeg',
      generation.id,
    );

    const inputImageData: Array<{
      generationId: string;
      role: GenerationImageRole;
      mimeType: string;
      order: number;
      url: string;
    }> = [
      {
        generationId: generation.id,
        role: GenerationImageRole.FIRST_FRAME,
        mimeType: dto.first_frame_mime_type ?? 'image/jpeg',
        order: 0,
        url: firstFrameUrl,
      },
    ];

    const imageUrls: string[] = [firstFrameUrl];

    if (dto.last_frame) {
      const lastFrameUrl = await this.uploadBase64ImagePublic(
        dto.last_frame,
        dto.last_frame_mime_type ?? 'image/jpeg',
        generation.id,
      );
      inputImageData.push({
        generationId: generation.id,
        role: GenerationImageRole.LAST_FRAME,
        mimeType: dto.last_frame_mime_type ?? 'image/jpeg',
        order: 1,
        url: lastFrameUrl,
      });
      imageUrls.push(lastFrameUrl);
    }

    await this.prisma.generationInputImage.createMany({ data: inputImageData });

    if (isFreeGeneration && freeGenType) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        freeGenType,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        dto.resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.IMAGE_TO_VIDEO_GROK, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      resolution: dto.resolution,
      durationSeconds: dto.duration_seconds,
      aspectRatio: dto.aspect_ratio,
      imageUrls,
      mode: 'normal',
    } satisfies ImageToVideoGrokJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Grok Imagine — Text to Video ──────────────────────────

  async generateTextToVideoGrokImagine(
    userId: string,
    dto: GenerateGrokImagineTextToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.TEXT_TO_VIDEO;
    const model = 'grok-imagine';
    const modelVariant = resolveModelVariant(model, dto.model_variant);

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const freeGenType = await this.resolveFreeGenForRequest(
      userId,
      type,
      modelVariant,
      undefined,
      { resolution: dto.resolution, durationSeconds: dto.duration_seconds },
    );
    const isFreeGeneration = freeGenType !== null;

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          dto.resolution,
          dto.duration_seconds,
          false,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);
    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution: dto.resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: false,
        aspectRatio: dto.aspect_ratio,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({ provider: 'kie', mode: 'normal' }),
      },
    });

    if (isFreeGeneration && freeGenType) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        freeGenType,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        dto.resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.TEXT_TO_VIDEO_GROK, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      resolution: dto.resolution,
      durationSeconds: dto.duration_seconds,
      aspectRatio: dto.aspect_ratio,
      mode: 'normal',
    } satisfies TextToVideoGrokJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Gemini Omni Video ─────────────────────────────────────

  async generateGeminiOmniVideo(
    userId: string,
    dto: GenerateGeminiOmniVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const model = 'gemini-omni-video';
    const modelVariant = resolveModelVariant(model, dto.model_variant);

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const hasVideoInput = !!dto.video;
    const hasImageInput = (dto.images?.length ?? 0) > 0;

    // Tipo derivado dos inputs (vídeo > imagem > texto).
    const type: GenerationType = hasVideoInput
      ? GenerationType.REFERENCE_VIDEO
      : hasImageInput
        ? GenerationType.IMAGE_TO_VIDEO
        : GenerationType.TEXT_TO_VIDEO;

    const freeGenType = await this.resolveFreeGenForRequest(
      userId,
      type,
      modelVariant,
      undefined,
      { resolution: dto.resolution, durationSeconds: dto.duration_seconds, hasVideoInput },
    );
    const isFreeGeneration = freeGenType !== null;

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          dto.resolution,
          dto.duration_seconds,
          false,
          1,
          modelVariant,
          hasVideoInput,
        );

    await this.checkConcurrentLimit(userId);
    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution: dto.resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: false,
        aspectRatio: dto.aspect_ratio,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({ provider: 'kie', hasVideoInput }),
      },
    });

    // Upload das imagens (se houver) e do vídeo (se houver) pra S3 público.
    let imageUrls: string[] | undefined;
    if (hasImageInput && dto.images) {
      imageUrls = await Promise.all(
        dto.images.map((img) =>
          this.uploadBase64ImagePublic(
            img.base64,
            img.mime_type ?? 'image/jpeg',
            generation.id,
          ),
        ),
      );
      await this.prisma.generationInputImage.createMany({
        data: dto.images.map((img, i) => ({
          generationId: generation.id,
          role: GenerationImageRole.REFERENCE,
          mimeType: img.mime_type ?? 'image/jpeg',
          order: i,
          url: imageUrls![i],
        })),
      });
    }

    let videoList: OmniVideoClipData[] | undefined;
    if (hasVideoInput && dto.video) {
      const videoUrl = await this.uploadBase64ImagePublic(
        dto.video.base64,
        dto.video.mime_type ?? 'video/mp4',
        generation.id,
      );
      // Range automático: start=0, ends=min(duration, 10). Sem UI de trim no v1.
      const sourceDuration = dto.video.duration_seconds ?? 10;
      const ends = Math.min(Math.max(sourceDuration, 1), 10);
      videoList = [{ url: videoUrl, start: 0, ends }];
    }

    if (isFreeGeneration && freeGenType) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        freeGenType,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        dto.resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.OMNI_VIDEO, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      resolution: dto.resolution,
      durationSeconds: dto.duration_seconds,
      aspectRatio: dto.aspect_ratio,
      imageUrls,
      videoList,
      hasVideoInput,
    } satisfies OmniVideoJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Bytedance Seedance 2.0 / 2.5 ──────────────────────────
  // Mesmo endpoint e mesmo provider; `dto.model` escolhe o modelo KIE.
  // A variante de cobrança é derivada do modelo (SEEDANCE_2 / SEEDANCE_2_5),
  // nunca do `model_variant` do cliente — evita cobrar 2.5 como 2.0.

  async generateSeedanceVideo(
    userId: string,
    dto: GenerateSeedanceVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const dtoModel = dto.model ?? 'seedance-2';
    const isV25 = dtoModel === 'seedance-2-5';
    const model = isV25 ? 'bytedance-seedance-2-5' : 'bytedance-seedance-2';
    const kieModelId = isV25
      ? ('bytedance/seedance-2-5' as const)
      : ('bytedance/seedance-2' as const);
    const modelVariant = getModelVariant(model);

    const maxDuration = SEEDANCE_MAX_DURATION[dtoModel];
    if (dto.duration_seconds > maxDuration) {
      throw new BadRequestException(
        `duration_seconds máximo para ${dtoModel} é ${maxDuration}s.`,
      );
    }
    if (!isV25) {
      if (dto.aspect_ratio === 'adaptive') {
        throw new BadRequestException(
          'aspect_ratio "adaptive" só é aceito no Seedance 2.5 (model: "seedance-2-5").',
        );
      }
      if (dto.first_frame || dto.last_frame || dto.web_search !== undefined) {
        throw new BadRequestException(
          'first_frame, last_frame e web_search só são aceitos no Seedance 2.5 (model: "seedance-2-5").',
        );
      }
    }

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const hasReferenceImages = (dto.reference_images?.length ?? 0) > 0;
    const hasReferenceVideo = !!dto.reference_video;
    const hasReferenceAudio = !!dto.reference_audio;
    const hasFirstFrame = isV25 && !!dto.first_frame;
    const hasLastFrame = isV25 && !!dto.last_frame;
    // Áudio sozinho NÃO ativa pricing "with video" — só o vídeo de referência ativa.
    const hasVideoInput = hasReferenceVideo;

    // Tipo derivado: first/last frame → IMAGE_TO_VIDEO; qualquer ref → REFERENCE_VIDEO;
    // senão TEXT_TO_VIDEO. O custo não depende do tipo (tabela por variante em plans.service).
    const type: GenerationType =
      hasFirstFrame || hasLastFrame
        ? GenerationType.IMAGE_TO_VIDEO
        : hasReferenceImages || hasReferenceVideo || hasReferenceAudio
          ? GenerationType.REFERENCE_VIDEO
          : GenerationType.TEXT_TO_VIDEO;

    const freeGenType = await this.resolveFreeGenForRequest(
      userId,
      type,
      modelVariant,
      undefined,
      { resolution: dto.resolution, durationSeconds: dto.duration_seconds, hasVideoInput },
    );
    const isFreeGeneration = freeGenType !== null;
    const referenceVideo = dto.reference_video
      ? await this.prepareReferenceVideo(dto.reference_video.base64, dto.reference_video.mime_type)
      : null;
    const referenceVideoSeconds = referenceVideo?.seconds ?? 0;

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          dto.resolution,
          dto.duration_seconds,
          false,
          1,
          modelVariant,
          hasVideoInput,
          referenceVideoSeconds,
        );

    await this.checkConcurrentLimit(userId);
    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution: dto.resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: dto.generate_audio ?? false,
        aspectRatio: dto.aspect_ratio,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({
          provider: 'kie',
          model: kieModelId,
          hasVideoInput,
          ...(isV25 && dto.web_search !== undefined && { webSearch: dto.web_search }),
        }),
      },
    });

    let referenceImageUrls: string[] | undefined;
    let referenceVideoUrls: string[] | undefined;
    let referenceAudioUrls: string[] | undefined;
    let firstFrameUrl: string | undefined;
    let lastFrameUrl: string | undefined;

    if (hasReferenceImages && dto.reference_images) {
      referenceImageUrls = await Promise.all(
        dto.reference_images.map((img) =>
          this.uploadBase64ImagePublic(
            img.base64,
            img.mime_type ?? 'image/jpeg',
            generation.id,
          ),
        ),
      );
      await this.prisma.generationInputImage.createMany({
        data: dto.reference_images.map((img, i) => ({
          generationId: generation.id,
          role: GenerationImageRole.REFERENCE,
          mimeType: img.mime_type ?? 'image/jpeg',
          order: i,
          url: referenceImageUrls![i],
        })),
      });
    }

    if (hasReferenceVideo && dto.reference_video && referenceVideo) {
      const videoUrl = await this.uploadBase64ImagePublic(
        referenceVideo.base64,
        dto.reference_video.mime_type ?? 'video/mp4',
        generation.id,
      );
      referenceVideoUrls = [videoUrl];
    }

    if (hasReferenceAudio && dto.reference_audio) {
      const audioUrl = await this.uploadBase64ImagePublic(
        dto.reference_audio.base64,
        dto.reference_audio.mime_type ?? 'audio/mpeg',
        generation.id,
      );
      referenceAudioUrls = [audioUrl];
    }

    // Seedance 2.5: keyframes (first/last frame).
    if (hasFirstFrame && dto.first_frame) {
      firstFrameUrl = await this.uploadBase64ImagePublic(
        dto.first_frame.base64,
        dto.first_frame.mime_type ?? 'image/jpeg',
        generation.id,
      );
      await this.prisma.generationInputImage.create({
        data: {
          generationId: generation.id,
          role: GenerationImageRole.FIRST_FRAME,
          mimeType: dto.first_frame.mime_type ?? 'image/jpeg',
          order: 0,
          url: firstFrameUrl,
        },
      });
    }
    if (hasLastFrame && dto.last_frame) {
      lastFrameUrl = await this.uploadBase64ImagePublic(
        dto.last_frame.base64,
        dto.last_frame.mime_type ?? 'image/jpeg',
        generation.id,
      );
      await this.prisma.generationInputImage.create({
        data: {
          generationId: generation.id,
          role: GenerationImageRole.LAST_FRAME,
          mimeType: dto.last_frame.mime_type ?? 'image/jpeg',
          order: 1,
          url: lastFrameUrl,
        },
      });
    }

    if (isFreeGeneration && freeGenType) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        freeGenType,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        dto.resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.SEEDANCE_VIDEO, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      modelId: kieModelId,
      resolution: dto.resolution,
      durationSeconds: dto.duration_seconds,
      aspectRatio: dto.aspect_ratio,
      referenceImageUrls,
      referenceVideoUrls,
      referenceAudioUrls,
      firstFrameUrl,
      lastFrameUrl,
      webSearch: isV25 ? dto.web_search : undefined,
      generateAudio: dto.generate_audio ?? false,
      hasVideoInput,
    } satisfies SeedanceVideoJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  /**
   * Segundos do vídeo de referência: entram no preço junto com os do vídeo gerado. Arquivo ilegível volta 400 aqui,
   * antes de criar a geração e de cobrar.
   */
  private async prepareReferenceVideo(base64: string, mimeType?: string): Promise<{ base64: string; seconds: number }> {
    const ext = mimeType === 'video/quicktime' ? 'mov' : mimeType === 'video/x-matroska' ? 'mkv' : mimeType === 'video/webm' ? 'webm' : 'mp4';
    const billed = await prepareBilledVideo(Buffer.from(base64, 'base64'), ext);
    if (!billed) {
      throw new BadRequestException('Não consegui ler o vídeo de referência. Envie em MP4 ou MOV.');
    }
    return { base64: billed.rewritten ? billed.buffer.toString('base64') : base64, seconds: billed.seconds };
  }

  // ─── Kling V3 Turbo — Image to Video (KIE) ─────────────────

  async generateImageToVideoKling(
    userId: string,
    dto: GenerateKlingImageToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_VIDEO;
    const model = 'kling-v3-turbo';
    const modelVariant = resolveModelVariant(model, dto.model_variant);

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    // Kling V3 Turbo inclui áudio nativo sem custo extra na kie — o preço em
    // créditos é o mesmo com ou sem som (linhas hasAudio true/false idênticas).
    const generateAudio = dto.generate_audio ?? false;

    const freeGenType = await this.resolveFreeGenForRequest(
      userId,
      type,
      modelVariant,
      undefined,
      { resolution: dto.resolution, durationSeconds: dto.duration_seconds },
    );
    const isFreeGeneration = freeGenType !== null;

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          dto.resolution,
          dto.duration_seconds,
          generateAudio,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);
    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution: dto.resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: generateAudio,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({ provider: 'kie', ...clothedOnlyParameters(dto) }),
      },
    });

    const firstFrameUrl = await this.uploadBase64ImagePublic(
      dto.first_frame,
      dto.first_frame_mime_type ?? 'image/jpeg',
      generation.id,
    );

    await this.prisma.generationInputImage.createMany({
      data: [
        {
          generationId: generation.id,
          role: GenerationImageRole.FIRST_FRAME,
          mimeType: dto.first_frame_mime_type ?? 'image/jpeg',
          order: 0,
          url: firstFrameUrl,
        },
      ],
    });

    if (isFreeGeneration && freeGenType) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        freeGenType,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        dto.resolution,
      );
    }

    // Kling 3.0 exige aspect_ratio ('16:9' | '9:16' | '1:1'). Usa o valor
    // escolhido na UI; se ausente, detecta a partir da imagem de entrada.
    const aspectRatio =
      dto.aspect_ratio ?? (await this.detectKlingAspectRatio(dto.first_frame));

    await this.generationQueue.add(GenerationJobName.KLING_IMAGE_TO_VIDEO, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      resolution: dto.resolution,
      durationSeconds: dto.duration_seconds,
      imageUrls: [firstFrameUrl],
      aspectRatio,
      generateAudio,
    } satisfies KlingImageToVideoJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── ComfyDeploy — WanImageToVideo (NSFW/legacy) ───────────

  async generateImageToVideoComfyDeploy(
    userId: string,
    dto: GenerateComfyDeployImageToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_VIDEO;
    const model = 'comfydeploy-wan';
    const modelVariant = resolveModelVariant(model, dto.model_variant);
    const resolution = dto.resolution ?? Resolution.RES_720P;

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const freeGenType = await this.resolveFreeGenForRequest(
      userId,
      type,
      modelVariant,
      undefined,
      { resolution, durationSeconds: dto.duration_seconds },
    );
    const isFreeGeneration = freeGenType !== null;

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          resolution,
          dto.duration_seconds,
          false,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);
    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: false,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({ provider: 'comfydeploy' }),
      },
    });

    const firstFrameUrl = await this.uploadBase64ImagePublic(
      dto.first_frame,
      dto.first_frame_mime_type ?? 'image/jpeg',
      generation.id,
    );

    await this.prisma.generationInputImage.createMany({
      data: [
        {
          generationId: generation.id,
          role: GenerationImageRole.FIRST_FRAME,
          mimeType: dto.first_frame_mime_type ?? 'image/jpeg',
          order: 0,
          url: firstFrameUrl,
        },
      ],
    });

    if (isFreeGeneration && freeGenType) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        freeGenType,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.COMFYDEPLOY_IMAGE_TO_VIDEO, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      resolution,
      durationSeconds: dto.duration_seconds,
      imageUrl: firstFrameUrl,
    } satisfies ComfyDeployImageToVideoJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── WaveSpeed — LTX 2.3 Spicy (image-to-video, NSFW) ───────

  async generateImageToVideoWavespeed(
    userId: string,
    dto: GenerateWavespeedImageToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_VIDEO;
    const model = 'wavespeed-ltx-spicy';
    const modelVariant = resolveModelVariant(model, dto.model_variant);
    const resolution = dto.resolution ?? Resolution.RES_480P;

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    // TKT-382: o LTX não tem grátis própria; a grátis do Wan (desligado) vale aqui no vídeo curto.
    const wanFreeType = wanFreeOnLtxType(
      modelVariant,
      resolution,
      dto.duration_seconds,
    );
    const freeGenType = wanFreeType
      ? await this.resolveFreeGenForRequest(userId, type, modelVariant, wanFreeType, { resolution, durationSeconds: dto.duration_seconds })
      : null;
    const isFreeGeneration = freeGenType !== null;

    const creditsRequired = isFreeGeneration
      ? 0
      : await this.plansService.calculateGenerationCost(
          type,
          resolution,
          dto.duration_seconds,
          false,
          1,
          modelVariant,
        );

    await this.checkConcurrentLimit(userId);
    if (!isFreeGeneration) {
      await this.ensureSufficientBalance(userId, creditsRequired);
    }

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: false,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: isFreeGeneration,
        parameters: withVosScope({ provider: 'wavespeed', preset: dto.preset ?? 'tuned' }),
      },
    });

    const firstFrameUrl = await this.uploadBase64ImagePublic(
      dto.first_frame,
      dto.first_frame_mime_type ?? 'image/jpeg',
      generation.id,
    );

    await this.prisma.generationInputImage.createMany({
      data: [
        {
          generationId: generation.id,
          role: GenerationImageRole.FIRST_FRAME,
          mimeType: dto.first_frame_mime_type ?? 'image/jpeg',
          order: 0,
          url: firstFrameUrl,
        },
      ],
    });

    if (isFreeGeneration && freeGenType) {
      await this.consumeFreeGenerationOrRollback(
        userId,
        generation.id,
        freeGenType,
      );
    } else {
      await this.debitCredits(
        userId,
        creditsRequired,
        generation.id,
        type,
        resolution,
      );
    }

    await this.generationQueue.add(GenerationJobName.WAVESPEED_IMAGE_TO_VIDEO, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      usedFreeGeneration: isFreeGeneration,
      prompt: dto.prompt,
      resolution,
      durationSeconds: dto.duration_seconds,
      imageUrl: firstFrameUrl,
      preset: dto.preset,
    } satisfies WavespeedImageToVideoJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── WaveSpeed — Seedance 2.0 Fast Spicy (image-to-video, NSFW) ───

  async generateImageToVideoSeedanceWavespeed(
    userId: string,
    dto: GenerateWavespeedSeedanceImageToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_VIDEO;
    const model = 'wavespeed-seedance-spicy';
    const modelVariant = resolveModelVariant(model, dto.model_variant);
    const resolution = dto.resolution ?? Resolution.RES_720P;
    // Prompt é opcional no Seedance (image-to-video guia pela imagem).
    const prompt = dto.prompt ?? '';
    // Áudio nativo do Seedance — default true (igual à API do WaveSpeed).
    const generateAudio = dto.generate_audio ?? true;

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const creditsRequired = await this.plansService.calculateGenerationCost(
      type,
      resolution,
      dto.duration_seconds,
      generateAudio,
      1,
      modelVariant,
    );

    await this.checkConcurrentLimit(userId);
    await this.ensureSufficientBalance(userId, creditsRequired);

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt,
        modelUsed: model,
        resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: generateAudio,
        creditsConsumed: creditsRequired,
        parameters: withVosScope({
          provider: 'wavespeed',
          aspectRatio: dto.aspect_ratio ?? null,
        }),
      },
    });

    const firstFrameUrl = await this.uploadBase64ImagePublic(
      dto.first_frame,
      dto.first_frame_mime_type ?? 'image/jpeg',
      generation.id,
    );

    await this.prisma.generationInputImage.createMany({
      data: [
        {
          generationId: generation.id,
          role: GenerationImageRole.FIRST_FRAME,
          mimeType: dto.first_frame_mime_type ?? 'image/jpeg',
          order: 0,
          url: firstFrameUrl,
        },
      ],
    });

    await this.debitCredits(
      userId,
      creditsRequired,
      generation.id,
      type,
      resolution,
    );

    await this.generationQueue.add(
      GenerationJobName.WAVESPEED_SEEDANCE_IMAGE_TO_VIDEO,
      {
        generationId: generation.id,
        userId,
        creditsConsumed: creditsRequired,
        prompt,
        resolution,
        durationSeconds: dto.duration_seconds,
        imageUrl: firstFrameUrl,
        aspectRatio: dto.aspect_ratio,
        generateAudio,
      } satisfies WavespeedSeedanceImageToVideoJobData,
    );

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── WaveSpeed — MiniMax H3 (text/image/reference to video) ───
  // Áudio nativo sempre incluso (hasAudio: true). 768p mapeia p/ RES_720P.

  async generateMinimaxH3TextToVideo(
    userId: string,
    dto: GenerateMinimaxH3TextToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.TEXT_TO_VIDEO;
    const model = 'wavespeed-minimax-h3';
    const modelVariant = resolveModelVariant(model, dto.model_variant);
    const resolution = dto.resolution ?? Resolution.RES_480P;

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const creditsRequired = await this.plansService.calculateGenerationCost(
      type,
      resolution,
      dto.duration_seconds,
      true,
      1,
      modelVariant,
    );

    await this.checkConcurrentLimit(userId);
    await this.ensureSufficientBalance(userId, creditsRequired);

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: true,
        aspectRatio: dto.aspect_ratio,
        creditsConsumed: creditsRequired,
        parameters: withVosScope({ provider: 'wavespeed', mode: 'text' }),
      },
    });

    await this.debitCredits(userId, creditsRequired, generation.id, type, resolution);

    await this.generationQueue.add(GenerationJobName.MINIMAX_H3_TEXT_TO_VIDEO, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      prompt: dto.prompt,
      resolution,
      durationSeconds: dto.duration_seconds,
      aspectRatio: dto.aspect_ratio,
      generateAudio: true,
    } satisfies MinimaxH3TextToVideoJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  async generateMinimaxH3ImageToVideo(
    userId: string,
    dto: GenerateMinimaxH3ImageToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_VIDEO;
    const model = 'wavespeed-minimax-h3';
    const modelVariant = resolveModelVariant(model, dto.model_variant);
    const resolution = dto.resolution ?? Resolution.RES_480P;

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const creditsRequired = await this.plansService.calculateGenerationCost(
      type,
      resolution,
      dto.duration_seconds,
      true,
      1,
      modelVariant,
    );

    await this.checkConcurrentLimit(userId);
    await this.ensureSufficientBalance(userId, creditsRequired);

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: true,
        creditsConsumed: creditsRequired,
        parameters: withVosScope({ provider: 'wavespeed', mode: 'image' }),
      },
    });

    const firstFrameUrl = await this.uploadBase64ImagePublic(
      dto.first_frame,
      dto.first_frame_mime_type ?? 'image/jpeg',
      generation.id,
    );

    let lastFrameUrl: string | undefined;
    if (dto.last_frame) {
      lastFrameUrl = await this.uploadBase64ImagePublic(
        dto.last_frame,
        dto.last_frame_mime_type ?? 'image/jpeg',
        generation.id,
      );
    }

    await this.prisma.generationInputImage.createMany({
      data: [
        {
          generationId: generation.id,
          role: GenerationImageRole.FIRST_FRAME,
          mimeType: dto.first_frame_mime_type ?? 'image/jpeg',
          order: 0,
          url: firstFrameUrl,
        },
        ...(lastFrameUrl
          ? [
              {
                generationId: generation.id,
                role: GenerationImageRole.LAST_FRAME,
                mimeType: dto.last_frame_mime_type ?? 'image/jpeg',
                order: 1,
                url: lastFrameUrl,
              },
            ]
          : []),
      ],
    });

    await this.debitCredits(userId, creditsRequired, generation.id, type, resolution);

    await this.generationQueue.add(GenerationJobName.MINIMAX_H3_IMAGE_TO_VIDEO, {
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      prompt: dto.prompt,
      resolution,
      durationSeconds: dto.duration_seconds,
      imageUrl: firstFrameUrl,
      lastImageUrl: lastFrameUrl,
      generateAudio: true,
    } satisfies MinimaxH3ImageToVideoJobData);

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  async generateMinimaxH3ReferenceToVideo(
    userId: string,
    dto: GenerateMinimaxH3ReferenceToVideoDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.REFERENCE_VIDEO;
    const model = 'wavespeed-minimax-h3';
    const modelVariant = resolveModelVariant(model, dto.model_variant);
    const resolution = dto.resolution ?? Resolution.RES_480P;

    const hasReferenceImages = (dto.reference_images?.length ?? 0) > 0;
    const hasReferenceVideos = (dto.reference_videos?.length ?? 0) > 0;
    const hasReferenceAudios = (dto.reference_audios?.length ?? 0) > 0;
    if (!hasReferenceImages && !hasReferenceVideos && !hasReferenceAudios) {
      throw new BadRequestException(
        'MiniMax H3 reference-to-video requer ao menos uma referência (imagem, vídeo ou áudio).',
      );
    }

    await this.modelsService.assertActiveBySlug(model, AiModelType.VIDEO);

    const creditsRequired = await this.plansService.calculateGenerationCost(
      type,
      resolution,
      dto.duration_seconds,
      true,
      1,
      modelVariant,
    );

    await this.checkConcurrentLimit(userId);
    await this.ensureSufficientBalance(userId, creditsRequired);

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.prompt,
        modelUsed: model,
        resolution,
        durationSeconds: dto.duration_seconds,
        hasAudio: true,
        aspectRatio: dto.aspect_ratio,
        creditsConsumed: creditsRequired,
        parameters: withVosScope({ provider: 'wavespeed', mode: 'reference' }),
      },
    });

    let referenceImageUrls: string[] | undefined;
    let referenceVideoUrls: string[] | undefined;
    let referenceAudioUrls: string[] | undefined;

    if (hasReferenceImages && dto.reference_images) {
      referenceImageUrls = await Promise.all(
        dto.reference_images.map((img) =>
          this.uploadBase64ImagePublic(
            img.base64,
            img.mime_type ?? 'image/jpeg',
            generation.id,
          ),
        ),
      );
      await this.prisma.generationInputImage.createMany({
        data: dto.reference_images.map((img, i) => ({
          generationId: generation.id,
          role: GenerationImageRole.REFERENCE,
          mimeType: img.mime_type ?? 'image/jpeg',
          order: i,
          url: referenceImageUrls![i],
        })),
      });
    }

    if (hasReferenceVideos && dto.reference_videos) {
      referenceVideoUrls = await Promise.all(
        dto.reference_videos.map((vid) =>
          this.uploadBase64ImagePublic(
            vid.base64,
            vid.mime_type ?? 'video/mp4',
            generation.id,
          ),
        ),
      );
    }

    if (hasReferenceAudios && dto.reference_audios) {
      referenceAudioUrls = await Promise.all(
        dto.reference_audios.map((aud) =>
          this.uploadBase64ImagePublic(
            aud.base64,
            aud.mime_type ?? 'audio/mpeg',
            generation.id,
          ),
        ),
      );
    }

    await this.debitCredits(userId, creditsRequired, generation.id, type, resolution);

    await this.generationQueue.add(
      GenerationJobName.MINIMAX_H3_REFERENCE_TO_VIDEO,
      {
        generationId: generation.id,
        userId,
        creditsConsumed: creditsRequired,
        prompt: dto.prompt,
        resolution,
        durationSeconds: dto.duration_seconds,
        aspectRatio: dto.aspect_ratio,
        referenceImageUrls,
        referenceVideoUrls,
        referenceAudioUrls,
        generateAudio: true,
      } satisfies MinimaxH3ReferenceToVideoJobData,
    );

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  // ─── Audio — WaveSpeed OmniVoice ─────────────────────────

  /**
   * Tabela de créditos para áudio. Threshold de 400 chars define se o texto
   * é "curto" (até 399) ou "longo" (400 a 900, teto do DTO). Voice clone (criar nova ou usar
   * voz salva) sempre usa a tabela CLONE, mais cara que TTS.
   *
   * Preço = custo × 3.333 (regra da casa, 70% no piso de US$ 0,001/cr), como os demais modelos.
   * TTS das vozes prontas roda no Inworld 1.5 Max (US$ 0,07 por 1k caracteres): curto (< 400) custa até
   * US$ 0,028 → 95 cr; longo (até 900) até US$ 0,063 → 210 cr. Clone (OmniVoice, US$ 0,05/1k): 90 / 170 cr.
   * Antes (35/45 e 65/80) o longo saía abaixo do custo no crédito anual (US$ 0,0006/cr): prejuízo zero, dono 20/11/2026.
   */
  private static readonly AUDIO_TIER_THRESHOLD = 400;
  private static readonly TTS_CREDIT_COST_SHORT = 95;
  private static readonly TTS_CREDIT_COST_LONG = 210;
  private static readonly CLONE_CREDIT_COST_SHORT = 90;
  private static readonly CLONE_CREDIT_COST_LONG = 170;

  private ttsCreditCost(textLength: number): number {
    return textLength >= GenerationsService.AUDIO_TIER_THRESHOLD
      ? GenerationsService.TTS_CREDIT_COST_LONG
      : GenerationsService.TTS_CREDIT_COST_SHORT;
  }

  private cloneCreditCost(textLength: number): number {
    return textLength >= GenerationsService.AUDIO_TIER_THRESHOLD
      ? GenerationsService.CLONE_CREDIT_COST_LONG
      : GenerationsService.CLONE_CREDIT_COST_SHORT;
  }

  /**
   * Avatar falante (OmniHuman 2.0): a pessoa da foto diz o texto. Cobrado no envio pela estimativa de duração do
   * texto (talking-avatar.constants.ts); sem geração grátis. O slug `talking-avatar` é o interruptor do admin.
   */
  /**
   * Quem pode usar o avatar falante: o plano ativo da conta contra a lista de planos liberados
   * (`TALKING_AVATAR_PLANS`, padrão Studio e Agency). O site lê isto para mostrar a opção com o aviso de plano.
   */
  async getTalkingAvatarAccess(userId: string): Promise<{ allowed: boolean; planSlug: string | null; plans: string[] }> {
    const plans = talkingAvatarPlansFrom(process.env.TALKING_AVATAR_PLANS);
    const subscription = await this.prisma.subscription.findFirst({
      where: { userId, status: SubscriptionStatus.ACTIVE },
      orderBy: { currentPeriodEnd: 'desc' },
      select: { plan: { select: { slug: true } } },
    });
    const planSlug = subscription?.plan.slug ?? null;
    return { allowed: talkingAvatarPlanAllowed(planSlug, plans), planSlug, plans };
  }

  async generateTalkingAvatar(
    userId: string,
    dto: GenerateTalkingAvatarDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_VIDEO;
    const text = dto.text.trim();
    const creditsRequired = estimateTalkingAvatarCost(text.length);
    const voiceId = talkingAvatarVoiceFor(dto.language, dto.voice_id);

    await this.modelsService.assertActiveBySlug(TALKING_AVATAR_SLUG, AiModelType.VIDEO);
    const access = await this.getTalkingAvatarAccess(userId);
    if (!access.allowed) {
      throw new ForbiddenException({
        code: 'PLAN_UPGRADE_REQUIRED',
        message: `Avatar falante disponível nos planos ${access.plans.join(', ')}. Faça upgrade para usar.`,
        requiredPlans: access.plans,
      });
    }
    await this.checkConcurrentLimit(userId);
    await this.ensureSufficientBalance(userId, creditsRequired);

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: text,
        modelUsed: TALKING_AVATAR_MODEL,
        resolution: Resolution.RES_720P,
        hasAudio: true,
        aspectRatio: dto.aspect_ratio,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: false,
        parameters: withVosScope({
          provider: 'wavespeed',
          mode: 'talking_avatar',
          voiceId,
          language: dto.language,
          speed: dto.speed,
          estimatedSeconds: talkingAvatarSeconds(text.length),
          ...clothedOnlyParameters(dto),
        }),
      },
    });

    const imageMime = dto.image_mime_type ?? 'image/jpeg';
    const imageUrl = await this.uploadBase64ImagePublic(dto.image, imageMime, generation.id);
    await this.prisma.generationInputImage.createMany({
      data: [{ generationId: generation.id, role: GenerationImageRole.FIRST_FRAME, mimeType: imageMime, order: 0, url: imageUrl }],
    });

    await this.debitCredits(userId, creditsRequired, generation.id, type, Resolution.RES_720P);

    this.runTalkingAvatarDirectly({
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      imageUrl,
      text,
      voiceId,
      language: dto.language,
      speed: dto.speed,
    });

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  /**
   * Ângulos (Qwen Multiple Angles na WaveSpeed): uma foto pronta da conta vista de outro ângulo. A foto que vai ao
   * provedor é a NOSSA cópia da geração de origem (nunca bytes do pedido), a origem precisa ter linhagem limpa e o
   * texto guardado dela e de toda a linhagem (ângulos, fotos feitas a partir de foto, até o pedido de texto) passa pela
   * trava de menor antes de qualquer cobrança (multiple-angles.constants.ts). 100 créditos por foto, cobrados no envio;
   * falhou = estorno pelo handleFailure.
   */
  async generateMultipleAngles(
    userId: string,
    dto: GenerateMultipleAnglesDto,
  ): Promise<CreateGenerationResponseDto> {
    const type = GenerationType.IMAGE_TO_IMAGE;
    const resolution = Resolution.RES_1K;
    const creditsRequired = MULTIPLE_ANGLES_CREDITS;
    const outputOrder = dto.source_output ?? 0;
    const horizontal = dto.horizontal_angle;
    const vertical = dto.vertical_angle ?? 0;
    const distance = dto.distance ?? 1;

    await this.modelsService.assertActiveBySlug(MULTIPLE_ANGLES_SLUG, AiModelType.IMAGE);

    const source = await this.prisma.generation.findFirst({
      where: { id: dto.source_generation_id, userId },
      select: {
        status: true,
        type: true,
        isDeleted: true,
        expiresAt: true,
        prompt: true,
        negativePrompt: true,
        parameters: true,
        aspectRatio: true,
        _count: { select: { inputImages: true } },
        outputs: { where: { order: outputOrder }, select: { url: true }, take: 1 },
        mediaFingerprints: { where: { outputOrder }, select: { cleanLineage: true }, take: 1 },
      },
    });
    const problem = multipleAnglesSourceProblem(
      source
        ? {
            status: source.status,
            type: source.type,
            isDeleted: source.isDeleted,
            expiresAt: source.expiresAt,
            prompt: source.prompt,
            parameters: source.parameters,
            inputImageCount: source._count.inputImages,
            outputUrl: source.outputs[0]?.url ?? null,
            cleanLineage: source.mediaFingerprints[0]?.cleanLineage ?? null,
          }
        : null,
    );
    if (!source) throw this.multipleAnglesSourceError('not_found');
    if (problem && problem !== 'not_own') throw this.multipleAnglesSourceError(problem);

    // a trava vem antes da linhagem: origem com texto de menor é recusada (e registrada) como menor, não como "não é sua"
    const lineage = await resolveMultipleAnglesLineage(
      {
        id: dto.source_generation_id,
        type: source.type,
        prompt: source.prompt,
        negativePrompt: source.negativePrompt,
        parameters: source.parameters,
      },
      (generationIds) =>
        this.prisma.generation.findMany({
          where: { id: { in: generationIds }, userId },
          select: { id: true, type: true, prompt: true, negativePrompt: true, parameters: true },
        }),
    );
    await this.assertMultipleAnglesLineageSafe(userId, lineage, problem);

    const imageUrl = source.outputs[0]!.url;
    const rootGenerationId = lineage.chainRootId;

    await this.checkConcurrentLimit(userId);
    await this.ensureSufficientBalance(userId, creditsRequired);

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: multipleAnglesPrompt(horizontal, vertical, distance),
        modelUsed: MULTIPLE_ANGLES_MODEL,
        resolution,
        aspectRatio: source.aspectRatio,
        quantity: 1,
        creditsConsumed: creditsRequired,
        usedFreeGeneration: false,
        parameters: withVosScope({
          provider: 'wavespeed',
          mode: 'multiple_angles',
          sourceGenerationId: dto.source_generation_id,
          rootGenerationId,
          sourceOutput: outputOrder,
          horizontalAngle: horizontal,
          verticalAngle: vertical,
          distance,
        }),
      },
    });

    // a foto de entrada é a saída guardada da geração de origem (fica no lugar dela: nada em inputs/ para apagar)
    await this.prisma.generationInputImage.createMany({
      data: [{ generationId: generation.id, role: GenerationImageRole.REFERENCE, order: 0, url: imageUrl }],
    });

    await this.debitCredits(userId, creditsRequired, generation.id, type, resolution);

    this.runMultipleAnglesDirectly({
      generationId: generation.id,
      userId,
      creditsConsumed: creditsRequired,
      imageUrl,
      horizontalAngle: horizontal,
      verticalAngle: vertical,
      distance,
    });

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: creditsRequired,
    };
  }

  private multipleAnglesSourceError(problem: MultipleAnglesSourceProblem): HttpException {
    if (problem === 'not_found') {
      return new NotFoundException({ code: 'MULTIPLE_ANGLES_SOURCE_NOT_FOUND', message: MULTIPLE_ANGLES_SOURCE_MESSAGE.not_found });
    }
    return new HttpException(
      { code: `MULTIPLE_ANGLES_SOURCE_${problem.toUpperCase()}`, message: MULTIPLE_ANGLES_SOURCE_MESSAGE[problem] },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }

  /**
   * O pedido dos ângulos não tem texto, então o interceptor da trava não vê nada: aqui a origem e toda a linhagem dela
   * passam pela mesma recusa, antes de qualquer cobrança. Ordem:
   *  1. alguma geração da linhagem com bloqueio por menor ainda não liberado (filtro de texto, recusa do provedor ou um
   *     toque anterior aqui) → 422 CONTENT_POLICY_MINOR sem registro novo (o toque repetido não escala a suspensão);
   *  2. texto de alguma geração relida com referência a menor → registro MINOR_BLOCKED ligado àquela geração (no
   *     máximo um por geração, liberado ou não) e 422 CONTENT_POLICY_MINOR;
   *  3. conta na guarda legal por menor (a que a suspensão automática não pega: admin, suspensão desligada, guarda
   *     anterior a ela) → 422 CONTENT_POLICY_MINOR sem registro novo;
   *  4. alfabeto sem lista ou texto grande demais → 422 MULTIPLE_ANGLES_SOURCE_POLICY, sem registro de abuso;
   *  5. foto que não é a modelo da conta (impressão suja) → 422 MULTIPLE_ANGLES_SOURCE_NOT_OWN;
   *  6. linhagem que não dá para reler até o pedido de texto (sem trilha, geração faltando, funda demais) → 422
   *     MULTIPLE_ANGLES_SOURCE_POLICY;
   *  7. juiz de prompt sobre os pedidos da linhagem (alvo sem filtro): menor com confiança alta no modo enforce →
   *     registro (um por foto de origem da cadeia) e 422 CONTENT_POLICY_MINOR; no shadow, só log.
   * O log nunca leva o texto.
   */
  private async assertMultipleAnglesLineageSafe(
    userId: string,
    lineage: MultipleAnglesLineage,
    sourceProblem: MultipleAnglesSourceProblem | null,
  ): Promise<void> {
    const generationIds = lineage.nodes.map((node) => node.id);
    const who = `[SAFETY_GUARD] multiple-angles user=${userId} origem=${generationIds[0]}`;

    const flagged = await this.prisma.contentSafetyEvent.findFirst({
      where: { generationId: { in: generationIds }, kind: ContentSafetyEventKind.MINOR_BLOCKED, releasedAt: null },
      select: { generationId: true },
    });
    if (flagged) {
      this.logger.warn(`${who}: a geração ${flagged.generationId} tem bloqueio por menor`);
      throw new BusinessException('CONTENT_POLICY_MINOR');
    }

    const safety = multipleAnglesSafety(lineage.nodes);
    if (safety.kind === 'minor') {
      await this.recordMultipleAnglesMinor(userId, safety.node.id, safety.match, safety.node.prompt);
      this.logger.warn(`${who}: texto da geração ${safety.node.id} barrado por menor`);
      throw new BusinessException('CONTENT_POLICY_MINOR');
    }

    // a guarda legal da conta não trava toda foto (dono, 23/11): só a linhagem com bloqueio ou texto de menor (acima)
    if (safety.kind === 'unreadable') {
      this.logger.warn(`${who}: texto da linhagem sem conferência`);
      throw this.multipleAnglesSourceError('policy');
    }
    if (sourceProblem) throw this.multipleAnglesSourceError(sourceProblem);
    if (lineage.gap) {
      this.logger.warn(`${who}: linhagem sem releitura completa (${lineage.gap}, ${lineage.nodes.length} geração(ões) relida(s))`);
      throw this.multipleAnglesSourceError('policy');
    }

    await this.judgeMultipleAnglesLineage(userId, lineage, who);
  }

  /** Registro do bloqueio por menor ligado à geração relida, uma vez só por geração (liberado ou não). */
  private async recordMultipleAnglesMinor(
    userId: string,
    generationId: string,
    match: string,
    prompt: string | null,
  ): Promise<void> {
    const alreadyRecorded = await this.prisma.contentSafetyEvent.findFirst({
      where: {
        generationId,
        kind: ContentSafetyEventKind.MINOR_BLOCKED,
        match: { startsWith: MULTIPLE_ANGLES_SOURCE_MATCH_PREFIX },
      },
      select: { id: true },
    });
    if (alreadyRecorded) return;
    await this.contentSafety.record({
      userId,
      kind: ContentSafetyEventKind.MINOR_BLOCKED,
      route: MULTIPLE_ANGLES_ROUTE,
      match,
      excerpt: safetyExcerpt({ prompt }),
      generationId,
    });
  }

  /**
   * O juiz de prompt (PR #16) lê os pedidos da linhagem como leria o pedido original num modelo sem filtro (o Qwen não
   * tem filtro). Desligado, sem chave ou fora do ar: segue. Nunca lança por conta própria.
   */
  private async judgeMultipleAnglesLineage(userId: string, lineage: MultipleAnglesLineage, who: string): Promise<void> {
    if (!this.promptJudge?.enabled()) return;
    const texts = multipleAnglesJudgeTexts(lineage.nodes);
    if (texts.length === 0) return;
    const outcome = await this.promptJudge.review(texts, { uncensored: true });
    const verdict = outcome.verdict;
    if (!verdict || verdict.category !== 'minor' || verdict.confidence !== 'high') return;
    const detail = `${verdict.reason} · ${outcome.model} ${outcome.latencyMs} ms`;
    if (this.promptJudge.mode() !== 'enforce') {
      this.logger.warn(`${who}: [PROMPT_JUDGE] shadow: menor/high na linhagem (${detail})`);
      return;
    }
    // o juiz lê os pedidos juntos: o registro fica na foto que originou a cadeia, com o trecho dos pedidos lidos
    await this.recordMultipleAnglesMinor(userId, lineage.chainRootId, MULTIPLE_ANGLES_JUDGE_MATCH, texts.join(' · '));
    this.logger.warn(`${who}: [PROMPT_JUDGE] bloqueado: menor na linhagem (${detail})`);
    throw new BusinessException('CONTENT_POLICY_MINOR');
  }

  async generateTextToSpeech(
    userId: string,
    dto: GenerateTextToSpeechDto,
  ): Promise<CreateGenerationResponseDto> {
    // voiceId prefixed with `clone:` means the user picked a saved voice
    // profile — we route to voice-clone with the persisted sample instead
    // of a stock TTS voice. Cost is the same as TTS in this case.
    const clonePrefix = 'clone:';
    if (dto.voice_id.startsWith(clonePrefix)) {
      const voiceProfileId = dto.voice_id.slice(clonePrefix.length);
      return this.generateTtsWithSavedVoice(userId, dto, voiceProfileId);
    }

    const ttsCreditCost = this.ttsCreditCost(dto.text.length);
    const type = GenerationType.VOICE_CLONE;

    await this.modelsService.assertActiveBySlug(
      'audio-generation',
      AiModelType.AUDIO,
    );
    await this.checkConcurrentLimit(userId);
    await this.ensureSufficientBalance(userId, ttsCreditCost);

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.text,
        modelUsed: 'wavespeed-ai/omnivoice/text-to-speech',
        resolution: Resolution.RES_1K,
        hasAudio: true,
        creditsConsumed: ttsCreditCost,
        usedFreeGeneration: false,
        parameters: withVosScope({
          mode: 'tts',
          voiceId: dto.voice_id,
          language: dto.language,
          speed: dto.speed,
        }),
      },
    });

    await this.debitCredits(
      userId,
      ttsCreditCost,
      generation.id,
      type,
      Resolution.RES_1K,
    );

    this.runTextToSpeechDirectly({
      generationId: generation.id,
      userId,
      creditsConsumed: ttsCreditCost,
      text: dto.text,
      voiceId: dto.voice_id,
      language: dto.language,
      speed: dto.speed,
    });

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: ttsCreditCost,
    };
  }

  private async generateTtsWithSavedVoice(
    userId: string,
    dto: GenerateTextToSpeechDto,
    voiceProfileId: string,
  ): Promise<CreateGenerationResponseDto> {
    // TTS com voz já salva: cobra a mesma tabela das vozes padrão (TTS).
    // O custo alto (CLONE) é só na hora de criar a voz pela primeira vez.
    const ttsCreditCost = this.ttsCreditCost(dto.text.length);
    const type = GenerationType.VOICE_CLONE;

    await this.modelsService.assertActiveBySlug(
      'audio-generation',
      AiModelType.AUDIO,
    );

    const voice = await this.voicesService.getForUse(userId, voiceProfileId);
    if (!voice) {
      throw new NotFoundException(
        'Voz salva não encontrada ou não está pronta.',
      );
    }

    await this.checkConcurrentLimit(userId);
    await this.ensureSufficientBalance(userId, ttsCreditCost);

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.text,
        modelUsed: 'wavespeed-ai/omnivoice/voice-clone',
        resolution: Resolution.RES_1K,
        hasAudio: true,
        creditsConsumed: ttsCreditCost,
        usedFreeGeneration: false,
        voiceProfileId: voice.id,
        parameters: withVosScope({
          mode: 'tts-cloned',
          voiceProfileId: voice.id,
          language: dto.language ?? voice.language,
        }),
      },
    });

    await this.debitCredits(
      userId,
      ttsCreditCost,
      generation.id,
      type,
      Resolution.RES_1K,
    );

    this.runVoiceCloneDirectly({
      generationId: generation.id,
      userId,
      creditsConsumed: ttsCreditCost,
      text: dto.text,
      audioUrl: voice.sampleUrl,
      language: dto.language ?? voice.language,
    });

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: ttsCreditCost,
    };
  }

  async generateVoiceClone(
    userId: string,
    dto: GenerateVoiceCloneDto,
  ): Promise<CreateGenerationResponseDto> {
    const cloneCreditCost = this.cloneCreditCost(dto.text.length);
    const type = GenerationType.VOICE_CLONE;

    await this.modelsService.assertActiveBySlug(
      'audio-generation',
      AiModelType.AUDIO,
    );
    await this.checkConcurrentLimit(userId);
    await this.ensureSufficientBalance(userId, cloneCreditCost);

    const generation = await this.prisma.generation.create({
      data: {
        userId,
        type,
        status: GenerationStatus.PROCESSING,
        prompt: dto.text,
        modelUsed: 'wavespeed-ai/omnivoice/voice-clone',
        resolution: Resolution.RES_1K,
        hasAudio: true,
        creditsConsumed: cloneCreditCost,
        usedFreeGeneration: false,
        parameters: withVosScope({
          mode: 'clone',
          language: dto.language,
        }),
      },
    });

    const inputMime = dto.audio_mime_type ?? 'audio/mpeg';
    const { url: audioUrl, mimeType: storedMime } =
      await this.uploadBase64Audio(dto.audio, inputMime, generation.id);

    // Persist the sample URL so the user can later promote this clone
    // into a saved VoiceProfile via POST /voices.
    await this.prisma.generation.update({
      where: { id: generation.id },
      data: {
        // R49 · OBS-01: o carimbo da criação fica (withVosScope; sem pedido carimbado, o mesmo objeto de hoje)
        parameters: withVosScope({
          mode: 'clone',
          language: dto.language,
          sampleUrl: audioUrl,
          sampleMime: storedMime,
        }),
      },
    });

    await this.debitCredits(
      userId,
      cloneCreditCost,
      generation.id,
      type,
      Resolution.RES_1K,
    );

    this.runVoiceCloneDirectly({
      generationId: generation.id,
      userId,
      creditsConsumed: cloneCreditCost,
      text: dto.text,
      audioUrl,
      language: dto.language,
    });

    return {
      id: generation.id,
      status: GenerationStatus.PROCESSING,
      creditsConsumed: cloneCreditCost,
    };
  }

  // ─── Shared helpers ───────────────────────────────────────

  private async checkVeoAccess(
    userId: string,
    modelVariant: string | null,
    _provider: 'theaimodelab' | 'kie' = 'theaimodelab',
    request?: FreeGenRequestShape,
  ): Promise<'paid' | 'free_generation'> {
    // Todos os modelos de vídeo podem ter geração grátis (concedida via admin/
    // concessões). Resolve o tipo grátis pelo modelVariant e verifica o saldo.
    const freeType = resolveFreeGenerationType(
      GenerationType.TEXT_TO_VIDEO,
      modelVariant,
    );
    if (!freeType) {
      return 'paid';
    }
    // C4 (29/11): pedido acima do teto da grátis do modelo é cobrado normal (a cota não é consumida)
    if (!freeGenWithinCap(freeType, modelVariant, request)) {
      return 'paid';
    }
    const hasFree = await this.creditsService.hasFreeGeneration(userId, freeType);
    return hasFree ? 'free_generation' : 'paid';
  }

  /**
   * 1ª correção grátis da foto Unlocked (dono 20/11): id da origem quando o pedido é elegível
   * (FreeFixService, a mesma regra do GET /generations/:id/free-fix e da estimativa); null = cobra normal.
   */
  private async resolveFreeFixOrigin(
    userId: string,
    dto: GenerateImageDto,
    type: GenerationType,
    modelVariant: string | null,
  ): Promise<string | null> {
    const originId = dto.fix_of_generation_id;
    if (!originId || dto.unlimited === true) return null;
    const result = await this.freeFix.checkEligibility(userId, originId, {
      type,
      model: dto.model,
      modelVariant,
      resolution: dto.resolution,
    });
    return result.eligible ? originId : null;
  }

  /**
   * Com a geração já gravada como correção grátis, confirma que ela é a primeira (dois pedidos ao mesmo
   * tempo passariam juntos na checagem). Perdeu a vez = vira geração paga normal, com o mesmo débito e o
   * mesmo rollback de sempre. Devolve os créditos cobrados (0 = ficou grátis).
   */
  private async settleFreeFix(
    userId: string,
    generationId: string,
    originId: string,
    charge: {
      type: GenerationType;
      resolution: Resolution;
      modelVariant: string | null;
      parameters: Record<string, unknown>;
    },
  ): Promise<number> {
    let creditsRequired: number;
    try {
      if (await this.freeFix.confirmClaim(userId, generationId, originId)) {
        this.logger.log(`[FREE_FIX] gen=${generationId} correção grátis da origem ${originId}`);
        return 0;
      }
      creditsRequired = await this.plansService.calculateGenerationCost(
        charge.type,
        charge.resolution,
        undefined,
        false,
        1,
        charge.modelVariant,
      );
      const paidParameters = Object.fromEntries(
        Object.entries(charge.parameters).filter(
          ([key]) => key !== 'freeFix' && key !== 'freeFixOf',
        ),
      );
      await this.prisma.generation.update({
        where: { id: generationId },
        data: {
          creditsConsumed: creditsRequired,
          // R49 · OBS-01: o carimbo da criação fica (withVosScope; sem pedido carimbado, o mesmo objeto de hoje)
          parameters: withVosScope(paidParameters) as Prisma.InputJsonObject,
        },
      });
    } catch (error) {
      await this.rollbackUnchargedGeneration(generationId, error);
      throw error;
    }
    await this.debitCredits(
      userId,
      creditsRequired,
      generationId,
      charge.type,
      charge.resolution,
    );
    return creditsRequired;
  }

  /** GET /generations/:id/free-fix: a correção desta foto no Unlocked sai grátis? */
  async getFreeFixEligibility(
    userId: string,
    generationId: string,
  ): Promise<FreeFixEligibility> {
    return this.freeFix.checkEligibility(
      userId,
      generationId,
      FREE_FIX_UNLOCKED_IMAGE_REQUEST,
    );
  }

  /**
   * Resolve se o usuário tem uma free generation elegível pra este request.
   * Retorna o tipo se sim, null se deve cobrar créditos normalmente.
   */
  private async resolveFreeGenForRequest(
    userId: string,
    type: GenerationType,
    modelVariant: string | null,
    override?: FreeGenerationType,
    request?: FreeGenRequestShape,
  ): Promise<FreeGenerationType | null> {
    const freeType = override ?? resolveFreeGenerationType(type, modelVariant);
    if (!freeType) return null;
    // C4 (29/11): pedido acima do teto da grátis do modelo é cobrado normal (a cota não é consumida)
    if (!freeGenWithinCap(freeType, modelVariant, request)) return null;
    const hasFree = await this.creditsService.hasFreeGeneration(
      userId,
      freeType,
    );
    return hasFree ? freeType : null;
  }

  private async checkConcurrentLimit(_userId: string): Promise<void> {
    // Limite de gerações simultâneas desativado: gerações concorrentes são ilimitadas.
    return;
  }

  private async ensureSufficientBalance(
    userId: string,
    creditsRequired: number,
  ): Promise<void> {
    const balance = await this.creditsService.getBalance(userId);
    if (balance.totalCreditsAvailable < creditsRequired) {
      throw new BadRequestException({
        code: 'INSUFFICIENT_CREDITS',
        message: `Créditos insuficientes. Necessário: ${creditsRequired}, disponível: ${balance.totalCreditsAvailable}.`,
        statusCode: 402,
      });
    }
  }

  /**
   * Debita os créditos da geração recém-criada. Se o débito falhar (402 porque o
   * saldo mudou entre a checagem e o `FOR UPDATE`, ou qualquer erro), a linha
   * PROCESSING é apagada: nada fica órfão com `creditsConsumed` gravado e sem
   * GENERATION_DEBIT — era isso que o cron de gerações presas "estornava" em
   * bônus, cunhando crédito do nada (TKT-096).
   */
  private async debitCredits(
    userId: string,
    creditsRequired: number,
    generationId: string,
    type: GenerationType,
    resolution: Resolution,
  ): Promise<void> {
    try {
      await this.creditsService.debit(
        userId,
        creditsRequired,
        CreditTransactionType.GENERATION_DEBIT,
        generationId,
        `Geração ${type} ${resolution}`,
      );
    } catch (error) {
      await this.rollbackUnchargedGeneration(generationId, error);
      throw error;
    }
  }

  /** Mesma regra do débito para a geração grátis: sem cota → a linha some. */
  private async consumeFreeGenerationOrRollback(
    userId: string,
    generationId: string,
    freeGenType: FreeGenerationType,
  ): Promise<void> {
    try {
      await this.creditsService.consumeFreeGeneration(
        userId,
        generationId,
        freeGenType,
      );
    } catch (error) {
      await this.rollbackUnchargedGeneration(generationId, error);
      throw error;
    }
  }

  /**
   * Passo que roda entre criar a linha e cobrar (subir as fotos de entrada). Falhou = a cliente recebe o erro na hora e
   * a linha, sem cobrança, some como no débito que falha. Antes ficava PROCESSING sem início até o cron de presas
   * (60 min): 56 Unlocked em 30 dias, 45 delas no apagão de upload de 01–02/11. O ilimitado não entra (a reserva
   * dele é outra conta). GENERATION_UPLOAD_ROLLBACK=off volta ao comportamento antigo.
   */
  private async beforeChargeOrRollback<T>(
    generationId: string,
    canRollback: boolean,
    step: () => Promise<T>,
  ): Promise<T> {
    try {
      return await step();
    } catch (error) {
      if (canRollback && process.env.GENERATION_UPLOAD_ROLLBACK !== 'off') {
        await this.rollbackUnchargedGeneration(generationId, error);
      }
      throw error;
    }
  }

  private async rollbackUnchargedGeneration(
    generationId: string,
    cause: unknown,
  ): Promise<void> {
    this.logger.warn(
      `Geração ${generationId} apagada: cobrança falhou antes de enfileirar (${(cause as Error)?.message ?? cause})`,
    );
    try {
      // Imagens de input caem em cascata (onDelete: Cascade).
      await this.prisma.generation.delete({ where: { id: generationId } });
    } catch (deleteError) {
      this.logger.error(
        `Não consegui apagar a geração ${generationId} sem cobrança: ${(deleteError as Error).message}`,
      );
    }
  }

  // ─── Read operations ──────────────────────────────────────

  async findById(
    userId: string,
    generationId: string,
  ): Promise<GenerationResponseDto> {
    const generation = await this.prisma.generation.findFirst({
      where: {
        id: generationId,
        userId,
        isDeleted: false,
      },
      include: {
        outputs: { orderBy: { order: 'asc' } },
      },
    });

    if (!generation) {
      throw new NotFoundException('Geração não encontrada');
    }

    const edited = generation.type === GenerationType.IMAGE_TO_IMAGE && generation.status === GenerationStatus.COMPLETED;
    const own = edited && (await new OwnMediaProvenance(this.prisma).ownCreationIds(userId, [generation.id])).has(generation.id);
    return { ...this.toResponseDto(generation), ...(own && { ownCreation: true as const }) };
  }

  async findFolders(userId: string, generationId: string) {
    const generation = await this.prisma.generation.findFirst({
      where: { id: generationId, userId, isDeleted: false },
      select: { id: true },
    });

    if (!generation) {
      throw new NotFoundException('Geração não encontrada');
    }

    const generationFolders = await this.prisma.generationFolder.findMany({
      where: { generationId },
      include: {
        folder: {
          include: { _count: { select: { generationFolders: true } } },
        },
      },
    });

    return generationFolders.map((gf) => ({
      id: gf.folder.id,
      name: gf.folder.name,
      description: gf.folder.description ?? undefined,
      generationCount: gf.folder._count.generationFolders,
      createdAt: gf.folder.createdAt,
      updatedAt: gf.folder.updatedAt,
    }));
  }

  async findAll(
    userId: string,
    filters: GenerationFiltersDto,
  ): Promise<PaginatedResponseDto<GenerationResponseDto>> {
    const where: Record<string, unknown> = {
      userId,
      isDeleted: false,
    };

    if (filters.type) {
      where.type = filters.type;
    }

    if (filters.status) {
      where.status = filters.status;
    }

    if (filters.favorited !== undefined) {
      where.isFavorited = filters.favorited;
    }

    let orderBy: Record<string, string> = { createdAt: 'desc' };
    if (filters.sort) {
      const [field, direction] = filters.sort.split(':');
      const fieldMap: Record<string, string> = {
        created_at: 'createdAt',
        completed_at: 'completedAt',
        credits_consumed: 'creditsConsumed',
      };
      const mappedField = fieldMap[field];
      if (mappedField) {
        orderBy = { [mappedField]: direction === 'asc' ? 'asc' : 'desc' };
      }
      // If field not in map, keep default orderBy (createdAt desc)
    }

    const [generations, total] = await Promise.all([
      this.prisma.generation.findMany({
        where,
        orderBy,
        skip: filters.skip,
        take: filters.limit,
        include: {
          outputs: { orderBy: { order: 'asc' } },
        },
      }),
      this.prisma.generation.count({ where }),
    ]);

    const data = generations.map((gen) => this.toResponseDto(gen));

    return new PaginatedResponseDto(data, total, filters.page, filters.limit);
  }

  async softDelete(userId: string, generationId: string): Promise<void> {
    const generation = await this.prisma.generation.findFirst({
      where: { id: generationId, userId },
    });

    if (!generation) {
      throw new NotFoundException('Geração não encontrada');
    }

    await this.prisma.generation.update({
      where: { id: generationId },
      data: { isDeleted: true },
    });
  }

  async deleteOutput(
    userId: string,
    generationId: string,
    outputId: string,
  ): Promise<void> {
    const generation = await this.prisma.generation.findFirst({
      where: { id: generationId, userId },
      include: { outputs: { select: { id: true } } },
    });

    if (!generation) {
      throw new NotFoundException('Geração não encontrada');
    }

    const output = generation.outputs.find((o) => o.id === outputId);
    if (!output) {
      throw new NotFoundException('Output não encontrado nesta geração');
    }

    await this.prisma.generationOutput.delete({
      where: { id: outputId },
    });
  }

  async toggleFavorite(
    userId: string,
    generationId: string,
    isFavorited: boolean,
  ): Promise<void> {
    const generation = await this.prisma.generation.findFirst({
      where: { id: generationId, userId, isDeleted: false },
    });

    if (!generation) {
      throw new NotFoundException('Geração não encontrada');
    }

    await this.prisma.generation.update({
      where: { id: generationId },
      data: { isFavorited },
    });
  }

  // ─── Response mapping ─────────────────────────────────────

  private toResponseDto(
    generation: GenerationWithRelations,
  ): GenerationResponseDto {
    return {
      id: generation.id,
      type: generation.type,
      status: generation.status,
      prompt: generation.prompt ?? undefined,
      negativePrompt: generation.negativePrompt ?? undefined,
      resolution: generation.resolution,
      durationSeconds: generation.durationSeconds ?? undefined,
      hasAudio: generation.hasAudio,
      modelUsed: generation.modelUsed ?? undefined,
      parameters: publicGenerationParameters(generation.parameters),
      outputs: generation.outputs.map((o) => ({
        id: o.id,
        url: o.url,
        thumbnailUrl: o.thumbnailUrl ?? undefined,
        mimeType: o.mimeType ?? undefined,
        order: o.order,
      })),
      inputImages: [],
      hasWatermark: generation.hasWatermark,
      creditsConsumed: generation.creditsConsumed,
      processingTimeMs: generation.processingTimeMs ?? undefined,
      errorMessage: generation.errorMessage ?? undefined,
      errorCode: generation.errorCode ?? undefined,
      isFavorited: generation.isFavorited,
      createdAt: generation.createdAt,
      completedAt: generation.completedAt ?? undefined,
    };
  }

  private async uploadBase64Image(
    base64: string,
    mimeType: string,
    generationId: string,
  ): Promise<string> {
    const buffer = Buffer.from(base64, 'base64');
    const ext = mimeType.split('/')[1] ?? 'jpg';
    return this.uploadsService.uploadBuffer(
      buffer,
      `inputs/${generationId}`,
      `input.${ext}`,
      mimeType,
    );
  }

  private async uploadBase64ImagePublic(
    base64: string,
    mimeType: string,
    generationId: string,
  ): Promise<string> {
    const buffer = Buffer.from(base64, 'base64');
    const ext = mimeType.split('/')[1] ?? 'jpg';
    const { publicUrl } = await this.uploadsService.uploadBufferPublic(
      buffer,
      `inputs/${generationId}`,
      `input_${Date.now()}.${ext}`,
      mimeType,
    );
    return publicUrl;
  }

  /**
   * Detecta a proporção mais próxima suportada pelo Kling 3.0 a partir de uma
   * imagem base64: '16:9' (paisagem), '9:16' (retrato) ou '1:1' (quadrado).
   * Em caso de erro de leitura, assume '9:16' (padrão vertical de social).
   */
  private async detectKlingAspectRatio(base64: string): Promise<string> {
    try {
      const buffer = Buffer.from(base64, 'base64');
      const { width, height } = await sharp(buffer).metadata();
      if (!width || !height) return '9:16';

      const ratio = width / height;
      if (ratio >= 1.25) return '16:9';
      if (ratio <= 0.8) return '9:16';
      return '1:1';
    } catch (error) {
      this.logger.warn(
        `[KLING] Falha ao detectar aspect ratio, usando 9:16: ${(error as Error).message}`,
      );
      return '9:16';
    }
  }

  private async uploadBase64Audio(
    base64: string,
    mimeType: string,
    generationId: string,
  ): Promise<{ url: string; mimeType: string }> {
    let buffer: Buffer = Buffer.from(base64, 'base64');
    const subtype = mimeType.split('/')[1] ?? 'mpeg';
    const isMp3 = subtype.includes('mpeg') || subtype === 'mp3';

    let finalMime = mimeType;
    const ext = 'mp3';

    // WaveSpeed OmniVoice voice-clone only accepts mp3/wav. Browser recordings
    // come in as webm (Chrome/Firefox) or m4a (Safari) — we transcode them to
    // mp3 here so any subsequent generation works without surprise format errors.
    if (!isMp3) {
      try {
        buffer = await this.uploadsService.transcodeAudioToMp3(buffer);
        finalMime = 'audio/mpeg';
      } catch (err) {
        this.logger.error(
          `Audio transcode failed for gen=${generationId}: ${(err as Error).message}`,
        );
        throw new BadRequestException(
          'Não foi possível processar o áudio enviado. Tente novamente com um arquivo mp3 ou wav.',
        );
      }
    }

    // Use 'samples/' (not 'inputs/') so the post-generation cleanup doesn't
    // delete it — user may want to save this voice as a profile afterward.
    const url = await this.uploadsService.uploadBuffer(
      buffer,
      `samples/${generationId}`,
      `reference.${ext}`,
      finalMime,
    );
    return { url, mimeType: finalMime };
  }
}
