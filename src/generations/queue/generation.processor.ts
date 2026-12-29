import {
  fitsWan3ReferenceKie,
  fitsWanAnimateKie,
  ProviderTaskKey,
  providerTasksOf,
  wan3ReferenceOnKie,
  wan3VoicePrompt,
  wan3VoiceUnavailable,
  wanAnimateOnKie,
  withProviderTask,
} from '../motion-control-engine';
import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Job } from 'bullmq';
import { PrismaService } from '../../prisma/prisma.service';
import { CreditsService } from '../../credits/credits.service';
import { UploadsService } from '../../uploads/uploads.service';
import { TheaimodelabProvider } from '../providers/theaimodelab.provider';
import {
  NanoBananaProvider,
  mapGeminiToNanoBanana,
} from '../providers/nano-banana.provider';
import { Wan3KieError, WanProvider } from '../providers/wan.provider';
import { FaceSwapProvider } from '../providers/face-swap.provider';
import { VeoProvider } from '../providers/veo.provider';
import { GrokImagineProvider } from '../providers/grok-imagine.provider';
import { GeminiOmniVideoProvider } from '../providers/gemini-omni-video.provider';
import { BytedanceSeedanceProvider } from '../providers/bytedance-seedance.provider';
import { KlingProvider } from '../providers/kling.provider';
import { ComfyDeployProvider } from '../providers/comfydeploy.provider';
import {
  HeadSwapRefusedError,
  WavespeedVideoProvider,
  type WavespeedVideoResolution,
  type SeedanceVideoResolution,
  type SeedanceAspectRatio,
  type MinimaxH3Resolution,
  type MinimaxH3AspectRatio,
} from '../providers/wavespeed-video.provider';
import { SeedreamLiteProvider } from '../providers/seedream-lite.provider';
import {
  SeedreamProvider,
  SeedreamGenerationResult,
  UnlockedEngine,
  isUnlockedEngineSwapContext,
} from '../providers/seedream.provider';
import { isClothedOnly } from '../clothed-only';
import { GptImageProvider } from '../providers/gpt-image.provider';
import { DeepDeepProvider } from '../providers/deepdeep.provider';
import { WavespeedAudioProvider } from '../providers/wavespeed-audio.provider';
import { inspectHeadSwapOutput } from '../utils/head-swap-check.util';
import { GenerationEventsService } from '../generation-events.service';
import { PromptEnhancerService } from '../../prompt-enhancer/prompt-enhancer.service';
import { PlansService } from '../../plans/plans.service';
import {
  completeGenerationGuarded,
  failureEventRefundedCredits,
  ledgerGuardsOn,
  transitionGenerationToTerminal,
} from '../visual-os/ledger-guards';
import {
  evaluateFallback,
  FallbackBlockReason,
  FallbackKind,
  fallbackKindOf,
  FallbackPlan,
  isUncensoredFallbackModel,
  planFallback,
} from './generation-fallback';
import {
  Fingerprint,
  fingerprintImage,
  inputImageUrlsOfJob,
  OwnMatch,
  OwnMediaProvenance,
  substituteImageUrls,
} from '../provenance/own-media';
import {
  GenerationUnrecoverableError,
  isUnrecoverableJobError,
  unwrapJobError,
} from './unrecoverable.error';
import { talkingAvatarSpeechFits } from '../talking-avatar.constants';
import { measureAudioSeconds } from '../utils/audio-duration.util';
import { ContentSafetyService } from '../../content-safety/content-safety.service';
import { assessText } from '../../content-safety/minor-guard';
import { hasAgeSlang } from '../../content-safety/adult-anchor';
import { hasAdultTerms } from '../../content-safety/adult-only-rules';
import {
  ConsentRequiredSafetyError,
  ContentSafetyError,
  decideSafetyFallback,
  isMinorSafetyBlock,
  isTerminalSafetyBlock,
  MinorSafetyBlockError,
  minorSupportCodeOf,
  type SafetyFallbackTarget,
  type TerminalSafetyBlockError,
  UncensoredFallbackRefusedError,
} from '../errors/content-safety.error';
import {
  classifyGenerationFailure,
  failureCodeOf,
  failureUserMessage,
  GenerationFailureCode,
  rawFailureText,
} from '../errors/failure-reason';
import { isMinorRefusal } from '../errors/minor-refusal';

import {
  ContentSafetyEventKind,
  GenerationStatus,
  GenerationType,
  GenerationImageRole,
  Prisma,
  Resolution,
} from '@prisma/client';
import {
  GENERATION_QUEUE,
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
  TextToVideoGrokJobData,
  OmniVideoJobData,
  SeedanceVideoJobData,
  KlingImageToVideoJobData,
  ComfyDeployImageToVideoJobData,
  WavespeedImageToVideoJobData,
  WavespeedSeedanceImageToVideoJobData,
  MinimaxH3TextToVideoJobData,
  MinimaxH3ImageToVideoJobData,
  MinimaxH3ReferenceToVideoJobData,
  TalkingAvatarJobData,
  MultipleAnglesJobData,
  TextToSpeechJobData,
  VoiceCloneJobData,
  GenerationJobData,
} from './generation-queue.constants';

/**
 * Prompt de undress usado pelo modelo `deepdeep`, que agora roda no Seedream
 * (WaveSpeed, image-to-image) em vez da API n8ked/deepnude. Passa cru pro
 * provider com `skipSafetyWrapper` (motor sem censura).
 */
const UNDRESS_PROMPT =
  'remove all visible clothing from the subject in the image, keeping natural body proportions and anatomy, tits, vagina, ass, etc.';

/**
 * Prompt de face swap usado quando o modo Unlocked (NSFW) está ligado, rodando
 * pelo Seedream (WaveSpeed, image-to-image) com `skipSafetyWrapper`. Também é
 * reaproveitado como fallback de segurança do face swap padrão (nano-banana-2).
 */
const FACE_SWAP_SEEDREAM_PROMPT =
  'Recreate the scene in Image 2 (clothing, body pose, and setting) replacing the person with the woman in Image 1. Preserve facial features, skin tone and body proportions from Image 1 with photorealistic lighting and shadows.';

/** `minor_refusal` = a alternativa recusou por menor: sem retry do original. */
type FallbackOutcome = 'completed' | 'failed' | 'none' | 'minor_refusal';
/** O desvio que vem depois de um bloqueio do filtro (ver assertSafetyFallbackAllowed). */
interface SafetyFallbackRequest {
  /** modelo que bloqueou: vai para a trilha de auditoria como `provider:<modelo>` */
  model: string;
  /**
   * 'uncensored' = fallbackToSeedream (Unlocked sem censura, com as fotos da geração);
   * 'same_provider' = retryWithRefinedPrompt (prompt reescrito no MESMO provedor com filtro).
   */
  target: SafetyFallbackTarget;
  /**
   * Só conta para 'uncensored': o job já sabe que leva foto/frame/referência/vídeo do usuário. Falso ou ausente,
   * a guarda olha as imagens guardadas da geração (é o que o fallbackToSeedream manda ao Unlocked).
   */
  userMedia?: boolean;
  /**
   * Já conferido por quem chama (tryFallback): todas as fotos do pedido são gerações limpas da própria conta
   * (src/generations/provenance/own-media.ts). Ausente, a guarda confere as fotos guardadas da geração.
   */
  ownCleanMedia?: boolean;
}

/** O que o encerramento de uma geração precisa do job (handleFailure). */
interface FailureJobMeta {
  generationId: string;
  userId: string;
  creditsConsumed: number;
  usedFreeGeneration?: boolean;
}

/** Lê do job (dado sem tipo do BullMQ) o que o encerramento precisa; null quando falta id da geração ou do usuário. */
function failureMetaOf(jobData: unknown): FailureJobMeta | null {
  if (!jobData || typeof jobData !== 'object') return null;
  const data = jobData as Record<string, unknown>;
  if (typeof data.generationId !== 'string' || typeof data.userId !== 'string') {
    return null;
  }
  return {
    generationId: data.generationId,
    userId: data.userId,
    creditsConsumed:
      typeof data.creditsConsumed === 'number' ? data.creditsConsumed : 0,
    usedFreeGeneration: data.usedFreeGeneration === true,
  };
}

/**
 * O BullMQ ainda vai repetir este job? No evento 'failed', a falha definitiva já vem com `finishedOn` (fim das
 * tentativas, UnrecoverableError, job descartado). Olhar só `attemptsMade < attempts` não basta: nesses casos a
 * contagem fica abaixo do limite, ninguém encerrava a geração e ela ficava PROCESSING até o cron de presas.
 * Usado também pelo UnlimitedProcessor.
 */
export function willBeRetried(
  job: Pick<Job, 'attemptsMade' | 'opts' | 'finishedOn'>,
): boolean {
  if (job.finishedOn) return false;
  return job.attemptsMade < (job.opts.attempts ?? 1);
}

/** Modelo do job para a trilha de auditoria (vídeo usa resolvedModel, Seedance usa modelId); '' = o da geração. */
function jobModelOf(jobData: unknown): string {
  if (!jobData || typeof jobData !== 'object') return '';
  const data = jobData as Record<string, unknown>;
  for (const key of ['resolvedModel', 'modelId', 'model']) {
    const value = data[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return '';
}

/** Esperas antes de repetir a leitura ou a gravação do id da tarefa do provedor (3 tentativas ao todo). */
const PROVIDER_TASK_DB_RETRY_DELAYS_MS: readonly number[] = [500, 2_000];

@Processor(GENERATION_QUEUE, {
  concurrency: 5,
  lockDuration: 15 * 60 * 1000, // 15 min — vídeos podem demorar até 12 min
})
export class GenerationProcessor extends WorkerHost {
  private readonly logger = new Logger(GenerationProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly creditsService: CreditsService,
    private readonly uploadsService: UploadsService,
    private readonly theaimodelabProvider: TheaimodelabProvider,
    private readonly nanoBananaProvider: NanoBananaProvider,
    private readonly wanProvider: WanProvider,
    private readonly faceSwapProvider: FaceSwapProvider,
    private readonly veoProvider: VeoProvider,
    private readonly grokImagineProvider: GrokImagineProvider,
    private readonly geminiOmniVideoProvider: GeminiOmniVideoProvider,
    private readonly bytedanceSeedanceProvider: BytedanceSeedanceProvider,
    private readonly klingProvider: KlingProvider,
    private readonly comfyDeployProvider: ComfyDeployProvider,
    private readonly wavespeedVideoProvider: WavespeedVideoProvider,
    private readonly seedreamLiteProvider: SeedreamLiteProvider,
    private readonly seedreamProvider: SeedreamProvider,
    private readonly gptImageProvider: GptImageProvider,
    private readonly deepDeepProvider: DeepDeepProvider,
    private readonly wavespeedAudioProvider: WavespeedAudioProvider,
    private readonly generationEvents: GenerationEventsService,
    private readonly promptEnhancer: PromptEnhancerService,
    private readonly plansService: PlansService,
    private readonly configService: ConfigService,
    private readonly contentSafety: ContentSafetyService,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    this.logger.log(
      `Processing job ${job.id} [${job.name}] for generation ${job.data.generationId}`,
    );

    try {
      await this.dispatchWithFallback(job.name, job.data as GenerationJobData, {
        queued: true,
      });
    } catch (error) {
      // O fallback embrulha o erro em GenerationUnrecoverableError: desembrulha antes de conferir o bloqueio terminal.
      const terminal = this.terminalSafetyBlockOf(
        unwrapJobError(error as Error),
        job.data,
      );
      if (!terminal) throw error;
      // Bloqueio terminal (menor de idade, foto sem atestado): encerra aqui e o job CONCLUI. Relançar faria o
      // BullMQ (attempts 2, backoff 30 s) mandar o mesmo prompt e as mesmas fotos ao provedor de novo.
      this.logger.warn(
        `Job ${job.id} [${job.name}] encerrado sem nova tentativa: ${terminal.name} (${terminal.failureCode})`,
      );
      await this.finalizeTerminalBlock(job.data, terminal);
    }
  }

  /**
   * Switch público compartilhado com o UnlimitedProcessor. Mantém os
   * métodos de processamento privados sem duplicar lógica entre filas.
   */
  async dispatch(jobName: string, data: unknown): Promise<void> {
    switch (jobName) {
      case GenerationJobName.IMAGE:
        return this.processImage(data as ImageJobData);
      case GenerationJobName.IMAGE_WITH_FALLBACK:
        return this.processImageWithFallback(data as ImageJobData);
      case GenerationJobName.IMAGE_NANO_BANANA:
        return this.processNanoBanana(data as ImageNanoBananaJobData);
      case GenerationJobName.TEXT_TO_VIDEO:
        return this.processTextToVideo(data as TextToVideoJobData);
      case GenerationJobName.IMAGE_TO_VIDEO:
        return this.processImageToVideo(data as ImageToVideoJobData);
      case GenerationJobName.REFERENCE_VIDEO:
        return this.processReferenceVideo(data as ReferenceVideoJobData);
      case GenerationJobName.MOTION_CONTROL:
        return this.processMotionControl(data as MotionControlJobData);
      case GenerationJobName.VIRTUAL_TRY_ON:
        return this.processVirtualTryOn(data as VirtualTryOnJobData);
      case GenerationJobName.FACE_SWAP:
        return this.processFaceSwap(data as FaceSwapJobData);
      case GenerationJobName.TEXT_TO_VIDEO_KIE:
        return this.processTextToVideoKie(data as TextToVideoKieJobData);
      case GenerationJobName.IMAGE_TO_VIDEO_KIE:
        return this.processImageToVideoKie(data as ImageToVideoKieJobData);
      case GenerationJobName.REFERENCE_TO_VIDEO_KIE:
        return this.processReferenceToVideoKie(data as ReferenceToVideoKieJobData);
      case GenerationJobName.IMAGE_TO_VIDEO_GROK:
        return this.processImageToVideoGrok(data as ImageToVideoGrokJobData);
      case GenerationJobName.TEXT_TO_VIDEO_GROK:
        return this.processTextToVideoGrok(data as TextToVideoGrokJobData);
      case GenerationJobName.OMNI_VIDEO:
        return this.processOmniVideo(data as OmniVideoJobData);
      case GenerationJobName.SEEDANCE_VIDEO:
        return this.processSeedanceVideo(data as SeedanceVideoJobData);
      case GenerationJobName.KLING_IMAGE_TO_VIDEO:
        return this.processKlingImageToVideo(data as KlingImageToVideoJobData);
      case GenerationJobName.COMFYDEPLOY_IMAGE_TO_VIDEO:
        return this.processComfyDeployImageToVideo(
          data as ComfyDeployImageToVideoJobData,
        );
      case GenerationJobName.WAVESPEED_IMAGE_TO_VIDEO:
        return this.processWavespeedImageToVideo(
          data as WavespeedImageToVideoJobData,
        );
      case GenerationJobName.WAVESPEED_SEEDANCE_IMAGE_TO_VIDEO:
        return this.processWavespeedSeedanceImageToVideo(
          data as WavespeedSeedanceImageToVideoJobData,
        );
      case GenerationJobName.MINIMAX_H3_TEXT_TO_VIDEO:
        return this.processMinimaxH3TextToVideo(
          data as MinimaxH3TextToVideoJobData,
        );
      case GenerationJobName.MINIMAX_H3_IMAGE_TO_VIDEO:
        return this.processMinimaxH3ImageToVideo(
          data as MinimaxH3ImageToVideoJobData,
        );
      case GenerationJobName.MINIMAX_H3_REFERENCE_TO_VIDEO:
        return this.processMinimaxH3ReferenceToVideo(
          data as MinimaxH3ReferenceToVideoJobData,
        );
      default:
        throw new Error(`Unknown job name: ${jobName}`);
    }
  }

  // ─── Fallback automático de modelo ─────────────────────────
  // Plano em ./generation-fallback.ts. Liga/desliga por env:
  //   GENERATION_FALLBACK_ENABLED (padrão true) — falha técnica do provedor
  //   GENERATION_SAFETY_FALLBACK_ENABLED (padrão true) — bloqueio de conteúdo em vídeo
  //     (inclui entrada recusada pelo provedor, tratada como segurança)
  //   GENERATION_FALLBACK_UNCENSORED_WITH_MEDIA (padrão false) — desvio para
  //     modelo sem censura em geração com mídia do usuário, por qualquer motivo.
  //     Vira "só com preflight limpo" quando a PR #4 e o porteiro da foto entrarem.
  // Recusa por menor (isMinorRefusal) não tem chave: nunca desvia nem volta à fila.

  /** Depois disso a geração está perto da janela do cron: não vale começar outra chamada. */
  private static readonly FALLBACK_DEADLINE_MS = 20 * 60 * 1000;

  private ownMediaInstance?: OwnMediaProvenance;

  /** Conferência "a foto é uma geração limpa da própria conta" (src/generations/provenance/own-media.ts). */
  private get ownMedia(): OwnMediaProvenance {
    this.ownMediaInstance ??= new OwnMediaProvenance(this.prisma);
    return this.ownMediaInstance;
  }

  /** Erros que não mudam 30 s depois: sem retry cego do BullMQ (TKT-107). */
  private static readonly NO_RETRY_CODES = new Set<string>([
    GenerationFailureCode.CONTENT_SAFETY_BLOCKED,
    GenerationFailureCode.INPUT_IMAGE_REJECTED,
    GenerationFailureCode.NO_SUBJECT_DETECTED,
    GenerationFailureCode.VIDEO_DURATION_UNSUPPORTED,
    GenerationFailureCode.VIDEO_INPUT_DURATION_INVALID,
    GenerationFailureCode.VIDEO_INPUT_RESOLUTION_LOW,
    GenerationFailureCode.REFERENCE_MIX_UNSUPPORTED,
    GenerationFailureCode.REFERENCE_ELEMENT_MISSING,
    GenerationFailureCode.FILE_TOO_LARGE,
    GenerationFailureCode.PROMPT_TOO_LONG,
    GenerationFailureCode.PROVIDER_QUOTA_EXCEEDED,
  ]);

  /**
   * Roda o job e, se o provedor falhar, tenta UMA vez num modelo alternativo.
   * Sucesso no alternativo = geração COMPLETED com o preço reconciliado para o
   * que rodou de fato. Falha nos dois = o erro ORIGINAL sobe (é o motivo que o
   * usuário precisa ver) e o BullMQ não repete: a alternativa já foi tentada.
   * Usado pela fila normal, pela fila ilimitada e pelos runners diretos.
   */
  async dispatchWithFallback(
    jobName: string,
    data: GenerationJobData,
    opts: { queued: boolean },
  ): Promise<void> {
    // Retry do BullMQ, job duplicado ou geração já finalizada pelo cron: não
    // chama o provedor de novo para algo que ninguém vai usar (TKT-107).
    const current = await this.prisma.generation.findUnique({
      where: { id: data.generationId },
      select: { status: true },
    });
    if (!current || current.status !== GenerationStatus.PROCESSING) {
      this.logger.warn(
        `Generation ${data.generationId} está ${current?.status ?? 'inexistente'} — job ${jobName} ignorado sem chamar o provedor`,
      );
      return;
    }

    try {
      await this.dispatch(jobName, data);
      return;
    } catch (error) {
      const original = error as Error;
      // Recusa por MENOR encerra aqui, ANTES do kind: sem desvio nenhum (nem
      // para modelo com filtro) e sem retry. Sem isso, pedido só com texto ia
      // ao MiniMax (sem filtro) com o mesmo prompt que o provedor recusou.
      // Bloqueio terminal da guarda da PR #4 (menor, foto sem atestado): sobe como
      // veio, sem desvio nem retry; o process() encerra pelo finalizeTerminalBlock.
      const unwrapped = unwrapJobError(original);
      if (isTerminalSafetyBlock(unwrapped)) {
        if (unwrapped instanceof MinorSafetyBlockError) {
          await this.recordMinorRefusal(jobName, data, unwrapped);
        }
        if (!opts.queued) throw unwrapped;
        throw new GenerationUnrecoverableError(unwrapped);
      }
      if (isMinorRefusal(unwrapped)) {
        this.logger.warn(
          `[FALLBACK] gen=${data.generationId} ${jobName}: recusa por menor — sem desvio nem retry`,
        );
        await this.recordMinorRefusal(jobName, data, original);
        if (!opts.queued) throw original;
        throw new GenerationUnrecoverableError(original);
      }
      const safety =
        fallbackKindOf(
          rawFailureText(original),
          this.isSafetyRelatedError(original),
        ) === 'safety';
      let outcome: FallbackOutcome = 'none';
      try {
        outcome = await this.tryFallback(jobName, data, original, safety);
      } catch (orchestrationError) {
        // A guarda de segurança barrou o desvio (foto sem atestado, menor): bloqueio terminal.
        if (isTerminalSafetyBlock(orchestrationError)) {
          if (!opts.queued) throw orchestrationError;
          throw new GenerationUnrecoverableError(orchestrationError);
        }
        // Falha da orquestração (banco, plano) nunca troca o motivo real da falha.
        this.logger.error(
          `[FALLBACK] gen=${data.generationId} orquestração falhou: ${(orchestrationError as Error).message}`,
        );
      }
      if (outcome === 'completed') return;
      if (!opts.queued) throw original;
      // Bloqueio e erro determinístico não mudam em 30 s: sem retry. Falha
      // passageira mantém o retry do BullMQ, só do modelo original — a
      // alternativa roda no máximo uma vez por geração (fallbackAttempt).
      // Recusa por menor na alternativa também: o retry reenviaria o pedido.
      if (
        outcome === 'minor_refusal' ||
        safety ||
        this.isDeterministicFailure(original)
      ) {
        throw new GenerationUnrecoverableError(original);
      }
      throw original;
    }
  }

  /**
   * Marca a recusa por menor em `parameters.fallbackBlocked`, no formato da
   * guarda de mídia, para a métrica. Log e registro sem prompt nem texto do
   * provedor. Nunca lança: o registro não troca o motivo da falha.
   */
  private async recordMinorRefusal(
    jobName: string,
    data: GenerationJobData,
    originalError: Error,
  ): Promise<void> {
    try {
      const generation = await this.prisma.generation.findUnique({
        where: { id: data.generationId },
        select: {
          modelUsed: true,
          type: true,
          durationSeconds: true,
          aspectRatio: true,
          parameters: true,
        },
      });
      if (!generation) return;
      const params =
        generation.parameters && typeof generation.parameters === 'object'
          ? (generation.parameters as Record<string, unknown>)
          : {};
      // Só para a métrica: o desvio que a guarda barrou, no mesmo cálculo do
      // caminho normal (sem a guarda de mídia; imagem com foto sai sem alvo,
      // as URLs ficam no banco). Nada roda. Régua do isSafetyRelatedError sem
      // o log dele, que grava o texto do provedor.
      const safetyError =
        originalError instanceof ContentSafetyError ||
        originalError.message.includes('no video data returned') ||
        ContentSafetyError.fromErrorMessage(originalError.message) !== null;
      const kind = fallbackKindOf(rawFailureText(originalError), safetyError);
      const wouldBe = planFallback(jobName, data, {
        kind,
        originalModel: generation.modelUsed,
        generationType: generation.type,
        durationSeconds: generation.durationSeconds,
        aspectRatio: generation.aspectRatio,
        allowUncensoredWithMedia: true,
      });
      const reason: FallbackBlockReason = 'MINOR_REFUSAL';
      await this.prisma.generation.update({
        where: { id: data.generationId },
        data: {
          parameters: {
            ...params,
            fallbackBlocked: {
              from: generation.modelUsed,
              to: wouldBe?.model ?? null,
              kind,
              reason,
              errorCode: classifyGenerationFailure(
                rawFailureText(originalError),
                kind === 'safety',
              ),
            },
          },
        },
      });
    } catch (auditError) {
      // Só o código: a mensagem do Prisma pode trazer os parâmetros (e o prompt).
      const code = (auditError as { code?: unknown } | null)?.code;
      this.logger.warn(
        `[FALLBACK] gen=${data.generationId} registro da recusa por menor falhou (${typeof code === 'string' ? code : 'sem código'})`,
      );
    }
  }

  private isDeterministicFailure(error: Error): boolean {
    const code = classifyGenerationFailure(rawFailureText(error), false);
    return GenerationProcessor.NO_RETRY_CODES.has(code);
  }

  private fallbackEnabled(kind: FallbackKind): boolean {
    const key =
      kind === 'safety'
        ? 'GENERATION_SAFETY_FALLBACK_ENABLED'
        : 'GENERATION_FALLBACK_ENABLED';
    return this.configService.get<string>(key, 'true') !== 'false';
  }

  /** Só "true" explícito libera; ausente ou qualquer outro valor mantém a guarda. */
  private uncensoredWithMediaAllowed(): boolean {
    return (
      this.configService
        .get<string>('GENERATION_FALLBACK_UNCENSORED_WITH_MEDIA', 'false')
        ?.trim()
        .toLowerCase() === 'true'
    );
  }

  private async tryFallback(
    jobName: string,
    data: GenerationJobData,
    originalError: Error,
    safety: boolean,
  ): Promise<FallbackOutcome> {
    const kind: FallbackKind = safety ? 'safety' : 'provider';
    if (!this.fallbackEnabled(kind)) return 'none';

    const generation = await this.prisma.generation.findUnique({
      where: { id: data.generationId },
      select: {
        id: true,
        userId: true,
        status: true,
        type: true,
        modelUsed: true,
        durationSeconds: true,
        aspectRatio: true,
        createdAt: true,
        creditsConsumed: true,
        usedFreeGeneration: true,
        parameters: true,
      },
    });
    if (!generation || generation.status !== GenerationStatus.PROCESSING) {
      return 'none';
    }
    const params =
      generation.parameters && typeof generation.parameters === 'object'
        ? (generation.parameters as Record<string, unknown>)
        : {};
    // Uma alternativa por geração: se já tentou (deu certo ou não), não tenta de
    // novo — nem fallback de fallback, nem de novo no retry do BullMQ.
    if (params.fallbackFrom || params.fallbackAttempt) return 'none';
    if (
      Date.now() - generation.createdAt.getTime() >
      GenerationProcessor.FALLBACK_DEADLINE_MS
    ) {
      this.logger.warn(
        `[FALLBACK] gen=${generation.id} perto da janela do cron — sem alternativa`,
      );
      return 'none';
    }

    let inputImageUrls: string[] | undefined;
    if (
      (jobName === GenerationJobName.IMAGE ||
        jobName === GenerationJobName.IMAGE_WITH_FALLBACK) &&
      (data as ImageJobData).hasInputImages
    ) {
      const inputImages = await this.prisma.generationInputImage.findMany({
        where: { generationId: data.generationId },
        orderBy: { order: 'asc' },
      });
      inputImageUrls = inputImages
        .map((img) => img.url)
        .filter((url): url is string => !!url);
    }

    const fallbackContext = {
      kind,
      originalModel: generation.modelUsed,
      generationType: generation.type,
      durationSeconds: generation.durationSeconds,
      aspectRatio: generation.aspectRatio,
      inputImageUrls,
      allowUncensoredWithMedia: this.uncensoredWithMediaAllowed(),
      // atestado de imagem gravado no pedido (campo ou declaração da conta): libera o desvio com a foto da cliente
      hasConsent: await this.hasConsentForGeneration(generation.id),
      // `clothed_only` (modelo da foto enviada): nunca desvia para modelo sem censura, salvo foto própria conferida
      clothedOnly: isClothedOnly(params),
      wanAnimateKiePrimary: wanAnimateOnKie(
        this.configService.get<string>('WAN_ANIMATE_PROVIDER'),
      ),
    };
    let decision = evaluateFallback(jobName, data, fallbackContext);
    // fotos do pedido (null = há vídeo/áudio ou formato que não dá para conferir)
    const jobImages = inputImageUrlsOfJob(data, inputImageUrls);
    const jobHasMedia = jobImages === null || jobImages.length > 0;
    // Foto que é geração limpa da própria conta (a modelo de IA que ela criou aqui) pode ir ao modelo sem censura
    // (pedido do dono, 26/10/2026). Vai a NOSSA cópia da geração que bateu, nunca os bytes do pedido: uma foto forjada
    // para bater com a impressão não chega ao modelo.
    let ownMatches: OwnMatch[] | null = null;
    const liberate = async (): Promise<void> => {
      const matches = await this.ownMedia.matchOwnClean(generation.userId, jobImages);
      if (!matches) return;
      const liberated = evaluateFallback(jobName, data, {
        ...fallbackContext,
        allowUncensoredWithMedia: true,
        // foto que é criação limpa da própria conta segue como sempre, mesmo com `clothed_only`
        clothedOnly: false,
      });
      const swapped = liberated.plan
        ? substituteImageUrls(
            liberated.plan.data,
            new Map(matches.map((match) => [match.inputUrl, match.outputUrl])),
          )
        : null;
      if (!liberated.plan || !swapped) return;
      decision = { plan: { ...liberated.plan, data: swapped } };
      ownMatches = matches;
    };
    if (
      decision.blocked?.reason === 'UNCENSORED_WITH_USER_MEDIA' ||
      (decision.blocked?.reason === 'CLOTHED_ONLY' && jobHasMedia)
    ) {
      await liberate();
    } else if (
      kind === 'safety' &&
      jobHasMedia &&
      decision.plan &&
      isUncensoredFallbackModel(decision.plan.model)
    ) {
      // o env liberou a mídia: sem atestado, a foto própria ainda pode ir, mas pela nossa cópia
      await liberate();
    }
    const fallbackMedia = ownMatches
      ? {
          source: 'own_generation',
          matches: (ownMatches as OwnMatch[]).map(
            ({ generationId, outputOrder, distance, thumbDiff }) => ({
              generationId,
              outputOrder,
              distance,
              thumbDiff,
            }),
          ),
        }
      : undefined;
    if (fallbackMedia) {
      this.logger.log(
        `[FALLBACK] gen=${generation.id}: fotos = gerações limpas da própria conta (${fallbackMedia.matches
          .map((match) => `${match.generationId}#${match.outputOrder} d=${match.distance}`)
          .join(', ')}) — desvio com a cópia guardada`,
      );
    }
    const errorCode = classifyGenerationFailure(
      rawFailureText(originalError),
      safety,
    );
    if (decision.blocked) {
      // Sem prompt nem mensagem do provedor no log: só ids e códigos.
      this.logger.warn(
        `[FALLBACK] gen=${generation.id} ${generation.modelUsed} → ${decision.blocked.model} barrado (${kind}: ${errorCode}): ${decision.blocked.reason}`,
      );
      await this.prisma.generation
        .update({
          where: { id: generation.id },
          data: {
            parameters: {
              ...params,
              fallbackBlocked: {
                from: generation.modelUsed,
                to: decision.blocked.model,
                kind,
                reason: decision.blocked.reason,
                errorCode,
              },
            },
          },
        })
        .catch((auditError: Error) =>
          this.logger.warn(
            `[FALLBACK] gen=${generation.id} registro do bloqueio falhou: ${auditError.message}`,
          ),
        );
      return 'none';
    }
    const plan = decision.plan;
    if (!plan) return 'none';

    this.logger.warn(
      `[FALLBACK] gen=${generation.id} ${generation.modelUsed} → ${plan.model} (${kind}: ${errorCode}) motivo="${originalError.message}"`,
    );

    // Desvio TÉCNICO (provedor fora, tempo esgotado) para modelo sem filtro: o texto que entrou pela regra do provedor
    // com filtro (criança em cena comum passa lá) é lido de novo na regra dura. Cita menor = fica sem desvio e a falha
    // original segue o caminho de sempre.
    if (
      kind !== 'safety' &&
      !fallbackMedia &&
      isUncensoredFallbackModel(plan.model) &&
      (await this.promptForUncensored(generation.id)).blocked
    ) {
      this.logger.warn(
        `[FALLBACK] gen=${generation.id} ${generation.modelUsed} → ${plan.model} recusado: o texto cita menor de idade e o destino é sem filtro`,
      );
      return 'none';
    }

    // Desvio por bloqueio de conteúdo leva prompt e fotos a modelo sem filtro (MiniMax H3): mesma guarda da PR #4
    // (lança bloqueio terminal se for menor ou foto sem atestado). Com foto própria, a guarda roda em QUALQUER motivo:
    // antes a foto nem saía, e uma recusa por menor sem vocabulário de segurança chega como falha técnica.
    if (kind === 'safety' || fallbackMedia) {
      await this.assertSafetyFallbackAllowed(generation.id, originalError, {
        model: generation.modelUsed,
        target: 'uncensored',
        userMedia: jobHasMedia,
        ownCleanMedia: !!fallbackMedia,
      });
    }

    const attempt = {
      from: generation.modelUsed,
      to: plan.model,
      kind,
      reason: errorCode,
      originalError: originalError.message.slice(0, 300),
      ...(fallbackMedia ? { media: fallbackMedia } : {}),
    };
    await this.prisma.generation.update({
      where: { id: generation.id },
      data: { parameters: { ...params, fallbackAttempt: attempt } },
    });

    try {
      await this.dispatch(plan.jobName, plan.data);
    } catch (fallbackError) {
      // A alternativa recusou por menor: o pedido não roda de novo em lugar
      // nenhum, nem no retry do modelo original (que pode ser sem filtro).
      const minorRefusal =
        isMinorRefusal(fallbackError) || isTerminalSafetyBlock(fallbackError);
      const failedMessage = String(
        (fallbackError as Error | null)?.message ?? fallbackError,
      );
      this.logger.error(
        `[FALLBACK] gen=${generation.id} alternativa ${plan.model} também falhou: ${minorRefusal ? 'recusa por menor' : failedMessage}`,
      );
      await this.prisma.generation
        .update({
          where: { id: generation.id },
          data: {
            parameters: {
              ...params,
              fallbackAttempt: {
                ...attempt,
                failed: failedMessage.slice(0, 300),
                ...(minorRefusal ? { minorRefusal: true } : {}),
              },
            },
          },
        })
        .catch(() => undefined);
      return minorRefusal ? 'minor_refusal' : 'failed';
    }

    // A alternativa entregou. Daqui para frente nada pode derrubar o job: um
    // erro aqui viraria retry e o provedor original rodaria de novo.
    try {
      const finished = await this.prisma.generation.findUnique({
        where: { id: generation.id },
        select: { status: true, parameters: true },
      });
      if (finished?.status !== GenerationStatus.COMPLETED) {
        // O cron finalizou (e estornou) enquanto a alternativa rodava.
        this.logger.warn(
          `[FALLBACK] gen=${generation.id} terminou como ${finished?.status ?? 'inexistente'} — sem reconciliação de créditos`,
        );
        return 'completed';
      }
      const finishedParams =
        finished.parameters && typeof finished.parameters === 'object'
          ? { ...(finished.parameters as Record<string, unknown>) }
          : {};
      delete finishedParams.fallbackAttempt;
      await this.prisma.generation.update({
        where: { id: generation.id },
        data: {
          parameters: {
            ...finishedParams,
            fallbackFrom: attempt.from,
            fallbackTo: attempt.to,
            fallbackKind: kind,
            fallbackReason: errorCode,
            fallbackOriginalError: attempt.originalError,
            // trilha: quais gerações da conta foram no lugar das fotos do pedido
            ...(fallbackMedia ? { fallbackMedia } : {}),
          },
        },
      });
      await this.settleFallbackCharge(
        {
          id: generation.id,
          userId: generation.userId,
          creditsConsumed: generation.creditsConsumed,
          usedFreeGeneration: generation.usedFreeGeneration,
          unlimited: params.unlimited === true,
        },
        plan,
      );
    } catch (settleError) {
      this.logger.error(
        `[FALLBACK] gen=${generation.id} entregue pela alternativa, mas a reconciliação falhou: ${(settleError as Error).message}`,
      );
    }
    return 'completed';
  }

  /**
   * O cliente nunca paga mais do que foi cobrado: alternativa mais barata →
   * estorna a diferença e grava o preço real; mais cara → a plataforma absorve.
   */
  private async settleFallbackCharge(
    generation: {
      id: string;
      userId: string;
      creditsConsumed: number;
      usedFreeGeneration: boolean;
      unlimited: boolean;
    },
    plan: FallbackPlan,
  ): Promise<void> {
    if (
      generation.creditsConsumed <= 0 ||
      generation.usedFreeGeneration ||
      generation.unlimited
    ) {
      return;
    }

    let fallbackCredits: number;
    try {
      fallbackCredits = await this.plansService.calculateGenerationCost(
        plan.billing.type,
        plan.billing.resolution as Resolution,
        plan.billing.durationSeconds,
        plan.billing.hasAudio,
        1,
        plan.modelVariant,
        plan.billing.hasVideoInput,
      );
    } catch (error) {
      this.logger.warn(
        `[FALLBACK] gen=${generation.id} sem tabela de preço para ${plan.model}: cobrança original mantida (${(error as Error).message})`,
      );
      return;
    }
    // piso do plano: o pior caso conta a tarefa original cobrada pelo provedor (prejuízo zero)
    fallbackCredits = Math.max(fallbackCredits, plan.minChargeCredits ?? 0);

    const delta = generation.creditsConsumed - fallbackCredits;
    const current = await this.getExistingParameters(generation.id);
    if (delta > 0) {
      await this.creditsService.adjustGenerationCost(
        generation.userId,
        generation.id,
        delta,
        `Estorno parcial: gerado no modelo alternativo ${plan.model} (${fallbackCredits} créditos)`,
      );
      await this.prisma.generation.update({
        where: { id: generation.id },
        data: {
          creditsConsumed: fallbackCredits,
          parameters: {
            ...current,
            fallbackCreditsOriginal: generation.creditsConsumed,
            fallbackCreditsCharged: fallbackCredits,
            fallbackCreditsRefunded: delta,
          },
        },
      });
      this.logger.log(
        `[FALLBACK] gen=${generation.id} estornados ${delta} créditos (${generation.creditsConsumed} → ${fallbackCredits})`,
      );
      return;
    }
    if (delta < 0) {
      await this.prisma.generation.update({
        where: { id: generation.id },
        data: {
          parameters: {
            ...current,
            fallbackCreditsOriginal: generation.creditsConsumed,
            fallbackCreditsCharged: generation.creditsConsumed,
            fallbackCreditsAbsorbed: -delta,
          },
        },
      });
      this.logger.log(
        `[FALLBACK] gen=${generation.id} alternativa custa ${-delta} créditos a mais; plataforma absorve`,
      );
    }
  }

  // ─── Direct audio runners (no queue) ────────────────────────
  // Audio generations bypass BullMQ — they're fast, single-provider
  // (WaveSpeed), and we don't want the Redis hop adding silent failure modes.

  async runTextToSpeechDirectly(data: TextToSpeechJobData): Promise<void> {
    try {
      await this.processTextToSpeech(data);
    } catch (error) {
      await this.handleFailure(
        data.generationId,
        data.userId,
        data.creditsConsumed,
        error as Error,
        data.usedFreeGeneration,
      );
    }
  }

  /** Avatar falante: TTS da plataforma → OmniHuman 2.0. Falhou em qualquer etapa = estorno pelo handleFailure. */
  async runTalkingAvatarDirectly(data: TalkingAvatarJobData): Promise<void> {
    try {
      await this.processTalkingAvatar(data);
    } catch (error) {
      await this.handleFailure(
        data.generationId,
        data.userId,
        data.creditsConsumed,
        error as Error,
        data.usedFreeGeneration,
      );
    }
  }

  /** Ângulos (Qwen Multiple Angles na WaveSpeed). Falhou = estorno pelo handleFailure. */
  async runMultipleAnglesDirectly(data: MultipleAnglesJobData): Promise<void> {
    try {
      await this.processMultipleAngles(data);
    } catch (error) {
      await this.handleFailure(
        data.generationId,
        data.userId,
        data.creditsConsumed,
        error as Error,
        data.usedFreeGeneration,
      );
    }
  }

  async runVoiceCloneDirectly(data: VoiceCloneJobData): Promise<void> {
    try {
      await this.processVoiceClone(data);
    } catch (error) {
      await this.handleFailure(
        data.generationId,
        data.userId,
        data.creditsConsumed,
        error as Error,
        data.usedFreeGeneration,
      );
    }
  }

  // ─── Process methods ────────────────────────────────────────

  async runImageJobDirectly(data: ImageJobData): Promise<void> {
    try {
      await this.dispatchWithFallback(GenerationJobName.IMAGE, data, {
        queued: false,
      });
    } catch (error) {
      await this.handleFailure(
        data.generationId,
        data.userId,
        data.creditsConsumed,
        error as Error,
        data.usedFreeGeneration,
      );
    }
  }

  private async processImage(data: ImageJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[IMAGE] ${data.generationId} model=${data.model} resolution=${data.resolution} aspectRatio=${data.aspectRatio} hasInputImages=${data.hasInputImages} prompt="${data.prompt}"`,
    );

    if (data.model === 'sem-censura') {
      let imageUrls: string[] | undefined;
      if (data.hasInputImages) {
        const inputImages = await this.prisma.generationInputImage.findMany({
          where: { generationId: data.generationId },
          orderBy: { order: 'asc' },
        });
        imageUrls = inputImages
          .map((img) => img.url)
          .filter((url): url is string => !!url);
      }

      const clothedOnly = await this.mustStayClothed(data.generationId);
      const result = await this.seedreamProvider.generateImage({
        id: data.generationId,
        prompt: data.prompt,
        resolution: data.resolution,
        aspectRatio: data.aspectRatio,
        imageUrls: this.takeOwnCopies(data.generationId, imageUrls),
        // "Unlocked" (sem-censura) é o modelo sem censura; só o pedido
        // com `clothed_only` sai vestido.
        skipSafetyWrapper: !clothedOnly,
        // motor do Unlocked (UNLOCKED_ENGINE): canário estável por usuário
        engineSwapEligible: !clothedOnly,
        ...(clothedOnly ? { clothedOnly } : {}),
        canaryKey: data.userId,
      });

      await this.recordUnlockedEngine(data.generationId, result.engine);
      await this.completeGeneration(data.generationId, result, startTime);
      return;
    }

    if (data.model === 'gpt-image-2' || data.model === 'gpt-image-2-5') {
      let imageUrls: string[] | undefined;
      if (data.hasInputImages) {
        const inputImages = await this.prisma.generationInputImage.findMany({
          where: { generationId: data.generationId },
          orderBy: { order: 'asc' },
        });
        imageUrls = inputImages
          .map((img) => img.url)
          .filter((url): url is string => !!url);
      }

      try {
        const result = await this.gptImageProvider.generateImage({
          id: data.generationId,
          prompt: data.prompt,
          resolution: data.resolution,
          aspectRatio: data.aspectRatio,
          imageUrls,
          family: data.model,
        });
        await this.completeGeneration(data.generationId, result, startTime);
      } catch (error) {
        if (this.isSafetyRelatedError(error)) {
          // alvo 'uncensored': o desvio abaixo é o Unlocked sem censura (fallbackToSeedream), com as fotos da geração
          await this.assertSafetyFallbackAllowed(data.generationId, error, {
            model: data.model,
            target: 'uncensored',
            userMedia: data.hasInputImages,
          });
          const result = await this.fallbackToSeedream(
            data.generationId,
            data.prompt,
            data.aspectRatio,
            error,
            `processImage:${data.model}`,
          );
          await this.completeGeneration(data.generationId, result, startTime);
          return;
        }
        throw error;
      }
      return;
    }

    if (data.model === 'seedream-5-lite') {
      await this.processSeedreamLite(data, startTime, 'processImage');
      return;
    }

    if (data.model === 'deepdeep') {
      // Undress agora roda no Seedream (WaveSpeed, image-to-image) com prompt
      // explícito. Sempre precisa de imagem de input.
      const inputImages = await this.prisma.generationInputImage.findMany({
        where: { generationId: data.generationId },
        orderBy: { order: 'asc' },
      });
      const imageUrls = inputImages
        .map((img) => img.url)
        .filter((url): url is string => !!url);

      const result = await this.seedreamProvider.generateImage({
        id: data.generationId,
        prompt: UNDRESS_PROMPT,
        resolution: data.resolution,
        // Undress: saída sempre casa com a foto de entrada (match_input_image).
        // Ignora o aspect_ratio do request (o front manda 1:1 por default).
        aspectRatio: undefined,
        imageUrls,
        skipSafetyWrapper: true,
        modelUsedTag: 'deepdeep',
      });

      await this.completeGeneration(data.generationId, result, startTime);
      return;
    }

    const images = data.hasInputImages
      ? await this.loadInputImagesAsBase64(data.generationId)
      : undefined;

    try {
      const result = await this.theaimodelabProvider.generateImage({
        id: data.generationId,
        prompt: data.prompt,
        model: data.model,
        resolution: data.resolution,
        aspectRatio: data.aspectRatio,
        mimeType: data.mimeType,
        images,
      });

      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      if (this.isSafetyRelatedError(error)) {
        // alvo 'uncensored': o desvio abaixo é o Unlocked sem censura (fallbackToSeedream), com as fotos da geração
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: data.model,
          target: 'uncensored',
          userMedia: data.hasInputImages,
        });
        const result = await this.fallbackToSeedream(
          data.generationId,
          data.prompt,
          data.aspectRatio,
          error,
          'processImage:theaimodelab',
        );
        await this.completeGeneration(data.generationId, result, startTime);
        return;
      }
      throw error;
    }
  }

  private async processImageWithFallback(data: ImageJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[IMAGE_FALLBACK] ${data.generationId} model=${data.model} resolution=${data.resolution} aspectRatio=${data.aspectRatio} hasInputImages=${data.hasInputImages} prompt="${data.prompt}"`,
    );

    if (data.model === 'sem-censura') {
      let imageUrls: string[] | undefined;
      if (data.hasInputImages) {
        const inputImages = await this.prisma.generationInputImage.findMany({
          where: { generationId: data.generationId },
          orderBy: { order: 'asc' },
        });
        imageUrls = inputImages
          .map((img) => img.url)
          .filter((url): url is string => !!url);
      }

      const clothedOnly = await this.mustStayClothed(data.generationId);
      const result = await this.seedreamProvider.generateImage({
        id: data.generationId,
        prompt: data.prompt,
        resolution: data.resolution,
        aspectRatio: data.aspectRatio,
        imageUrls: this.takeOwnCopies(data.generationId, imageUrls),
        // "Unlocked" (sem-censura) é o modelo sem censura; só o pedido
        // com `clothed_only` sai vestido.
        skipSafetyWrapper: !clothedOnly,
        // motor do Unlocked (UNLOCKED_ENGINE): canário estável por usuário
        engineSwapEligible: !clothedOnly,
        ...(clothedOnly ? { clothedOnly } : {}),
        canaryKey: data.userId,
      });

      await this.recordUnlockedEngine(data.generationId, result.engine);
      await this.completeGeneration(data.generationId, result, startTime);
      return;
    }

    if (data.model === 'gpt-image-2' || data.model === 'gpt-image-2-5') {
      let imageUrls: string[] | undefined;
      if (data.hasInputImages) {
        const inputImages = await this.prisma.generationInputImage.findMany({
          where: { generationId: data.generationId },
          orderBy: { order: 'asc' },
        });
        imageUrls = inputImages
          .map((img) => img.url)
          .filter((url): url is string => !!url);
      }

      try {
        const result = await this.gptImageProvider.generateImage({
          id: data.generationId,
          prompt: data.prompt,
          resolution: data.resolution,
          aspectRatio: data.aspectRatio,
          imageUrls,
          family: data.model,
        });
        await this.completeGeneration(data.generationId, result, startTime);
      } catch (error) {
        if (this.isSafetyRelatedError(error)) {
          // alvo 'uncensored': o desvio abaixo é o Unlocked sem censura (fallbackToSeedream), com as fotos da geração
          await this.assertSafetyFallbackAllowed(data.generationId, error, {
            model: data.model,
            target: 'uncensored',
            userMedia: data.hasInputImages,
          });
          const result = await this.fallbackToSeedream(
            data.generationId,
            data.prompt,
            data.aspectRatio,
            error,
            `processImageWithFallback:${data.model}`,
          );
          await this.completeGeneration(data.generationId, result, startTime);
          return;
        }
        throw error;
      }
      return;
    }

    // Sem este desvio o Seedream Lite caía no provider Gemini (modelo
    // desconhecido) e terminava silenciosamente no Nano Banana 2.
    if (data.model === 'seedream-5-lite') {
      await this.processSeedreamLite(data, startTime, 'processImageWithFallback');
      return;
    }

    if (data.model === 'deepdeep') {
      // Undress agora roda no Seedream (WaveSpeed, image-to-image) com prompt
      // explícito. Sempre precisa de imagem de input.
      const inputImages = await this.prisma.generationInputImage.findMany({
        where: { generationId: data.generationId },
        orderBy: { order: 'asc' },
      });
      const imageUrls = inputImages
        .map((img) => img.url)
        .filter((url): url is string => !!url);

      const result = await this.seedreamProvider.generateImage({
        id: data.generationId,
        prompt: UNDRESS_PROMPT,
        resolution: data.resolution,
        // Undress: saída sempre casa com a foto de entrada (match_input_image).
        // Ignora o aspect_ratio do request (o front manda 1:1 por default).
        aspectRatio: undefined,
        imageUrls,
        skipSafetyWrapper: true,
        modelUsedTag: 'deepdeep',
      });

      await this.completeGeneration(data.generationId, result, startTime);
      return;
    }

    const images = data.hasInputImages
      ? await this.loadInputImagesAsBase64(data.generationId)
      : undefined;

    try {
      const result = await this.theaimodelabProvider.generateImage({
        id: data.generationId,
        prompt: data.prompt,
        model: data.model,
        resolution: data.resolution,
        aspectRatio: data.aspectRatio,
        mimeType: data.mimeType,
        images,
      });

      await this.completeGeneration(
        data.generationId,
        result,
        startTime,
        'theaimodelab',
      );
    } catch (theaimodelabError) {
      if (this.isSafetyRelatedError(theaimodelabError)) {
        // alvo 'uncensored': o desvio abaixo é o Unlocked sem censura (fallbackToSeedream), com as fotos da geração
        await this.assertSafetyFallbackAllowed(data.generationId, theaimodelabError, {
          model: data.model,
          target: 'uncensored',
          userMedia: data.hasInputImages,
        });
        const result = await this.fallbackToSeedream(
          data.generationId,
          data.prompt,
          data.aspectRatio,
          theaimodelabError,
          'processImageWithFallback:theaimodelab',
        );
        await this.completeGeneration(data.generationId, result, startTime);
        return;
      }

      this.logger.warn(
        `The AI Model Lab failed for ${data.generationId}, falling back to Nano Banana: ${(theaimodelabError as Error).message}`,
      );

      // Check if CRON already marked this generation as FAILED — skip KIE to avoid paying for nothing
      const preCheck = await this.prisma.generation.findUnique({
        where: { id: data.generationId },
        select: { status: true },
      });
      if (
        preCheck?.status === GenerationStatus.FAILED ||
        preCheck?.status === GenerationStatus.COMPLETED
      ) {
        this.logger.warn(
          `Generation ${data.generationId} already ${preCheck.status} before Nano Banana fallback — aborting to save KIE costs`,
        );
        return;
      }

      const inputImages = await this.prisma.generationInputImage.findMany({
        where: { generationId: data.generationId },
      });
      const imageUrls = inputImages
        .map((img) => img.url)
        .filter(Boolean) as string[];

      const nanaBananaModel = mapGeminiToNanoBanana(data.model);
      try {
        const result = await this.nanoBananaProvider.generateImage({
          id: data.generationId,
          model: nanaBananaModel,
          prompt: data.prompt,
          resolution: data.resolution,
          aspectRatio: data.aspectRatio,
          outputFormat: data.mimeType === 'image/jpeg' ? 'jpg' : 'png',
          imageUrls: imageUrls.length ? imageUrls : undefined,
        });

        await this.completeGeneration(
          data.generationId,
          result,
          startTime,
          nanaBananaModel,
        );
      } catch (nanoBananaError) {
        if (this.isSafetyRelatedError(nanoBananaError)) {
          // alvo 'uncensored': o desvio abaixo é o Unlocked sem censura (fallbackToSeedream), com as fotos da geração
          await this.assertSafetyFallbackAllowed(data.generationId, nanoBananaError, {
            model: nanaBananaModel,
            target: 'uncensored',
            userMedia: data.hasInputImages,
          });
          const result = await this.fallbackToSeedream(
            data.generationId,
            data.prompt,
            data.aspectRatio,
            nanoBananaError,
            'processImageWithFallback:nano-banana',
          );
          await this.completeGeneration(data.generationId, result, startTime);
          return;
        }
        throw nanoBananaError;
      }
    }
  }

  private async processSeedreamLite(
    data: ImageJobData,
    startTime: number,
    context: string,
  ): Promise<void> {
    let imageUrls: string[] | undefined;
    if (data.hasInputImages) {
      const inputImages = await this.prisma.generationInputImage.findMany({
        where: { generationId: data.generationId },
        orderBy: { order: 'asc' },
      });
      imageUrls = inputImages
        .map((img) => img.url)
        .filter((url): url is string => !!url);
    }

    const clothedOnly = await this.asksClothedOnly(data.generationId);
    try {
      const result = await this.seedreamLiteProvider.generateImage({
        id: data.generationId,
        prompt: data.prompt,
        resolution: data.resolution,
        aspectRatio: data.aspectRatio,
        imageUrls,
        ...(clothedOnly ? { clothedOnly } : {}),
      });
      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      // Bloqueio de conteúdo vai direto pro Unlocked, como os demais modelos.
      if (this.isSafetyRelatedError(error)) {
        // alvo 'uncensored': o desvio abaixo é o Unlocked sem censura (fallbackToSeedream), com as fotos da geração
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: 'seedream-5-lite',
          target: 'uncensored',
          userMedia: data.hasInputImages,
        });
        const result = await this.fallbackToSeedream(
          data.generationId,
          data.prompt,
          data.aspectRatio,
          error,
          `${context}:seedream-5-lite`,
        );
        await this.completeGeneration(data.generationId, result, startTime);
        return;
      }
      throw error;
    }
  }

  private async processNanoBanana(data: ImageNanoBananaJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[NANO_BANANA] ${data.generationId} model=${data.model} resolution=${data.resolution} aspectRatio=${data.aspectRatio} outputFormat=${data.outputFormat} googleSearch=${data.googleSearch} imageUrls=${data.imageUrls?.length ?? 0} prompt="${data.prompt}"`,
    );

    try {
      const result = await this.nanoBananaProvider.generateImage({
        id: data.generationId,
        model: data.model,
        prompt: data.prompt,
        resolution: data.resolution,
        aspectRatio: data.aspectRatio,
        outputFormat: data.outputFormat,
        googleSearch: data.googleSearch,
        imageUrls: data.imageUrls,
      });

      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      if (this.isSafetyRelatedError(error)) {
        // alvo 'uncensored': o desvio abaixo é o Unlocked sem censura (fallbackToSeedream), com as fotos da geração
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: data.model,
          target: 'uncensored',
          userMedia: !!data.imageUrls?.length,
        });
        const result = await this.fallbackToSeedream(
          data.generationId,
          data.prompt,
          data.aspectRatio,
          error,
          'processNanoBanana',
        );
        await this.completeGeneration(data.generationId, result, startTime);
        return;
      }
      throw error;
    }
  }

  private async processTextToVideo(data: TextToVideoJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[TEXT_TO_VIDEO] ${data.generationId} model=${data.model} resolution=${data.resolution} duration=${data.durationSeconds}s aspectRatio=${data.aspectRatio} audio=${data.generateAudio} samples=${data.sampleCount} prompt="${data.prompt}"`,
    );

    const buildInput = (prompt: string) => ({
      id: data.generationId,
      prompt,
      model: data.model,
      resolution: data.resolution,
      durationSeconds: data.durationSeconds,
      aspectRatio: data.aspectRatio,
      generateAudio: data.generateAudio,
      sampleCount: data.sampleCount,
      negativePrompt: data.negativePrompt,
    });

    try {
      const result = await this.theaimodelabProvider.generateTextToVideo(
        buildInput(data.prompt),
      );
      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      if (this.isSafetyRelatedError(error)) {
        // alvo 'same_provider': nova tentativa com o prompt reescrito no MESMO provedor com filtro (só menor para)
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: data.model,
          target: 'same_provider',
        });
        const retryResult = await this.retryWithRefinedPrompt(
          data.generationId,
          data.prompt,
          (refined) => this.theaimodelabProvider.generateTextToVideo(buildInput(refined)),
          error,
        );
        if (retryResult) {
          await this.completeGeneration(data.generationId, retryResult, startTime);
          return;
        }
      }
      throw error;
    }
  }

  private async processImageToVideo(data: ImageToVideoJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[IMAGE_TO_VIDEO] ${data.generationId} model=${data.resolvedModel} resolution=${data.resolution} duration=${data.durationSeconds}s aspectRatio=${data.aspectRatio} audio=${data.generateAudio} samples=${data.sampleCount} prompt="${data.prompt}"`,
    );

    const inputImages = await this.prisma.generationInputImage.findMany({
      where: { generationId: data.generationId },
      orderBy: { order: 'asc' },
    });

    const firstFrameImg = inputImages.find(
      (img) => img.role === GenerationImageRole.FIRST_FRAME,
    );
    const lastFrameImg = inputImages.find(
      (img) => img.role === GenerationImageRole.LAST_FRAME,
    );

    if (!firstFrameImg?.url) {
      throw new Error('First frame image not found for image-to-video');
    }

    const firstFrameBase64 = await this.downloadToBase64(firstFrameImg.url);
    const lastFrameBase64 = lastFrameImg?.url
      ? await this.downloadToBase64(lastFrameImg.url)
      : undefined;

    const buildInput = (prompt: string) => ({
      id: data.generationId,
      prompt,
      model: data.resolvedModel,
      resolution: data.resolution,
      durationSeconds: data.durationSeconds,
      aspectRatio: data.aspectRatio,
      generateAudio: data.generateAudio,
      sampleCount: data.sampleCount,
      negativePrompt: data.negativePrompt,
      firstFrame: firstFrameBase64,
      firstFrameMimeType: firstFrameImg.mimeType ?? 'image/jpeg',
      lastFrame: lastFrameBase64,
      lastFrameMimeType: lastFrameImg?.mimeType ?? undefined,
    });

    try {
      const result = await this.theaimodelabProvider.generateImageToVideo(
        buildInput(data.prompt),
      );
      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      if (this.isSafetyRelatedError(error)) {
        // alvo 'same_provider': nova tentativa com o prompt reescrito no MESMO provedor com filtro (só menor para).
        // O primeiro frame é foto do usuário, mas ela já está neste provedor: refazer aqui não a leva a lugar novo.
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: data.resolvedModel,
          target: 'same_provider',
        });
        const retryResult = await this.retryWithRefinedPrompt(
          data.generationId,
          data.prompt,
          (refined) => this.theaimodelabProvider.generateImageToVideo(buildInput(refined)),
          error,
        );
        if (retryResult) {
          await this.completeGeneration(data.generationId, retryResult, startTime);
          return;
        }
      }
      throw error;
    }
  }

  private async processReferenceVideo(
    data: ReferenceVideoJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[REFERENCE_VIDEO] ${data.generationId} model=${data.resolvedModel} resolution=${data.resolution} duration=${data.durationSeconds}s aspectRatio=${data.aspectRatio} audio=${data.generateAudio} samples=${data.sampleCount} prompt="${data.prompt}"`,
    );

    const inputImages = await this.prisma.generationInputImage.findMany({
      where: {
        generationId: data.generationId,
        role: GenerationImageRole.REFERENCE,
      },
      orderBy: { order: 'asc' },
    });

    const referenceImages = await Promise.all(
      inputImages.map(async (img) => ({
        base64: img.url ? await this.downloadToBase64(img.url) : '',
        mimeType: img.mimeType ?? 'image/jpeg',
        referenceType: (img.referenceType ?? 'asset') as 'asset' | 'style',
      })),
    );

    const buildInput = (prompt: string) => ({
      id: data.generationId,
      prompt,
      model: data.resolvedModel,
      resolution: data.resolution,
      durationSeconds: data.durationSeconds,
      aspectRatio: data.aspectRatio,
      generateAudio: data.generateAudio,
      sampleCount: data.sampleCount,
      negativePrompt: data.negativePrompt,
      referenceImages,
    });

    try {
      const result = await this.theaimodelabProvider.generateVideoWithReferences(
        buildInput(data.prompt),
      );
      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      if (this.isSafetyRelatedError(error)) {
        // alvo 'same_provider': nova tentativa com o prompt reescrito no MESMO provedor com filtro (só menor para)
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: data.resolvedModel,
          target: 'same_provider',
        });
        const retryResult = await this.retryWithRefinedPrompt(
          data.generationId,
          data.prompt,
          (refined) =>
            this.theaimodelabProvider.generateVideoWithReferences(buildInput(refined)),
          error,
        );
        if (retryResult) {
          await this.completeGeneration(data.generationId, retryResult, startTime);
          return;
        }
      }
      throw error;
    }
  }

  private async processMotionControl(
    data: MotionControlJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[MOTION_CONTROL] ${data.generationId} engine=${data.engine ?? 'kling'} resolution=${data.resolution} videoUrl=${data.videoUrl} imageUrl=${data.imageUrl}`,
    );

    // Reserva do desvio (motionControlReserve): troca de pessoa SÓ na kie, sem cair na WaveSpeed (proíbe explícito)
    if (data.providerLock === 'kie') {
      if (data.engine !== 'wan-replace') {
        throw new Error(
          `[MOTION_CONTROL] ${data.generationId}: trava kie só vale para a troca de pessoa (engine=${data.engine ?? 'kling'})`,
        );
      }
      const reserveResult = await this.wanProvider.generateWanAnimateReplace({
        id: data.generationId,
        videoUrl: data.videoUrl,
        imageUrl: data.imageUrl,
        resolution: data.resolution === '480p' ? '480p' : '720p',
        resume: await this.providerTaskResume(data.generationId, 'kie'),
      });
      await this.completeGeneration(data.generationId, reserveResult, startTime);
      return;
    }

    // Troca só do rosto (head-swap): cabeça + passe de rosto na WaveSpeed; roupa, corpo, cenário e som do vídeo ficam.
    // A nova tentativa da fila retoma as previsões guardadas em vez de pagar de novo. A WaveSpeed recusou a cabeça de
    // vez (conteúdo, rosto não achado) = a troca de pessoa SÓ na kie, como no desvio (foto da cliente nunca vai a outro
    // modelo da WaveSpeed, TKT-265/310). Recusa por menor não desvia; dúvida (rede, tempo) sobe e a fila retoma.
    if (data.engine === 'head-swap') {
      const stored = await this.storedProviderTasks(data.generationId);
      // tarefa da kie guardada = uma tentativa anterior já desviou para a troca de pessoa: retoma ela, sem voltar à
      // WaveSpeed (um 2º julgamento da cabeça podia pagar o passe de rosto e entregar o rosto colado)
      const detourDecided = !!stored.kie;
      // conferir a cabeça só antes de o passe de rosto existir e só quando o desvio cabe na kie: sem a kie, a cabeça
      // colada é entregue como antes (melhor que falhar com a cabeça já paga)
      const checkHeadOutput =
        !stored.face && this.headSwapOutputCheckEnabled() && fitsWanAnimateKie(data.videoBytes, data.imageBytes)
          ? (headUrl: string) => this.checkHeadSwapOutput(data.generationId, data.videoUrl, headUrl)
          : undefined;
      if (!detourDecided) {
        try {
          const headSwapResult = await this.wavespeedVideoProvider.generateHeadSwap({
            id: data.generationId,
            videoUrl: data.videoUrl,
            imageUrl: data.imageUrl,
            resolution: data.resolution === '480p' ? '480p' : '720p',
            resume: {
              headPredictionId: stored.head ?? null,
              facePredictionId: stored.face ?? null,
              onPredictionCreated: (stage, predictionId) => this.saveProviderTask(data.generationId, stage, predictionId),
            },
            checkHeadOutput,
          });
          await this.completeGeneration(data.generationId, headSwapResult, startTime);
          return;
        } catch (headSwapError) {
          if (!(headSwapError instanceof HeadSwapRefusedError) || !fitsWanAnimateKie(data.videoBytes, data.imageBytes)) {
            throw headSwapError;
          }
          const current = await this.prisma.generation.findUnique({
            where: { id: data.generationId },
            select: { status: true },
          });
          if (current?.status === GenerationStatus.FAILED || current?.status === GenerationStatus.COMPLETED) return;
          this.logger.warn(
            `[MOTION_CONTROL] ${data.generationId} troca só do rosto recusada, segue na troca de pessoa da kie: ${headSwapError.detail}`,
          );
        }
      }
      const personSwapResult = await this.wanProvider.generateWanAnimateReplace({
        id: data.generationId,
        videoUrl: data.videoUrl,
        imageUrl: data.imageUrl,
        resolution: data.resolution === '480p' ? '480p' : '720p',
        resume: await this.providerTaskResume(data.generationId, 'kie'),
      });
      await this.completeGeneration(data.generationId, personSwapResult, startTime);
      return;
    }

    // Wan 3.0 por referência: a cena do vídeo gerada de novo com a pessoa da foto, em 9:16 (celular).
    // Com `WAN3_REFERENCE_PROVIDER=kie` roda na kie primeiro (20% mais barata, tolera 18+); a kie recusou a tarefa ou
    // declarou falha = a mesma geração na WaveSpeed. Tarefa criada sem resposta clara não repete (pagaria 2 vezes).
    if (data.engine === 'wan3-reference') {
      const seconds = data.durationSeconds ?? 5;
      const wan3BasePrompt =
        data.prompt ??
        'Image 1 is the woman: keep her exact face, hair, skin tone and body. Recreate Video 1 shot for shot with her as the only person: the same motion, timing, camera, framing, background and lighting.';
      // a voz ("Audio 1") só vai à kie; a WaveSpeed recebe só a frase que ela fala
      const wan3Voice = !!data.voiceAudioUrl;
      const wan3Input = {
        id: data.generationId,
        prompt: wan3VoicePrompt(wan3BasePrompt, { voice: false, speechText: data.speechText }),
        imageUrls: [data.imageUrl, ...(data.extraImageUrls ?? [])],
        videoUrls: [data.videoUrl],
        resolution: (data.resolution === '480p' ? '480p' : data.resolution === '1080p' ? '1080p' : '720p') as
          | '480p'
          | '720p'
          | '1080p',
        aspectRatio: '9:16' as const,
        durationSeconds: Math.min(15, Math.max(2, Math.ceil(seconds))),
      };
      if (
        wan3ReferenceOnKie(this.configService.get<string>('WAN3_REFERENCE_PROVIDER')) &&
        fitsWan3ReferenceKie(data.videoBytes, data.imageBytes)
      ) {
        try {
          const kieResult = await this.wanProvider.generateWan3ReferenceKie({
            ...wan3Input,
            prompt: wan3VoicePrompt(wan3BasePrompt, { voice: wan3Voice, speechText: data.speechText }),
            ...(wan3Voice ? { audioUrls: [data.voiceAudioUrl!] } : {}),
          });
          await this.completeGeneration(data.generationId, kieResult, startTime);
          return;
        } catch (kieError) {
          if (!(kieError instanceof Wan3KieError) || kieError.stage === 'unknown') throw kieError;
          const current = await this.prisma.generation.findUnique({
            where: { id: data.generationId },
            select: { status: true },
          });
          if (current?.status === GenerationStatus.FAILED || current?.status === GenerationStatus.COMPLETED) return;
          // com a voz da cliente não há reserva: a WaveSpeed não recebe voz e ela pagaria por um vídeo com outra voz.
          // Falha normal: a fila tenta a kie de novo e, esgotadas as tentativas, estorna os créditos.
          if (wan3Voice) throw wan3VoiceUnavailable(kieError.message);
          this.logger.warn(`[MOTION_CONTROL] ${data.generationId} Wan 3.0 kie falhou, indo à WaveSpeed: ${kieError.message}`);
        }
      }
      // kie desligada ou arquivo grande na hora de processar (o pedido já barra os dois com 400): sem voz não entrega
      if (wan3Voice) throw wan3VoiceUnavailable('kie indisponível para este arquivo');
      const wan3Result = await this.wavespeedVideoProvider.generateWan3Reference(wan3Input);
      await this.completeGeneration(data.generationId, wan3Result, startTime);
      return;
    }

    // Troca de pessoa na kie primeiro (TKT-245: 22% mais barata), só com o interruptor e arquivos de até 10 MB.
    // A kie recusou a tarefa ou declarou falha = a mesma troca na WaveSpeed logo abaixo (a cliente não vê a diferença).
    // Tarefa criada sem resposta clara (tempo esgotado, rede, download) NÃO vai à WaveSpeed: pagaria 2 vezes (e mandaria
    // a cena à WaveSpeed, que proíbe explícito). A fila tenta de novo e retoma a MESMA tarefa pelo id guardado.
    if (
      data.engine === 'wan-replace' &&
      wanAnimateOnKie(this.configService.get<string>('WAN_ANIMATE_PROVIDER')) &&
      fitsWanAnimateKie(data.videoBytes, data.imageBytes)
    ) {
      try {
        const kieResult = await this.wanProvider.generateWanAnimateReplace({
          id: data.generationId,
          videoUrl: data.videoUrl,
          imageUrl: data.imageUrl,
          resolution: data.resolution === '480p' ? '480p' : '720p',
          resume: await this.providerTaskResume(data.generationId, 'kie'),
        });
        await this.completeGeneration(data.generationId, kieResult, startTime);
        return;
      } catch (kieError) {
        if (!(kieError instanceof Wan3KieError) || kieError.stage === 'unknown') throw kieError;
        const current = await this.prisma.generation.findUnique({
          where: { id: data.generationId },
          select: { status: true },
        });
        if (current?.status === GenerationStatus.FAILED || current?.status === GenerationStatus.COMPLETED) return;
        this.logger.warn(
          `[MOTION_CONTROL] ${data.generationId} kie falhou, indo à WaveSpeed: ${(kieError as Error).message}`,
        );
      }
    }

    // Wan 2.2 Animate (WaveSpeed): troca de pessoa no vídeo ou movimento da foto
    if (data.engine === 'wan-replace' || data.engine === 'wan-animate') {
      const wanResult = await this.wavespeedVideoProvider.generateWanAnimate({
        id: data.generationId,
        videoUrl: data.videoUrl,
        imageUrl: data.imageUrl,
        mode: data.engine === 'wan-replace' ? 'replace' : 'animate',
        resolution: data.resolution === '480p' ? '480p' : '720p',
        prompt: data.prompt ?? undefined,
      });
      await this.completeGeneration(data.generationId, wanResult, startTime);
      return;
    }

    const result = await this.wanProvider.generateAnimateReplace({
      id: data.generationId,
      videoUrl: data.videoUrl,
      imageUrl: data.imageUrl,
      resolution: data.resolution,
    });

    await this.completeGeneration(data.generationId, result, startTime);
  }

  /** `HEAD_SWAP_OUTPUT_CHECK=off` desliga a conferência da cabeça sem deploy. */
  private headSwapOutputCheckEnabled(): boolean {
    return this.configService.get<string>('HEAD_SWAP_OUTPUT_CHECK', 'on') !== 'off';
  }

  /**
   * Rosto colado em retângulo ou vídeo que não mudou = motivo da recusa (a troca segue na kie, sem cobrar de novo).
   * Só números de quadros em cinza; nada é guardado (head-swap-check.util.ts).
   */
  private async checkHeadSwapOutput(generationId: string, sourceUrl: string, headUrl: string): Promise<string | null> {
    const check = await inspectHeadSwapOutput(sourceUrl, headUrl);
    const numbers = `vertical=${check.vertical?.toFixed(3)} horizontal=${check.horizontal?.toFixed(3)} mudou=${check.changed?.toFixed(4)} pares=${check.pairs}`;
    this.logger.log(`[HEAD_SWAP] gen=${generationId} conferência da cabeça: ${check.verdict} ${numbers}`);
    if (check.verdict === 'pasted') return `rosto colado em retângulo (${numbers})`;
    if (check.verdict === 'unchanged') return `o vídeo quase não mudou, rosto não achado (${numbers})`;
    return null;
  }

  /**
   * Ids de tarefas já criadas no provedor para esta geração (`parameters.provider_tasks`). Leitura que falha mesmo
   * repetida sobe o erro (TKT-557): tratar como "nenhuma tarefa" criaria outra e pagaria o provedor 2 vezes.
   */
  private async storedProviderTasks(generationId: string): Promise<Partial<Record<ProviderTaskKey, string>>> {
    const row = await this.retryProviderTaskDb(() =>
      this.prisma.generation.findUnique({
        where: { id: generationId },
        select: { parameters: true },
      }),
    );
    return providerTasksOf(row?.parameters);
  }

  /** Repete uma leitura ou gravação do id da tarefa quando o banco oscila; a última falha sobe para quem chamou. */
  private async retryProviderTaskDb<T>(operation: () => Promise<T>): Promise<T> {
    for (const delayMs of PROVIDER_TASK_DB_RETRY_DELAYS_MS) {
      try {
        return await operation();
      } catch (error) {
        this.logger.warn(`[PROVIDER_TASK] banco oscilou, repito em ${delayMs} ms: ${(error as Error).message}`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    return operation();
  }

  /**
   * Guarda o id da tarefa logo depois de o provedor aceitar, antes de esperar o resultado: se o job cair no meio, a
   * nova tentativa retoma a mesma tarefa. Falha ao guardar, mesmo repetida, não derruba a geração: a tarefa já está paga.
   */
  private async saveProviderTask(generationId: string, key: ProviderTaskKey, taskId: string): Promise<void> {
    try {
      await this.retryProviderTaskDb(async () => {
        const row = await this.prisma.generation.findUnique({
          where: { id: generationId },
          select: { parameters: true },
        });
        await this.prisma.generation.update({
          where: { id: generationId },
          data: { parameters: withProviderTask(row?.parameters, key, taskId) as Prisma.InputJsonValue },
        });
      });
    } catch (error) {
      this.logger.warn(`[PROVIDER_TASK] ${generationId} não guardei a tarefa ${key}=${taskId}: ${(error as Error).message}`);
    }
  }

  /** Retomada de uma tarefa da kie: o id guardado (se houver) e como guardar o próximo. */
  private async providerTaskResume(
    generationId: string,
    key: ProviderTaskKey,
  ): Promise<{ taskId: string | null; onTaskCreated: (taskId: string) => Promise<void> }> {
    const stored = await this.storedProviderTasks(generationId);
    return {
      taskId: stored[key] ?? null,
      onTaskCreated: (taskId) => this.saveProviderTask(generationId, key, taskId),
    };
  }

  private async processVirtualTryOn(data: VirtualTryOnJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[VIRTUAL_TRY_ON] ${data.generationId} model=${data.model} resolution=${data.resolution} aspectRatio=${data.aspectRatio}`,
    );

    const images = await this.loadInputImagesAsBase64(data.generationId);

    try {
      const result = await this.theaimodelabProvider.generateImage({
        id: data.generationId,
        prompt: data.prompt,
        model: data.model,
        resolution: data.resolution,
        aspectRatio: data.aspectRatio,
        mimeType: data.mimeType,
        images,
      });

      await this.completeGeneration(
        data.generationId,
        result,
        startTime,
        'theaimodelab',
      );
    } catch (theaimodelabError) {
      if (this.isSafetyRelatedError(theaimodelabError)) {
        // try-on sempre leva a foto da pessoa e a da roupa
        // alvo 'uncensored': o desvio abaixo é o Unlocked sem censura (fallbackToSeedream), com as fotos da geração
        await this.assertSafetyFallbackAllowed(data.generationId, theaimodelabError, {
          model: data.model,
          target: 'uncensored',
          userMedia: true,
        });
        const result = await this.fallbackToSeedream(
          data.generationId,
          data.prompt,
          data.aspectRatio,
          theaimodelabError,
          'processVirtualTryOn:theaimodelab',
        );
        await this.completeGeneration(data.generationId, result, startTime);
        return;
      }

      this.logger.warn(
        `The AI Model Lab failed for virtual try-on ${data.generationId}, falling back to Nano Banana: ${(theaimodelabError as Error).message}`,
      );

      const preCheck = await this.prisma.generation.findUnique({
        where: { id: data.generationId },
        select: { status: true },
      });
      if (
        preCheck?.status === GenerationStatus.FAILED ||
        preCheck?.status === GenerationStatus.COMPLETED
      ) {
        this.logger.warn(
          `Generation ${data.generationId} already ${preCheck.status} before Nano Banana fallback — aborting to save KIE costs`,
        );
        return;
      }

      const inputImages = await this.prisma.generationInputImage.findMany({
        where: { generationId: data.generationId },
        orderBy: { order: 'asc' },
      });
      const imageUrls = inputImages
        .map((img) => img.url)
        .filter(Boolean) as string[];

      const nanoBananaModel = mapGeminiToNanoBanana(data.model);
      try {
        const result = await this.nanoBananaProvider.generateImage({
          id: data.generationId,
          model: nanoBananaModel,
          prompt: data.prompt,
          resolution: data.resolution,
          aspectRatio: data.aspectRatio,
          outputFormat: data.mimeType === 'image/jpeg' ? 'jpg' : 'png',
          imageUrls: imageUrls.length ? imageUrls : undefined,
        });

        await this.completeGeneration(
          data.generationId,
          result,
          startTime,
          nanoBananaModel,
        );
      } catch (nanoBananaError) {
        if (this.isSafetyRelatedError(nanoBananaError)) {
          // alvo 'uncensored': o desvio abaixo é o Unlocked sem censura (fallbackToSeedream), com as fotos da geração
          await this.assertSafetyFallbackAllowed(data.generationId, nanoBananaError, {
            model: nanoBananaModel,
            target: 'uncensored',
            userMedia: true,
          });
          const result = await this.fallbackToSeedream(
            data.generationId,
            data.prompt,
            data.aspectRatio,
            nanoBananaError,
            'processVirtualTryOn:nano-banana',
          );
          await this.completeGeneration(data.generationId, result, startTime);
          return;
        }
        throw nanoBananaError;
      }
    }
  }

  private async processFaceSwap(data: FaceSwapJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[FACE_SWAP] ${data.generationId} resolution=${data.resolution} nsfw=${data.nsfw ?? false} sourceImage=${data.sourceImageUrl} targetImage=${data.targetImageUrl}`,
    );

    // Unlocked (NSFW): rota direto pelo Seedream sem censura. Não passa pelo
    // nano-banana-2 porque ele devolveria um resultado com roupa em vez de erro
    // — então o fallback de segurança nem dispararia.
    if (data.nsfw) {
      const resolutionMap: Record<string, Resolution> = {
        '1K': Resolution.RES_1K,
        '2K': Resolution.RES_2K,
        '4K': Resolution.RES_4K,
      };
      const clothedOnly = await this.mustStayClothed(data.generationId);
      const result = await this.seedreamProvider.generateImage({
        id: data.generationId,
        prompt: FACE_SWAP_SEEDREAM_PROMPT,
        resolution: resolutionMap[data.resolution] ?? Resolution.RES_2K,
        imageUrls: this.takeOwnCopies(data.generationId, [data.sourceImageUrl, data.targetImageUrl]),
        skipSafetyWrapper: !clothedOnly,
        ...(clothedOnly ? { clothedOnly } : {}),
      });
      await this.completeGeneration(data.generationId, result, startTime);
      return;
    }

    try {
      const result = await this.faceSwapProvider.generateFaceSwap({
        id: data.generationId,
        sourceImageUrl: data.sourceImageUrl,
        targetImageUrl: data.targetImageUrl,
        resolution: data.resolution,
      });

      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      if (this.isSafetyRelatedError(error)) {
        // troca de rosto sempre leva duas fotos do usuário (rosto e cena)
        // alvo 'uncensored': o desvio abaixo é o Unlocked sem censura (fallbackToSeedream), com as fotos da geração
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: 'face-swap',
          target: 'uncensored',
          userMedia: true,
        });
        const result = await this.fallbackToSeedream(
          data.generationId,
          FACE_SWAP_SEEDREAM_PROMPT,
          undefined,
          error,
          'processFaceSwap',
        );
        await this.completeGeneration(data.generationId, result, startTime);
        return;
      }
      throw error;
    }
  }

  // ─── Kie Veo process methods ────────────────────────────────

  private async processTextToVideoKie(data: TextToVideoKieJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[TEXT_TO_VIDEO_KIE] ${data.generationId} model=${data.model} resolution=${data.resolution} aspectRatio=${data.aspectRatio} audio=${data.generateAudio} prompt="${data.prompt}"`,
    );

    const result = await this.veoProvider.generateTextToVideo({
      id: data.generationId,
      prompt: data.prompt,
      model: data.model,
      resolution: data.resolution,
      aspectRatio: data.aspectRatio,
      generateAudio: data.generateAudio,
      seed: data.seed,
    });

    await this.completeGeneration(data.generationId, result, startTime);
  }

  private async processImageToVideoKie(data: ImageToVideoKieJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[IMAGE_TO_VIDEO_KIE] ${data.generationId} model=${data.model} resolution=${data.resolution} aspectRatio=${data.aspectRatio} audio=${data.generateAudio} imageUrls=${data.imageUrls.length} prompt="${data.prompt}"`,
    );

    const result = await this.veoProvider.generateImageToVideo({
      id: data.generationId,
      prompt: data.prompt,
      model: data.model,
      resolution: data.resolution,
      aspectRatio: data.aspectRatio,
      generateAudio: data.generateAudio,
      seed: data.seed,
      imageUrls: data.imageUrls,
    });

    await this.completeGeneration(data.generationId, result, startTime);
  }

  private async processReferenceToVideoKie(data: ReferenceToVideoKieJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[REFERENCE_TO_VIDEO_KIE] ${data.generationId} model=veo3_fast resolution=${data.resolution} aspectRatio=${data.aspectRatio} audio=${data.generateAudio} imageUrls=${data.imageUrls.length} prompt="${data.prompt}"`,
    );

    const result = await this.veoProvider.generateReferenceToVideo({
      id: data.generationId,
      prompt: data.prompt,
      model: 'veo3_fast',
      resolution: data.resolution,
      aspectRatio: data.aspectRatio,
      generateAudio: data.generateAudio,
      seed: data.seed,
      imageUrls: data.imageUrls,
    });

    await this.completeGeneration(data.generationId, result, startTime);
  }

  // ─── Grok Imagine process methods ───────────────────────────

  private async processImageToVideoGrok(
    data: ImageToVideoGrokJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[IMAGE_TO_VIDEO_GROK] ${data.generationId} resolution=${data.resolution} duration=${data.durationSeconds}s aspectRatio=${data.aspectRatio} mode=${data.mode ?? 'normal'} imageUrls=${data.imageUrls.length} prompt="${data.prompt ?? ''}"`,
    );

    const buildInput = (prompt: string | undefined) => ({
      id: data.generationId,
      prompt,
      imageUrls: data.imageUrls,
      resolution: data.resolution,
      durationSeconds: data.durationSeconds,
      aspectRatio: data.aspectRatio,
      mode: data.mode ?? 'normal',
    });

    try {
      const result = await this.grokImagineProvider.generateImageToVideo(
        buildInput(data.prompt),
      );
      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      // Se foi bloqueado por safety E tem prompt, tenta refinar e gerar de novo.
      if (this.isSafetyRelatedError(error) && data.prompt) {
        // alvo 'same_provider': nova tentativa com o prompt reescrito no MESMO provedor com filtro (só menor para)
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: 'grok-imagine',
          target: 'same_provider',
        });
        const retryResult = await this.retryWithRefinedPrompt(
          data.generationId,
          data.prompt,
          (refined) => this.grokImagineProvider.generateImageToVideo(buildInput(refined)),
          error,
        );
        if (retryResult) {
          await this.completeGeneration(data.generationId, retryResult, startTime);
          return;
        }
      }
      throw error;
    }
  }

  private async processTextToVideoGrok(
    data: TextToVideoGrokJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[TEXT_TO_VIDEO_GROK] ${data.generationId} resolution=${data.resolution} duration=${data.durationSeconds}s aspectRatio=${data.aspectRatio} mode=${data.mode ?? 'normal'} prompt="${data.prompt}"`,
    );

    const buildInput = (prompt: string) => ({
      id: data.generationId,
      prompt,
      resolution: data.resolution,
      durationSeconds: data.durationSeconds,
      aspectRatio: data.aspectRatio,
      mode: data.mode ?? 'normal',
    });

    try {
      const result = await this.grokImagineProvider.generateTextToVideo(
        buildInput(data.prompt),
      );
      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      if (this.isSafetyRelatedError(error)) {
        // alvo 'same_provider': nova tentativa com o prompt reescrito no MESMO provedor com filtro (só menor para)
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: 'grok-imagine',
          target: 'same_provider',
        });
        const retryResult = await this.retryWithRefinedPrompt(
          data.generationId,
          data.prompt,
          (refined) => this.grokImagineProvider.generateTextToVideo(buildInput(refined)),
          error,
        );
        if (retryResult) {
          await this.completeGeneration(data.generationId, retryResult, startTime);
          return;
        }
      }
      throw error;
    }
  }

  // ─── Gemini Omni Video ─────────────────────────────────────

  private async processOmniVideo(data: OmniVideoJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[OMNI_VIDEO] ${data.generationId} resolution=${data.resolution} duration=${data.durationSeconds}s aspectRatio=${data.aspectRatio} images=${data.imageUrls?.length ?? 0} videos=${data.videoList?.length ?? 0} hasVideo=${data.hasVideoInput} prompt="${data.prompt}"`,
    );

    const buildInput = (prompt: string) => ({
      id: data.generationId,
      prompt,
      imageUrls: data.imageUrls,
      videoList: data.videoList,
      resolution: data.resolution,
      durationSeconds: data.durationSeconds,
      aspectRatio: data.aspectRatio,
    });

    try {
      const result = await this.geminiOmniVideoProvider.generateOmniVideo(
        buildInput(data.prompt),
      );
      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      if (this.isSafetyRelatedError(error)) {
        // alvo 'same_provider': nova tentativa com o prompt reescrito no MESMO provedor com filtro (só menor para)
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: 'gemini-omni',
          target: 'same_provider',
        });
        const retryResult = await this.retryWithRefinedPrompt(
          data.generationId,
          data.prompt,
          (refined) => this.geminiOmniVideoProvider.generateOmniVideo(buildInput(refined)),
          error,
        );
        if (retryResult) {
          await this.completeGeneration(data.generationId, retryResult, startTime);
          return;
        }
      }
      throw error;
    }
  }

  // ─── Bytedance Seedance 2.0 / 2.5 ──────────────────────────

  private async processSeedanceVideo(data: SeedanceVideoJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[SEEDANCE_VIDEO] ${data.generationId} model=${data.modelId ?? 'bytedance/seedance-2'} resolution=${data.resolution} duration=${data.durationSeconds}s aspectRatio=${data.aspectRatio} refImages=${data.referenceImageUrls?.length ?? 0} refVideos=${data.referenceVideoUrls?.length ?? 0} refAudios=${data.referenceAudioUrls?.length ?? 0} firstFrame=${!!data.firstFrameUrl} lastFrame=${!!data.lastFrameUrl} audio=${data.generateAudio} prompt="${data.prompt}"`,
    );

    const buildInput = (prompt: string) => ({
      id: data.generationId,
      prompt,
      modelId: data.modelId,
      referenceImageUrls: data.referenceImageUrls,
      referenceVideoUrls: data.referenceVideoUrls,
      referenceAudioUrls: data.referenceAudioUrls,
      firstFrameUrl: data.firstFrameUrl,
      lastFrameUrl: data.lastFrameUrl,
      webSearch: data.webSearch,
      resolution: data.resolution,
      durationSeconds: data.durationSeconds,
      aspectRatio: data.aspectRatio,
      generateAudio: data.generateAudio,
    });

    try {
      const result = await this.bytedanceSeedanceProvider.generateVideo(buildInput(data.prompt));
      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      if (this.isSafetyRelatedError(error)) {
        // alvo 'same_provider': nova tentativa com o prompt reescrito no MESMO provedor com filtro (só menor para)
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: data.modelId ?? 'bytedance/seedance-2',
          target: 'same_provider',
        });
        const retryResult = await this.retryWithRefinedPrompt(
          data.generationId,
          data.prompt,
          (refined) => this.bytedanceSeedanceProvider.generateVideo(buildInput(refined)),
          error,
        );
        if (retryResult) {
          await this.completeGeneration(data.generationId, retryResult, startTime);
          return;
        }
      }
      throw error;
    }
  }

  // ─── Audio process methods ──────────────────────────────────

  // ─── Kling V3 Turbo — Image to Video ───────────────────────

  private async processKlingImageToVideo(
    data: KlingImageToVideoJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[KLING_IMAGE_TO_VIDEO] ${data.generationId} resolution=${data.resolution} duration=${data.durationSeconds}s imageUrls=${data.imageUrls.length} prompt="${data.prompt ?? ''}"`,
    );

    const buildInput = (prompt: string | undefined) => ({
      id: data.generationId,
      prompt,
      imageUrls: data.imageUrls,
      resolution: data.resolution,
      durationSeconds: data.durationSeconds,
      aspectRatio: data.aspectRatio,
      generateAudio: data.generateAudio,
    });

    try {
      const result = await this.klingProvider.generateImageToVideo(
        buildInput(data.prompt),
      );
      await this.completeGeneration(data.generationId, result, startTime);
    } catch (error) {
      if (this.isSafetyRelatedError(error) && data.prompt) {
        // alvo 'same_provider': nova tentativa com o prompt reescrito no MESMO provedor com filtro (só menor para)
        await this.assertSafetyFallbackAllowed(data.generationId, error, {
          model: 'kling-v3-turbo',
          target: 'same_provider',
        });
        const retryResult = await this.retryWithRefinedPrompt(
          data.generationId,
          data.prompt,
          (refined) => this.klingProvider.generateImageToVideo(buildInput(refined)),
          error,
        );
        if (retryResult) {
          await this.completeGeneration(data.generationId, retryResult, startTime);
          return;
        }
      }
      throw error;
    }
  }

  // ─── ComfyDeploy — WanImageToVideo (NSFW/legacy) ───────────

  private async processComfyDeployImageToVideo(
    data: ComfyDeployImageToVideoJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[COMFYDEPLOY_IMAGE_TO_VIDEO] ${data.generationId} resolution=${data.resolution} duration=${data.durationSeconds}s prompt="${data.prompt}"`,
    );

    const result = await this.comfyDeployProvider.generateImageToVideo({
      id: data.generationId,
      prompt: data.prompt,
      imageUrl: data.imageUrl,
      durationSeconds: data.durationSeconds,
    });
    await this.completeGeneration(data.generationId, result, startTime);
  }

  // ─── WaveSpeed — LTX 2.3 Spicy (image-to-video, NSFW) ───────

  private async processWavespeedImageToVideo(
    data: WavespeedImageToVideoJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[WAVESPEED_IMAGE_TO_VIDEO] ${data.generationId} resolution=${data.resolution} duration=${data.durationSeconds}s prompt="${data.prompt}"`,
    );

    // Resolução DB -> resolução aceita pelo LTX (480p/720p/1080p).
    const resMap: Record<string, WavespeedVideoResolution> = {
      RES_480P: '480p',
      RES_720P: '720p',
      RES_1080P: '1080p',
    };

    const result = await this.wavespeedVideoProvider.generateImageToVideo({
      id: data.generationId,
      prompt: data.prompt,
      imageUrl: data.imageUrl,
      durationSeconds: data.durationSeconds,
      resolution: resMap[data.resolution] ?? '480p',
      preset: data.preset,
    });
    await this.completeGeneration(data.generationId, result, startTime);
  }

  // ─── WaveSpeed — Seedance 2.0 Fast Spicy (image-to-video, NSFW) ───

  private async processWavespeedSeedanceImageToVideo(
    data: WavespeedSeedanceImageToVideoJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[WAVESPEED_SEEDANCE_IMAGE_TO_VIDEO] ${data.generationId} resolution=${data.resolution} duration=${data.durationSeconds}s audio=${data.generateAudio} prompt="${data.prompt}"`,
    );

    // Resolução DB -> resolução aceita pelo Seedance (480p/720p/1080p/4k).
    const resMap: Record<string, SeedanceVideoResolution> = {
      RES_480P: '480p',
      RES_720P: '720p',
      RES_1080P: '1080p',
      RES_4K: '4k',
    };

    const result = await this.wavespeedVideoProvider.generateSeedanceImageToVideo({
      id: data.generationId,
      prompt: data.prompt,
      imageUrl: data.imageUrl,
      durationSeconds: data.durationSeconds,
      resolution: resMap[data.resolution] ?? '720p',
      aspectRatio: data.aspectRatio as SeedanceAspectRatio | undefined,
      generateAudio: data.generateAudio,
    });
    await this.completeGeneration(data.generationId, result, startTime);
  }

  // ─── WaveSpeed — MiniMax H3 (text/image/reference to video) ───
  // Resolução DB -> string do WaveSpeed. RES_720P mapeia para '768p'
  // (canvas nativo do MiniMax H3); RES_480P -> '480p'.
  private static readonly MINIMAX_H3_RES_MAP: Record<
    string,
    MinimaxH3Resolution
  > = {
    RES_480P: '480p',
    RES_720P: '768p',
  };

  private async processMinimaxH3TextToVideo(
    data: MinimaxH3TextToVideoJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[MINIMAX_H3_TEXT_TO_VIDEO] ${data.generationId} resolution=${data.resolution} duration=${data.durationSeconds}s aspect=${data.aspectRatio ?? '16:9'} prompt="${data.prompt}"`,
    );

    const result = await this.wavespeedVideoProvider.generateMinimaxH3TextToVideo({
      id: data.generationId,
      prompt: data.prompt,
      durationSeconds: data.durationSeconds,
      resolution:
        GenerationProcessor.MINIMAX_H3_RES_MAP[data.resolution] ?? '480p',
      aspectRatio: data.aspectRatio as MinimaxH3AspectRatio | undefined,
      providerLock: data.providerLock,
    });
    await this.completeGeneration(data.generationId, result, startTime);
  }

  private async processMinimaxH3ImageToVideo(
    data: MinimaxH3ImageToVideoJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[MINIMAX_H3_IMAGE_TO_VIDEO] ${data.generationId} resolution=${data.resolution} duration=${data.durationSeconds}s lastFrame=${data.lastImageUrl ? 'yes' : 'no'} prompt="${data.prompt}"`,
    );

    const result = await this.wavespeedVideoProvider.generateMinimaxH3ImageToVideo({
      id: data.generationId,
      prompt: data.prompt,
      imageUrl: data.imageUrl,
      lastImageUrl: data.lastImageUrl,
      durationSeconds: data.durationSeconds,
      resolution:
        GenerationProcessor.MINIMAX_H3_RES_MAP[data.resolution] ?? '480p',
      providerLock: data.providerLock,
    });
    await this.completeGeneration(data.generationId, result, startTime);
  }

  private async processMinimaxH3ReferenceToVideo(
    data: MinimaxH3ReferenceToVideoJobData,
  ): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[MINIMAX_H3_REFERENCE_TO_VIDEO] ${data.generationId} resolution=${data.resolution} duration=${data.durationSeconds}s aspect=${data.aspectRatio ?? '16:9'} refImages=${data.referenceImageUrls?.length ?? 0} refVideos=${data.referenceVideoUrls?.length ?? 0} refAudios=${data.referenceAudioUrls?.length ?? 0} prompt="${data.prompt}"`,
    );

    const result =
      await this.wavespeedVideoProvider.generateMinimaxH3ReferenceToVideo({
        id: data.generationId,
        prompt: data.prompt,
        durationSeconds: data.durationSeconds,
        resolution:
          GenerationProcessor.MINIMAX_H3_RES_MAP[data.resolution] ?? '480p',
        aspectRatio: data.aspectRatio as MinimaxH3AspectRatio | undefined,
        referenceImageUrls: data.referenceImageUrls,
        referenceVideoUrls: data.referenceVideoUrls,
        referenceAudioUrls: data.referenceAudioUrls,
      });
    await this.completeGeneration(data.generationId, result, startTime);
  }

  private async processTalkingAvatar(data: TalkingAvatarJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[TALKING_AVATAR] ${data.generationId} voice=${data.voiceId} language=${data.language ?? 'auto'} text="${data.text.slice(0, 80)}"`,
    );

    // 1) a fala: o mesmo TTS do /text-to-speech, guardado no nosso armazenamento (o OmniHuman lê por URL)
    const speech = await this.wavespeedAudioProvider.generateTextToSpeech({
      id: `${data.generationId}-voz`,
      text: data.text,
      voiceId: data.voiceId,
      language: data.language,
      speed: data.speed,
    });
    const audioUrl = speech.outputUrls[0];
    if (!audioUrl) throw new Error('A voz não foi gerada. Tente de novo.');
    await this.assertSpeechFitsCharge(audioUrl, data);

    // 2) a pessoa da foto fala o áudio
    const result = await this.wavespeedVideoProvider.generateTalkingAvatar({
      id: data.generationId,
      imageUrl: data.imageUrl,
      audioUrl,
    });

    await this.completeGeneration(data.generationId, result, startTime);
  }

  /** O vídeo custa por segundo de fala e foi cobrado pelo tamanho do texto: fala muito mais longa para aqui, antes do vídeo. */
  private async assertSpeechFitsCharge(audioUrl: string, data: TalkingAvatarJobData): Promise<void> {
    const seconds = await this.downloadToBase64(audioUrl)
      .then((audio) => measureAudioSeconds(Buffer.from(audio, 'base64')))
      .catch(() => null);
    if (seconds === null) {
      this.logger.warn(`[TALKING_AVATAR] ${data.generationId} não deu para medir a voz; segue sem conferir`);
      return;
    }
    if (talkingAvatarSpeechFits(seconds, data.text.length)) return;
    this.logger.warn(`[TALKING_AVATAR] ${data.generationId} fala de ${seconds}s não cabe no cobrado (${data.text.length} letras)`);
    throw new Error('A fala ficou longa demais para este texto. Use uma velocidade maior ou um texto mais curto.');
  }

  private async processMultipleAngles(data: MultipleAnglesJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[MULTIPLE_ANGLES] ${data.generationId} h=${data.horizontalAngle} v=${data.verticalAngle} d=${data.distance}`,
    );

    const result = await this.wavespeedVideoProvider.generateMultipleAngles({
      id: data.generationId,
      imageUrl: data.imageUrl,
      horizontalAngle: data.horizontalAngle,
      verticalAngle: data.verticalAngle,
      distance: data.distance,
    });

    await this.completeGeneration(data.generationId, result, startTime);
  }

  private async processTextToSpeech(data: TextToSpeechJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[TEXT_TO_SPEECH] ${data.generationId} voice=${data.voiceId} language=${data.language ?? 'auto'} speed=${data.speed ?? 1} text="${data.text.slice(0, 80)}"`,
    );

    const result = await this.wavespeedAudioProvider.generateTextToSpeech({
      id: data.generationId,
      text: data.text,
      voiceId: data.voiceId,
      language: data.language,
      speed: data.speed,
    });

    await this.completeGeneration(data.generationId, result, startTime);
  }

  private async processVoiceClone(data: VoiceCloneJobData): Promise<void> {
    const startTime = Date.now();
    await this.markProcessingStarted(data.generationId);

    this.logger.log(
      `[VOICE_CLONE] ${data.generationId} audio=${data.audioUrl} language=${data.language ?? 'auto'} text="${data.text.slice(0, 80)}"`,
    );

    const result = await this.wavespeedAudioProvider.generateVoiceClone({
      id: data.generationId,
      text: data.text,
      audioUrl: data.audioUrl,
      language: data.language,
    });

    await this.completeGeneration(data.generationId, result, startTime);
  }

  // ─── Safety helpers ─────────────────────────────────────────

  private isSafetyRelatedError(error: unknown): boolean {
    if (error instanceof ContentSafetyError) return true;
    if (error instanceof Error) {
      if (error.message.includes('no video data returned')) {
        this.logger.warn(
          `Treating "${error.message}" as potential silent safety block`,
        );
        return true;
      }
      // Safety net: raw Error with a safety-related message slipped past provider conversion
      if (ContentSafetyError.fromErrorMessage(error.message)) {
        this.logger.warn(
          `Detected safety pattern in raw Error message: "${error.message}"`,
        );
        return true;
      }
    }
    return false;
  }

  /**
   * Guarda que roda ANTES de todo desvio de um bloqueio de segurança. Passa calada quando o desvio pode seguir e
   * LANÇA um bloqueio terminal quando não pode; o process() (e o UnlimitedProcessor, e os run*Directly) encerram a
   * geração pelo caminho normal de falha (handleFailure: estorno, SSE, MINOR_BLOCKED) sem nova tentativa do BullMQ.
   *  - menor de idade, qualquer alvo → MinorSafetyBlockError (CONTENT_POLICY_MINOR);
   *  - alvo 'same_provider' (retryWithRefinedPrompt) → segue: a foto já está nesse provedor com filtro;
   *  - alvo 'uncensored' e o TEXTO da geração cita menor de idade pela regra dos modelos sem filtro →
   *    UncensoredFallbackRefusedError (CONTENT_SAFETY_BLOCKED): o pedido entrou por um provedor com filtro, onde
   *    criança em cena comum passa, e não segue para o modelo sem filtro;
   *  - alvo 'uncensored' (fallbackToSeedream) com foto do usuário (pode ser pessoa real) sem atestado de imagem →
   *    ConsentRequiredSafetyError (CONTENT_BLOCKED_NEEDS_CONSENT): nada de modelo sem censura com a foto;
   *  - alvo 'uncensored' só com texto, ou com foto atestada → segue o desvio de sempre.
   * Erro de banco na leitura das fotos ou do atestado nunca libera o desvio (conta como foto sem atestado).
   *
   * PR API #3 (fix/creditos-auditoria) reescreve este processor (dispatchWithFallback + generation-fallback.ts).
   * Ao mergear, reaplicar aqui: (1) esta guarda antes de todo fallbackToSeedream (alvo 'uncensored') e de todo
   * retryWithRefinedPrompt (alvo 'same_provider'); (2) a mesma guarda, alvo 'uncensored', antes do fallback
   * automático de modelo por bloqueio de conteúdo (vídeo kie → MiniMax H3), que também leva prompt e fotos a outro
   * provedor; (3) o catch de bloqueio terminal no process() e no UnlimitedProcessor.process() (sem relançar);
   * (4) failureCodeOf/failureUserMessage no handleFailure e no markFailed do ilimitado.
   * Na #3 o erro chega embrulhado em GenerationUnrecoverableError: o catch de (3) passa por unwrapJobError antes de
   * terminalSafetyBlockOf, senão a recusa por menor não é reconhecida. O "unsafe image upload" da #3 entra no
   * CONTENT_BLOCK_PATTERN de errors/failure-reason.ts. Merge de teste: conflito neste arquivo, no unlimited.processor.ts,
   * no errors/failure-reason.ts e no .env.example.
   */
  private async assertSafetyFallbackAllowed(
    generationId: string,
    error: unknown,
    request: SafetyFallbackRequest,
  ): Promise<void> {
    const isMinor = isMinorSafetyBlock(error);
    // Texto primeiro: pedido que entrou por provedor com filtro passou pela regra dele (criança em cena comum é aceita
    // lá). Antes de levar o MESMO texto a um modelo sem filtro, a trava lê de novo na regra dura.
    const text =
      !isMinor && request.target === 'uncensored'
        ? await this.promptForUncensored(generationId)
        : { blocked: false, slang: false };
    if (text.blocked) {
      this.logger.warn(
        `[SAFETY_GUARD] gen=${generationId} model=${request.model}: o texto cita menor de idade — encerrada sem desvio para modelo sem censura`,
      );
      throw new UncensoredFallbackRefusedError(error, request.model);
    }
    const checksMedia = !isMinor && request.target === 'uncensored';
    const hasUserImages =
      checksMedia &&
      (request.userMedia === true ||
        (await this.hasStoredInputImages(generationId)));
    const hasConsent =
      hasUserImages && (await this.hasConsentForGeneration(generationId));
    // Sem atestado, mas as fotos são gerações limpas da própria conta (a modelo de IA dela): não é foto de pessoa
    // real, o atestado não se aplica. Recusa por menor nunca chega aqui (isMinor decide antes).
    const ownClean =
      hasUserImages &&
      !hasConsent &&
      (request.ownCleanMedia === true ||
        (request.ownCleanMedia === undefined &&
          (await this.prepareOwnImagesForUnlocked(generationId))));
    // gíria de juventude ("novinha", "colegial") com foto segue para o desvio (dono, 23/11): a foto é da cliente, a
    // declaração das imagens já foi feita e o modelo sem filtro recebe "mulher adulta" com a âncora de adulto
    const decision = decideSafetyFallback({
      target: request.target,
      isMinor,
      hasUserImages: hasUserImages && !ownClean,
      hasConsent,
    });

    if (decision === 'allow_fallback') return;

    if (decision === 'fail_minor') {
      const minorError = new MinorSafetyBlockError(error, request.model);
      this.logger.warn(
        `[SAFETY_GUARD] gen=${generationId} model=${request.model}: provedor recusou por MENOR de idade — geração encerrada sem desvio ("${minorError.providerDetail.slice(0, 200)}")`,
      );
      throw minorError;
    }

    this.logger.warn(
      `[SAFETY_GUARD] gen=${generationId} model=${request.model}: bloqueio com foto do usuário sem atestado de imagem — encerrada sem desvio para modelo sem censura`,
    );
    throw new ConsentRequiredSafetyError(error, request.model);
  }

  /**
   * Bloqueio que encerra a geração SEM nova tentativa: o que a guarda lançou (menor, foto sem atestado) e toda
   * recusa por MENOR que escapou dela (provedor sem desvio, o próprio Unlocked, a nova tentativa com prompt
   * reescrito). Devolve o erro pronto para o encerramento (a recusa por menor vira MinorSafetyBlockError com o
   * modelo do job para a trilha) ou null quando a falha segue o caminho normal, com o retry do BullMQ.
   * Público: o UnlimitedProcessor usa a mesma regra.
   */
  terminalSafetyBlockOf(
    error: unknown,
    jobData: unknown,
  ): TerminalSafetyBlockError | null {
    if (isTerminalSafetyBlock(error)) return error;
    if (!this.isMinorProviderRefusal(error)) return null;
    return new MinorSafetyBlockError(error, jobModelOf(jobData));
  }

  /** Recusa do provedor por MENOR de idade (mesma regra da classificação CONTENT_POLICY_MINOR). */
  private isMinorProviderRefusal(error: unknown): error is Error {
    if (!(error instanceof Error)) return false;
    const isSafetyError = this.isSafetyRelatedError(error);
    // o código de criança pode vir só no campo supportCode, fora do texto que a classificação lê
    if (isSafetyError && isMinorSafetyBlock(error)) return true;
    return (
      failureCodeOf(error, isSafetyError) ===
      GenerationFailureCode.CONTENT_POLICY_MINOR
    );
  }

  /**
   * Encerra a geração de um bloqueio terminal pelo caminho normal de falha (estorno como em toda falha, SSE,
   * MINOR_BLOCKED uma vez). Nunca lança: um erro aqui faria o BullMQ repetir o job e reenviar o pedido ao provedor.
   */
  private async finalizeTerminalBlock(
    jobData: unknown,
    error: TerminalSafetyBlockError,
  ): Promise<void> {
    const meta = failureMetaOf(jobData);
    if (!meta) {
      this.logger.error(
        `[SAFETY_GUARD] job sem generationId/userId — bloqueio ${error.failureCode} não pôde encerrar a geração`,
      );
      return;
    }
    try {
      await this.handleFailure(
        meta.generationId,
        meta.userId,
        meta.creditsConsumed,
        error,
        meta.usedFreeGeneration,
      );
    } catch (finalizeError) {
      this.logger.error(
        `[SAFETY_GUARD] gen=${meta.generationId}: encerramento do bloqueio ${error.failureCode} falhou (${(finalizeError as Error).message}) — conferir o estorno no admin`,
      );
      await this.failStuckGeneration(meta.generationId, meta.userId, error);
    }
  }

  /**
   * Última linha de defesa quando o encerramento normal (handleFailure / markFailed) lançou: marca FAILED só se a
   * geração ainda estiver PROCESSING e avisa o site pelo SSE. Não estorna (o estorno pode ter rodado antes do erro;
   * o log de quem chamou pede a conferência). Nunca lança. Público: o UnlimitedProcessor usa no onFailed.
   */
  async failStuckGeneration(
    generationId: string,
    userId: string,
    error: Error,
  ): Promise<void> {
    const errorCode = failureCodeOf(error, this.isSafetyRelatedError(error));
    const errorMessage = failureUserMessage(errorCode, error);
    try {
      const { count } = await this.prisma.generation.updateMany({
        where: { id: generationId, status: GenerationStatus.PROCESSING },
        data: { status: GenerationStatus.FAILED, errorMessage, errorCode },
      });
      if (count === 0) return;
      this.generationEvents.emit({
        userId,
        generationId,
        status: 'failed',
        data: { errorMessage, errorCode, creditsRefunded: 0 },
      });
    } catch (updateError) {
      this.logger.error(
        `Generation ${generationId} segue PROCESSING: nem o encerramento de reserva gravou (${(updateError as Error).message}) — o cron de presas encerra depois`,
      );
    }
  }

  /**
   * O texto da geração pela regra dos modelos sem filtro (minor-guard, alvo 'uncensored'): cita menor de idade
   * (`blocked`) ou traz gíria de idade liberada (`slang`: "novinha", "ninfeta"; fantasia como "colegial" não conta)?
   * Erro de banco nunca libera o desvio (conta como se citasse).
   */
  private async promptForUncensored(
    generationId: string,
  ): Promise<{ blocked: boolean; slang: boolean }> {
    try {
      const generation = await this.prisma.generation.findUnique({
        where: { id: generationId },
        select: { prompt: true },
      });
      const verdict = assessText(generation?.prompt, { target: 'uncensored' });
      // só a gíria de IDADE segura o desvio com foto; "colegial" e "schoolgirl" são fantasia (roupa)
      return { blocked: verdict.blocked, slang: Boolean(verdict.slang) && hasAgeSlang(generation?.prompt) };
    } catch (error) {
      this.logger.error(
        `[SAFETY_GUARD] gen=${generationId}: falha ao ler o texto da geração (${(error as Error).message}) — sem desvio para modelo sem censura`,
      );
      return { blocked: true, slang: false };
    }
  }

  /** A geração tem foto do usuário guardada? É o que fallbackToSeedream manda para o Unlocked. */
  private async hasStoredInputImages(generationId: string): Promise<boolean> {
    try {
      const count = await this.prisma.generationInputImage.count({
        where: { generationId },
      });
      return count > 0;
    } catch (error) {
      this.logger.error(
        `[SAFETY_GUARD] gen=${generationId}: falha ao ler as imagens de entrada (${(error as Error).message}) — tratando como foto do usuário`,
      );
      return true;
    }
  }

  /** Cópias guardadas que o fallbackToSeedream manda no lugar das fotos do pedido (gerações limpas da conta). */
  private readonly ownImageOverrides = new Map<string, string[]>();

  /**
   * Todas as fotos guardadas da geração (as que o fallbackToSeedream manda ao Unlocked) batem com gerações limpas da
   * própria conta? Se sim, deixa as NOSSAS cópias prontas para o Unlocked e grava a trilha. Falha = não.
   */
  private async prepareOwnImagesForUnlocked(generationId: string): Promise<boolean> {
    try {
      const generation = await this.prisma.generation.findUnique({
        where: { id: generationId },
        select: {
          userId: true,
          parameters: true,
          inputImages: { select: { url: true }, orderBy: { order: 'asc' } },
        },
      });
      if (!generation || generation.inputImages.length === 0) return false;
      const urls = generation.inputImages.map((image) => image.url);
      if (urls.some((url) => !url)) return false;
      const matches = await this.ownMedia.matchOwnClean(generation.userId, urls as string[]);
      if (!matches || matches.length !== urls.length) return false;

      if (this.ownImageOverrides.size > 1_000) this.ownImageOverrides.clear();
      this.ownImageOverrides.set(
        generationId,
        matches.map((match) => match.outputUrl),
      );
      const fallbackMedia = {
        source: 'own_generation',
        matches: matches.map(({ generationId: id, outputOrder, distance, thumbDiff }) => ({
          generationId: id,
          outputOrder,
          distance,
          thumbDiff,
        })),
      };
      this.logger.log(
        `[SAFETY_GUARD] gen=${generationId}: fotos = gerações limpas da própria conta (${fallbackMedia.matches
          .map((match) => `${match.generationId}#${match.outputOrder} d=${match.distance}`)
          .join(', ')}) — Unlocked com a cópia guardada, sem atestado`,
      );
      const params =
        generation.parameters && typeof generation.parameters === 'object'
          ? (generation.parameters as Record<string, unknown>)
          : {};
      await this.prisma.generation
        .update({
          where: { id: generationId },
          data: { parameters: { ...params, fallbackMedia } },
        })
        .catch((auditError: Error) =>
          this.logger.warn(
            `[SAFETY_GUARD] gen=${generationId}: trilha da foto própria não gravada (${auditError.message})`,
          ),
        );
      return true;
    } catch (error) {
      this.logger.warn(
        `[SAFETY_GUARD] gen=${generationId}: origem das fotos não conferida (${(error as Error).message})`,
      );
      return false;
    }
  }

  /** As fotos da geração já foram (ou são agora) reconhecidas como criações limpas da própria conta? */
  private async ownImagesReady(generationId: string): Promise<boolean> {
    return (
      this.ownImageOverrides.has(generationId) ||
      (await this.prepareOwnImagesForUnlocked(generationId))
    );
  }

  /**
   * Pedido com `clothed_only` cujas fotos não são criações da conta (ou que não tem foto): sai vestido. Sem o campo,
   * false e nada muda. Banco fora do ar = o erro sobe e a geração segue o caminho normal de falha, nunca "sem roupa".
   */
  private async mustStayClothed(generationId: string): Promise<boolean> {
    return (
      (await this.asksClothedOnly(generationId)) && !(await this.ownImagesReady(generationId))
    );
  }

  /** O pedido veio com `clothed_only`? */
  private async asksClothedOnly(generationId: string): Promise<boolean> {
    const generation = await this.prisma.generation.findUnique({
      where: { id: generationId },
      select: { parameters: true },
    });
    return isClothedOnly(generation?.parameters);
  }

  /** Foto própria conferida pela guarda: vão as NOSSAS cópias das gerações que bateram, não os bytes do pedido. */
  private takeOwnCopies<T extends string[] | undefined>(generationId: string, storedUrls: T): T | string[] {
    const ownCopies = this.ownImageOverrides.get(generationId);
    this.ownImageOverrides.delete(generationId);
    return ownCopies && ownCopies.length === storedUrls?.length ? ownCopies : storedUrls;
  }

  /** O pedido que criou a geração trouxe atestado de consentimento? Falha de leitura = sem atestado. */
  private async hasConsentForGeneration(generationId: string): Promise<boolean> {
    try {
      return await this.contentSafety.hasConsentForGeneration(generationId);
    } catch (error) {
      this.logger.error(
        `[SAFETY_GUARD] gen=${generationId}: falha ao ler o atestado de consentimento (${(error as Error).message}) — tratando como sem atestado`,
      );
      return false;
    }
  }

  /**
   * Evento MINOR_BLOCKED de uma geração encerrada por recusa do provedor por menor. Chamado UMA vez, por quem grava
   * o FAILED (handleFailure / markFailed do ilimitado), depois da trava de idempotência. Modelo = o que recusou
   * (MinorSafetyBlockError.model) ou o da geração; trecho = o prompt original (antes da reescrita automática).
   * O site avisa que pedidos assim ficam registrados. Nunca lança. Público: o UnlimitedProcessor usa no markFailed.
   */
  async recordProviderMinorBlock(
    generationId: string,
    userId: string,
    error: Error,
  ): Promise<void> {
    let model =
      error instanceof MinorSafetyBlockError && error.model ? error.model : '';
    let prompt: string | null = null;
    try {
      const generation = await this.prisma.generation.findUnique({
        where: { id: generationId },
        select: { modelUsed: true, prompt: true, parameters: true },
      });
      if (!model && generation?.modelUsed) model = generation.modelUsed;
      const params =
        generation?.parameters && typeof generation.parameters === 'object'
          ? (generation.parameters as Record<string, unknown>)
          : {};
      prompt =
        typeof params.originalPrompt === 'string'
          ? params.originalPrompt
          : (generation?.prompt ?? null);
    } catch (lookupError) {
      this.logger.warn(
        `[SAFETY_GUARD] gen=${generationId}: geração não lida para o registro (${(lookupError as Error).message})`,
      );
    }
    await this.recordMinorBlock({
      userId,
      generationId,
      model: model || 'desconhecido',
      match: minorSupportCodeOf(error) ?? 'provider',
      excerpt: prompt,
    });
  }

  /** Evento MINOR_BLOCKED na trilha de auditoria. Nunca lança: o registro não pode travar a falha nem o estorno. */
  private async recordMinorBlock(event: {
    userId: string;
    generationId: string;
    model: string;
    match: string;
    excerpt: string | null;
  }): Promise<void> {
    try {
      await this.contentSafety.record({
        userId: event.userId,
        kind: ContentSafetyEventKind.MINOR_BLOCKED,
        route: `provider:${event.model}`,
        match: event.match,
        excerpt: event.excerpt,
        generationId: event.generationId,
      });
    } catch (recordError) {
      this.logger.error(
        `[SAFETY_GUARD] gen=${event.generationId}: MINOR_BLOCKED não registrado (${(recordError as Error).message})`,
      );
    }
  }

  // ─── Seedream universal fallback (for safety-blocked image generations) ──

  private async fallbackToSeedream(
    generationId: string,
    prompt: string,
    aspectRatio: string | undefined,
    originalError: unknown,
    context: string,
  ): Promise<{ outputUrls: string[]; modelUsed: string }> {
    this.logger.warn(
      `[FALLBACK_SEEDREAM_SAFETY] ${context} gen=${generationId} originalError="${(originalError as Error).message}"`,
    );

    // Skip if CRON already finalized this generation
    const preCheck = await this.prisma.generation.findUnique({
      where: { id: generationId },
      select: { status: true, userId: true, resolution: true, parameters: true },
    });
    if (
      preCheck?.status === GenerationStatus.FAILED ||
      preCheck?.status === GenerationStatus.COMPLETED
    ) {
      this.logger.warn(
        `Generation ${generationId} already ${preCheck.status} before Seedream safety fallback — aborting`,
      );
      throw originalError;
    }


    const inputImages = await this.prisma.generationInputImage.findMany({
      where: { generationId },
      orderBy: { order: 'asc' },
    });
    const storedUrls = inputImages
      .map((img) => img.url)
      .filter((url): url is string => !!url);
    // com `clothed_only`, só foto que é criação da conta vai sem censura; o resto sai vestido e com o filtro da kie
    const clothedOnly =
      isClothedOnly(preCheck?.parameters) && !(await this.ownImagesReady(generationId));
    const imageUrls = this.takeOwnCopies(generationId, storedUrls);

    let result: SeedreamGenerationResult;
    try {
      result = await this.seedreamProvider.generateImage({
        id: generationId,
        prompt,
        // a resolução pedida (1K → basic, US$ 0,035); antes era 2K fixo e o desvio de um pedido 1K custava o dobro (auditoria 16/11)
        resolution: preCheck?.resolution === Resolution.RES_1K ? Resolution.RES_1K : Resolution.RES_2K,
        aspectRatio,
        imageUrls: imageUrls.length ? imageUrls : undefined,
        // Fallback também sem censura.
        skipSafetyWrapper: !clothedOnly,
        ...(clothedOnly ? { clothedOnly } : {}),
        // o desvio das imagens segue o canário do Unlocked; troca de rosto, provador e o desvio do próprio Seedream
        // Lite ficam no Pro (ver isUnlockedEngineSwapContext)
        engineSwapEligible: !clothedOnly && isUnlockedEngineSwapContext(context),
        canaryKey: preCheck?.userId ?? undefined,
      });
    } catch (fallbackError) {
      // O motivo que o usuário precisa ver é o bloqueio original, não o erro do
      // Unlocked — senão a falha aparece como "erro do provedor".
      this.logger.error(
        `[FALLBACK_SEEDREAM_SAFETY] ${context} gen=${generationId} Unlocked também falhou: ${(fallbackError as Error).message}`,
      );
      // Se o próprio Unlocked recusou por menor, esse é o motivo: bloqueio terminal (CONTENT_POLICY_MINOR, sem nova
      // tentativa do BullMQ), registrado como provider:sem-censura.
      if (
        isMinorSafetyBlock(fallbackError) &&
        this.isSafetyRelatedError(fallbackError)
      ) {
        throw new MinorSafetyBlockError(fallbackError, 'sem-censura');
      }
      throw originalError instanceof ContentSafetyError
        ? originalError
        : new ContentSafetyError((originalError as Error).message);
    }

    // Tag as safety fallback so we can differentiate from direct Seedream runs
    const existing = await this.prisma.generation.findUnique({
      where: { id: generationId },
      select: { parameters: true },
    });
    const params =
      existing?.parameters && typeof existing.parameters === 'object'
        ? (existing.parameters as Record<string, unknown>)
        : {};
    await this.prisma.generation.update({
      where: { id: generationId },
      data: {
        parameters: {
          ...params,
          seedreamSafetyFallback: true,
          seedreamFallbackFrom: context,
          ...(result.engine !== 'pro' ? { unlockedEngine: result.engine } : {}),
        },
      },
    });

    return { outputUrls: result.outputUrls, modelUsed: 'sem-censura-fallback' };
  }

  // ─── Safety refinement retry ────────────────────────────────

  /**
   * `originalError` = a recusa do pedido original. Recusa por menor não se
   * reescreve (mesma regra da PR #4): volta null, o caller relança o erro
   * original e o dispatchWithFallback encerra sem desvio nem retry.
   */
  private async retryWithRefinedPrompt(
    generationId: string,
    originalPrompt: string,
    generateFn: (refinedPrompt: string) => Promise<{ outputUrls: string[]; modelUsed: string }>,
    originalError: unknown,
  ): Promise<{ outputUrls: string[]; modelUsed: string } | null> {
    if (isMinorRefusal(originalError)) {
      this.logger.warn(
        `Generation ${generationId} recusada por menor — sem reescrita do prompt`,
      );
      return null;
    }
    // pedido adulto (nudez, lingerie, sexo) não é reescrito para outra cena (dono, 23/11): o erro original sobe e o
    // desvio para o modelo sem filtro atende o pedido como veio (com as guardas de menor e de atestado de sempre)
    if (hasAdultTerms(originalPrompt)) {
      this.logger.warn(
        `Generation ${generationId}: pedido adulto recusado pelo filtro — sem reescrita, segue para o desvio`,
      );
      return null;
    }

    this.logger.warn(
      `Generation ${generationId} blocked by safety filter — attempting prompt refinement`,
    );

    let refinedPrompt: string | null;
    try {
      refinedPrompt = await this.promptEnhancer.refinePromptForSafety(originalPrompt);
    } catch (refineError) {
      this.logger.error(
        `Prompt refinement failed for ${generationId}: ${(refineError as Error).message}`,
      );
      return null;
    }

    if (!refinedPrompt) {
      this.logger.warn(
        `Prompt refinement returned null for ${generationId} — content is unrefinable`,
      );
      return null;
    }

    // Save the refined prompt for audit / user visibility
    await this.prisma.generation.update({
      where: { id: generationId },
      data: {
        parameters: {
          ...(await this.getExistingParameters(generationId)),
          originalPrompt,
          refinedBySafetyAgent: true,
        },
        prompt: refinedPrompt,
      },
    });

    this.logger.log(
      `Retrying generation ${generationId} with refined prompt — original: "${originalPrompt}" → refined: "${refinedPrompt}"`,
    );

    try {
      return await generateFn(refinedPrompt);
    } catch (retryError) {
      this.logger.error(
        `Retry with refined prompt also failed for ${generationId}: ${(retryError as Error).message}`,
      );
      // Recusa por menor do prompt reescrito sobe como veio: embrulhada no
      // genérico abaixo, a marca sumia e o dispatchWithFallback levava o prompt
      // ORIGINAL ao modelo sem filtro. (PR #4 faz o mesmo com isMinorSafetyBlock.)
      if (isMinorRefusal(retryError)) throw retryError;
      if (this.isSafetyRelatedError(retryError)) {
        // Recusa por menor sai como veio: reembalada viraria CONTENT_SAFETY_BLOCKED e o site sugeriria modelo sem
        // censura. O process() a encerra como bloqueio terminal (sem nova tentativa do BullMQ).
        if (isMinorSafetyBlock(retryError)) throw retryError;
        throw new ContentSafetyError(
          'A imagem ou texto enviado viola nossas diretrizes de conteúdo mesmo após ajuste automático. Tente reformular sua ideia de forma diferente.',
          retryError instanceof ContentSafetyError
            ? retryError.supportCode
            : undefined,
        );
      }
      throw retryError;
    }
  }

  private async getExistingParameters(
    generationId: string,
  ): Promise<Record<string, unknown>> {
    const gen = await this.prisma.generation.findUnique({
      where: { id: generationId },
      select: { parameters: true },
    });
    return gen?.parameters && typeof gen.parameters === 'object'
      ? (gen.parameters as Record<string, unknown>)
      : {};
  }

  // ─── Shared helpers ─────────────────────────────────────────

  private async markProcessingStarted(generationId: string): Promise<void> {
    await this.prisma.generation.update({
      where: { id: generationId },
      data: { processingStartedAt: new Date() },
    });
  }

  /**
   * Grava em `parameters.unlockedEngine` quando o Unlocked rodou no motor alternativo (UNLOCKED_ENGINE=lite), para o
   * cockpit separar custo e falha por motor. No Pro não grava nada: sem a chave = Pro, igual a antes.
   */
  private async recordUnlockedEngine(
    generationId: string,
    engine: UnlockedEngine,
  ): Promise<void> {
    if (engine === 'pro') return;
    try {
      const existing = await this.prisma.generation.findUnique({
        where: { id: generationId },
        select: { parameters: true },
      });
      const params =
        existing?.parameters && typeof existing.parameters === 'object'
          ? (existing.parameters as Record<string, unknown>)
          : {};
      await this.prisma.generation.update({
        where: { id: generationId },
        data: { parameters: { ...params, unlockedEngine: engine } },
      });
    } catch (error) {
      // só rótulo de custo: não derruba uma geração que já deu certo
      this.logger.warn(
        `[UNLOCKED_ENGINE] gen=${generationId} não gravou o motor: ${(error as Error).message}`,
      );
    }
  }

  private async completeGeneration(
    generationId: string,
    result: { outputUrls: string[]; modelUsed: string },
    startTime: number,
    provider?: string,
  ): Promise<void> {
    // Idempotency: skip if already completed/failed
    const current = await this.prisma.generation.findUnique({
      where: { id: generationId },
      select: { status: true },
    });
    if (
      current?.status === GenerationStatus.COMPLETED ||
      current?.status === GenerationStatus.FAILED
    ) {
      this.logger.warn(
        `Generation ${generationId} already ${current.status}, skipping completeGeneration`,
      );
      return;
    }

    const processingTimeMs = Date.now() - startTime;

    const updateData: Record<string, unknown> = {
      status: GenerationStatus.COMPLETED,
      modelUsed: result.modelUsed,
      processingTimeMs,
      completedAt: new Date(),
    };

    if (provider) {
      const existing = await this.prisma.generation.findUnique({
        where: { id: generationId },
        select: { parameters: true },
      });
      const params =
        existing?.parameters && typeof existing.parameters === 'object'
          ? (existing.parameters as Record<string, unknown>)
          : {};
      updateData.parameters = { ...params, provider };
    }

    const generation = await this.prisma.generation.findUnique({
      where: { id: generationId },
      select: {
        type: true,
        quantity: true,
        creditsConsumed: true,
        userId: true,
        user: { select: { isActive: true } },
      },
    });

    // Calculate expiresAt based on user's plan retention
    // Conta inativa (guarda legal, exclusão, bloqueio) não ganha prazo: a guarda tira o prazo de todas as gerações da
    // conta para o cron da galeria não apagar evidência, e a geração que termina depois dela não pode trazer o prazo
    // de volta. O prazo só é gravado com a conta ativa NA escrita (updateMany abaixo), não só na leitura daqui.
    let expiresAt: Date | null = null;
    if (generation && generation.user?.isActive !== false) {
      const retentionDays = await this.getUserRetentionDays(generation.userId);
      if (retentionDays !== null) {
        expiresAt = new Date();
        expiresAt.setDate(expiresAt.getDate() + retentionDays);
      }
    } else if (generation) {
      this.logger.warn(
        `Generation ${generationId}: owner account inactive — completed without gallery expiry (legal hold protection)`,
      );
    }

    const isImage =
      generation?.type === GenerationType.TEXT_TO_IMAGE ||
      generation?.type === GenerationType.IMAGE_TO_IMAGE;

    const isAudio = generation?.type === GenerationType.VOICE_CLONE;

    // For images: generate thumbnails/blur synchronously (fast).
    // For videos: skip thumbnails now, generate them async after delivery.
    let thumbnailUrls: (string | null)[] = result.outputUrls.map(() => null);
    let blurDataUrls: (string | null)[] = result.outputUrls.map(() => null);
    const outputFingerprints: (Fingerprint | null)[] = result.outputUrls.map(() => null);

    if (isImage) {
      try {
        thumbnailUrls = await Promise.all(
          result.outputUrls.map((url, i) =>
            this.uploadsService
              .generateThumbnail(
                url,
                `thumbnails/${generationId}`,
                `thumb_${i}.webp`,
                512,
                undefined,
                true,
              )
              .catch(() => null),
          ),
        );

        blurDataUrls = await Promise.all(
          result.outputUrls.map(async (url, index) => {
            try {
              const res = await fetch(url);
              if (!res.ok) return null;
              const buf = Buffer.from(await res.arrayBuffer());
              // impressão visual da saída (own-media), do mesmo download: falha aqui não afeta a miniatura
              outputFingerprints[index] = await fingerprintImage(buf).catch(() => null);
              return this.uploadsService.generateBlurDataUrl(buf);
            } catch {
              return null;
            }
          }),
        );
      } catch (err) {
        this.logger.warn(
          `Image post-processing failed for ${generationId}: ${(err as Error).message}`,
        );
      }
    }

    // A3 (VOS_LEDGER_GUARDS=on, TKT-733): conclusão condicional; se o vigia ou a falha encerrou antes, nada é gravado
    const guardedOwnerId = ledgerGuardsOn(this.configService)
      ? await completeGenerationGuarded(this.prisma, {
          generationId,
          updateData,
          outputRows: result.outputUrls.map((url, i) => ({
            generationId,
            url,
            thumbnailUrl: thumbnailUrls[i],
            blurDataUrl: blurDataUrls[i],
            order: i,
          })),
          expiresAt,
        })
      : undefined;
    if (guardedOwnerId === null) {
      this.logger.warn(`Generation ${generationId} already finished, skipping completeGeneration write`);
      return;
    }

    const completion = this.prisma.generation.update({
      where: { id: generationId },
      data: updateData,
    });
    const outputs = this.prisma.generationOutput.createMany({
      data: result.outputUrls.map((url, i) => ({
        generationId,
        url,
        thumbnailUrl: thumbnailUrls[i],
        blurDataUrl: blurDataUrls[i],
        order: i,
      })),
    });
    // o prazo vai por último na transação, com a conta conferida de novo na escrita (a guarda pode ter desativado a
    // conta durante as miniaturas): conta inativa fica sem prazo (count 0)
    // com a guarda, a escrita já foi feita: `completion` e `outputs` são PrismaPromise (só rodam no $transaction)
    const [updatedGeneration] = guardedOwnerId
      ? [{ userId: guardedOwnerId }]
      : expiresAt
      ? await this.prisma.$transaction([
          completion,
          outputs,
          this.prisma.generation.updateMany({
            where: { id: generationId, user: { isActive: true } },
            data: { expiresAt },
          }),
        ])
      : await this.prisma.$transaction([completion, outputs]);

    this.generationEvents.emit({
      userId: updatedGeneration.userId,
      generationId,
      status: 'completed',
      data: {
        outputUrls: result.outputUrls,
        processingTimeMs,
      },
    });

    this.logger.log(
      `Generation ${generationId} completed in ${processingTimeMs}ms — ${result.outputUrls.length} output(s)`,
    );

    // Fire-and-forget: generate video thumbnails + blur AFTER delivery
    if (!isImage && !isAudio) {
      this.generateVideoPostProcessing(generationId, result.outputUrls).catch(
        (err) =>
          this.logger.warn(
            `Video post-processing failed for ${generationId}: ${(err as Error).message}`,
          ),
      );
    }

    // Fire-and-forget: delete input files from S3 to save storage. Imagem: antes, a impressão visual das saídas
    // (a linhagem confere as fotos de entrada, que a limpeza apaga).
    if (isImage) {
      // com teto de tempo: se a impressão travar, a limpeza das fotos da cliente acontece mesmo assim
      void Promise.race([
        this.ownMedia.recordGeneration(generationId, outputFingerprints),
        new Promise<void>((resolve) => setTimeout(resolve, 90_000).unref()),
      ]).finally(() => this.cleanupInputFiles(generationId));
    } else {
      this.cleanupInputFiles(generationId);
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job, error: Error): Promise<void> {
    this.logger.error(
      `Job ${job.id} [${job.name}] failed (attempt ${job.attemptsMade}/${job.opts.attempts ?? 1}): ${error.message}`,
    );

    // Only refund after all retries are exhausted. Erro irrecuperável (bloqueio,
    // entrada recusada, alternativa já tentada) não tem retry: finaliza agora.
    if (!isUnrecoverableJobError(error) && willBeRetried(job)) {
      this.logger.warn(`Job ${job.id} will be retried`);
      return;
    }

    try {
      await this.handleFailure(
        job.data.generationId,
        job.data.userId,
        job.data.creditsConsumed,
        unwrapJobError(error),
        job.data.usedFreeGeneration,
      );
    } catch (finalizeError) {
      // sem isso a geração ficava PROCESSING até o cron de presas (o job já não volta para a fila)
      this.logger.error(
        `Job ${job.id}: encerramento da geração ${job.data.generationId} falhou (${(finalizeError as Error).message}) — conferir o estorno no admin`,
      );
      await this.failStuckGeneration(
        job.data.generationId,
        job.data.userId,
        error,
      );
    }
  }

  private async handleFailure(
    generationId: string,
    userId: string,
    creditsConsumed: number,
    error: Error,
    usedFreeGeneration?: boolean,
  ): Promise<void> {
    // Idempotency: skip if already completed/failed
    const current = await this.prisma.generation.findUnique({
      where: { id: generationId },
      select: { status: true },
    });
    if (
      current?.status === GenerationStatus.COMPLETED ||
      current?.status === GenerationStatus.FAILED
    ) {
      this.logger.warn(
        `Generation ${generationId} already ${current.status}, skipping handleFailure`,
      );
      return;
    }

    const isSafetyError = this.isSafetyRelatedError(error);
    // classifica a mensagem CRUA do provedor num código estável — é ele que o
    // front usa pra dizer ao usuário o motivo real da falha. O código que a
    // guarda de segurança decidiu (menor, foto sem atestado) vem pronto no erro.
    const errorCode = failureCodeOf(error, isSafetyError);
    const isMinorBlock =
      errorCode === GenerationFailureCode.CONTENT_POLICY_MINOR;

    const userMessage = failureUserMessage(errorCode, error);

    this.logger.error(
      `Generation ${generationId} failed (${errorCode}): ${error.message}`,
      error.stack,
    );

    // A3 (VOS_LEDGER_GUARDS=on, TKT-733): FAILED só sobre não-terminal; quem perde a corrida não grava nem estorna
    const ledgerGuards = ledgerGuardsOn(this.configService);
    if (ledgerGuards) {
      const failedData = { status: GenerationStatus.FAILED, errorMessage: userMessage, errorCode };
      if (!(await transitionGenerationToTerminal(this.prisma, generationId, failedData))) {
        this.logger.warn(`Generation ${generationId} already finished, skipping handleFailure`);
        return;
      }
    } else {
      await this.prisma.generation.update({
        where: { id: generationId },
        data: {
          status: GenerationStatus.FAILED,
          errorMessage: userMessage,
          errorCode,
        },
      });
    }

    // MINOR_BLOCKED uma vez por geração: só aqui, depois da trava de idempotência acima
    if (isMinorBlock) {
      await this.recordProviderMinorBlock(generationId, userId, error);
    }

    let refundedCredits: number | undefined;
    if (usedFreeGeneration) {
      await this.creditsService.refundFreeGeneration(userId, generationId);
    } else {
      refundedCredits = await this.creditsService.refund(userId, creditsConsumed, generationId);
    }

    this.generationEvents.emit({
      userId,
      generationId,
      status: 'failed',
      data: {
        errorMessage: userMessage,
        errorCode,
        // A11: com a guarda on, o que o estorno de fato devolveu
        creditsRefunded: failureEventRefundedCredits({
          guardsOn: ledgerGuards,
          usedFreeGeneration,
          creditsConsumed,
          refundedCredits,
        }),
      },
    });

    this.logger.log(
      usedFreeGeneration
        ? `Refunded free generation slot for failed generation ${generationId}`
        : `Refunded ${creditsConsumed} credits for failed generation ${generationId}`,
    );

    // recusa por menor: a foto enviada é a evidência do caso (fica no bucket e na tabela, para a equipe e as
    // autoridades); nas outras falhas, apaga os arquivos de entrada para economizar armazenamento
    if (isMinorBlock) {
      this.logger.warn(`Generation ${generationId}: entradas mantidas como evidência (recusa por menor de idade)`);
      return;
    }
    // Fire-and-forget: delete input files from S3 to save storage
    this.cleanupInputFiles(generationId);
  }

  private async getUserRetentionDays(
    userId: string,
  ): Promise<number | null> {
    const subscription = await this.prisma.subscription.findFirst({
      where: { userId, status: 'ACTIVE' },
      select: { plan: { select: { galleryRetentionDays: true } } },
      orderBy: { createdAt: 'desc' },
    });

    // Sem assinatura: 7 dias. Plano com galeria ilimitada (null) não expira.
    if (!subscription) return 7;
    return subscription.plan.galleryRetentionDays;
  }

  private cleanupInputFiles(generationId: string): void {
    // Delete S3 files
    this.uploadsService
      .deleteByPrefix(`inputs/${generationId}/`)
      .then((count) => {
        if (count > 0) {
          this.logger.log(
            `Cleaned up ${count} input file(s) for generation ${generationId}`,
          );
        }
      })
      .catch((err) => {
        this.logger.warn(
          `Failed to cleanup inputs for ${generationId}: ${(err as Error).message}`,
        );
      });

    // Delete DB records (no longer needed after processing)
    this.prisma.generationInputImage
      .deleteMany({ where: { generationId } })
      .then((result) => {
        if (result.count > 0) {
          this.logger.log(
            `Deleted ${result.count} input image record(s) for generation ${generationId}`,
          );
        }
      })
      .catch((err) => {
        this.logger.warn(
          `Failed to delete input image records for ${generationId}: ${(err as Error).message}`,
        );
      });
  }

  private async loadInputImagesAsBase64(
    generationId: string,
  ): Promise<Array<{ base64: string; mimeType: string }>> {
    const inputImages = await this.prisma.generationInputImage.findMany({
      where: { generationId },
      orderBy: { order: 'asc' },
    });

    return Promise.all(
      inputImages
        .filter((img) => img.url)
        .map(async (img) => ({
          base64: await this.downloadToBase64(img.url!),
          mimeType: img.mimeType ?? 'image/png',
        })),
    );
  }

  private async downloadToBase64(url: string): Promise<string> {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to download from S3: ${response.status}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    return buffer.toString('base64');
  }

  /**
   * Fire-and-forget: generates video thumbnails + blur AFTER the video
   * has been delivered to the user. Updates output records in DB.
   */
  private async generateVideoPostProcessing(
    generationId: string,
    outputUrls: string[],
  ): Promise<void> {
    const thumbnailUrls = await Promise.all(
      outputUrls.map((url, i) =>
        this.uploadsService
          .generateVideoThumbnail(
            url,
            `thumbnails/${generationId}`,
            `thumb_${i}.webp`,
          )
          .catch(() => null),
      ),
    );

    // Generate blur from thumbnails (not from the video file — Sharp can't process MP4)
    const blurDataUrls = await Promise.all(
      thumbnailUrls.map(async (thumbUrl) => {
        if (!thumbUrl) return null;
        try {
          const res = await fetch(thumbUrl);
          if (!res.ok) return null;
          const buf = Buffer.from(await res.arrayBuffer());
          return this.uploadsService.generateBlurDataUrl(buf);
        } catch {
          return null;
        }
      }),
    );

    // Update each output record with thumbnail + blur
    const outputs = await this.prisma.generationOutput.findMany({
      where: { generationId },
      orderBy: { order: 'asc' },
      select: { id: true, order: true },
    });

    await Promise.all(
      outputs.map((output) => {
        const thumbUrl = thumbnailUrls[output.order] ?? null;
        const blurUrl = blurDataUrls[output.order] ?? null;
        if (!thumbUrl && !blurUrl) return Promise.resolve();
        return this.prisma.generationOutput.update({
          where: { id: output.id },
          data: {
            ...(thumbUrl && { thumbnailUrl: thumbUrl }),
            ...(blurUrl && { blurDataUrl: blurUrl }),
          },
        });
      }),
    );

    this.logger.log(
      `Video post-processing done for ${generationId}: ${thumbnailUrls.filter(Boolean).length} thumbnail(s)`,
    );
  }
}
