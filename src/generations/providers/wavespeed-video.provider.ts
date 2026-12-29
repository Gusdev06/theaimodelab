import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UploadsService } from '../../uploads/uploads.service';
import { GenerationResult } from './theaimodelab.provider';
import { vosTraceFor, withResumedSeed, withVosTrace } from '../visual-os/vos-trace';
import { ProviderFailureError, rawFailureText } from '../errors/failure-reason';
import { adultSafePrompt } from '../../content-safety/adult-anchor';
import { FACE_SWAP_VIDEO_MODEL, HEAD_SWAP_MODEL } from '../motion-control-engine';
import { isMinorSafetyBlock } from '../errors/content-safety.error';
import { isMinorRefusal } from '../errors/minor-refusal';
import {
  asMinimaxH3StartFailure,
  buildKieMinimaxH3ImageToVideoInput,
  buildKieMinimaxH3TextToVideoInput,
  isMinimaxH3ContentRefusal,
  KIE_MINIMAX_H3_I2V_MODEL,
  KIE_MINIMAX_H3_T2V_MODEL,
  KieMinimaxH3Client,
  MinimaxH3Engine,
  MinimaxH3FailureStage,
  MinimaxH3FallbackMode,
  MinimaxH3UncertainStartError,
  parseMinimaxH3Engine,
  parseMinimaxH3FallbackMode,
  shouldDivertMinimaxH3,
  unwrapMinimaxH3Failure,
} from './kie-minimax-h3.client';

function failureDetail(error: unknown): string {
  return (error instanceof Error ? rawFailureText(error) : String(error)).slice(0, 200);
}

/**
 * Teto do prompt que vai à WaveSpeed (o mesmo dos DTOs de vídeo): a âncora de adulto entra no fim sem passar dele.
 * Todo vídeo daqui sai num modelo sem filtro ou que aceita cena adulta (LTX Spicy, Seedance Spicy, MiniMax H3, Wan):
 * a âncora vai em todos.
 */
const PROMPT_MAX_WITH_ANCHOR = 2500;

/**
 * WaveSpeed — LTX 2.3 Spicy (image-to-video, NSFW).
 *
 * Mesma API assíncrona do provider de áudio (wavespeed-audio.provider.ts):
 *   POST /api/v3/{model}                     -> { data: { id } }
 *   GET  /api/v3/predictions/{id}/result     -> { data: { status, outputs } }
 *
 * A geração leva minutos, então criamos a prediction e fazemos polling até
 * `completed`. Diferente do WAN (ComfyDeploy), o LTX aceita a duração em
 * SEGUNDOS direto (3–20) — o WaveSpeed fatura no MÍNIMO 5s, então travamos o
 * piso em 5s. Resolução: 480p / 720p / 1080p. Preset `tuned` (recomendado).
 */

const LTX_MODEL = 'wavespeed-ai/ltx-2.3-spicy/image-to-video';
const SEEDANCE_MODEL = 'bytedance/seedance-2.0-fast/image-to-video-spicy';

// MiniMax H3 — modelo geral (não-NSFW), áudio nativo sempre incluso, 5–15s.
// Resoluções 480p / 768p (768p é o canvas nativo). Três modos:
const MINIMAX_H3_T2V_MODEL = 'wavespeed-ai/minimax-h3/text-to-video';
const MINIMAX_H3_I2V_MODEL = 'wavespeed-ai/minimax-h3/image-to-video';
const MINIMAX_H3_REF_MODEL = 'wavespeed-ai/minimax-h3/reference-to-video';
/** Avatar falante: foto + áudio → vídeo com boca sincronizada (docs: image e audio, URL ou base64; US$ 0,10 por segundo cobrado, mínimo 4 s, máximo 300 s) */
const OMNIHUMAN_MODEL = 'bytedance/omni-human-2.0';
const WAN_ANIMATE_MODEL = 'wavespeed-ai/wan-2.2/animate';
/** Ângulos da mesma foto (imagem, não vídeo): docs `images` (até 3), horizontal_angle, vertical_angle, distance; US$ 0,025 por foto */
const MULTIPLE_ANGLES_MODEL = 'wavespeed-ai/qwen-image/edit-multiple-angles';
const WAN3_REFERENCE_MODEL = 'alibaba/wan-3.0/reference-to-video';

const POLL_MAX_ATTEMPTS = 180; // ~9 min a 3s
/** A cabeça do head-swap levou de 7 a 9 min para 8 s em 720p na bancada de 14/12/2026: espera de até ~30 min. */
const HEAD_SWAP_POLL_MAX_ATTEMPTS = 600;
const POLL_INTERVAL_MS = 3_000;
/**
 * Consulta que falha por instante (429, 5xx, rede, tempo esgotado): a tarefa já foi aceita e cobrada na WaveSpeed,
 * então a consulta espera e tenta de novo (3 s, 6 s, depois 10 s) em vez de perder o resultado. A 6ª falha seguida
 * encerra; cada resposta boa zera a conta.
 */
const POLL_TRANSIENT_MAX = 6;
const POLL_BACKOFF_MIN_MS = 3_000;
const POLL_BACKOFF_MAX_MS = 10_000;
/** Teto da espera pedida por um Retry-After. */
const POLL_RETRY_AFTER_MAX_MS = 60_000;

/** O que a geração entrega, para a mensagem de erro falar de foto ou de vídeo. */
export type WavespeedMedia = 'foto' | 'vídeo';

const FAILURE_MESSAGES: Record<
  WavespeedMedia,
  { unavailable: string; unexpected: string; missingOutput: string; failed: string; tooSlow: string }
> = {
  vídeo: {
    unavailable: 'Não foi possível gerar o vídeo agora. Tente novamente em alguns instantes.',
    unexpected: 'O serviço de vídeo não respondeu como esperado. Tente novamente em alguns instantes.',
    missingOutput: 'A geração foi concluída mas o vídeo não pôde ser recuperado. Tente novamente.',
    failed: 'A geração de vídeo falhou. Tente novamente.',
    tooSlow: 'A geração de vídeo demorou mais que o esperado. Tente novamente em alguns instantes.',
  },
  foto: {
    unavailable: 'Não foi possível gerar a foto agora. Tente novamente em alguns instantes.',
    unexpected: 'O serviço de imagem não respondeu como esperado. Tente novamente em alguns instantes.',
    missingOutput: 'A foto ficou pronta, mas não conseguimos buscá-la. Tente novamente.',
    failed: 'A geração da foto falhou. Tente novamente.',
    tooSlow: 'A foto demorou mais que o esperado. Tente novamente em alguns instantes.',
  },
};

/** Estados em que a WaveSpeed não vai mais entregar nada (docs: completed, failed, cancelled, timeout, deleted). */
const FINAL_FAILURE_STATUSES: ReadonlySet<string> = new Set(['failed', 'cancelled', 'timeout', 'deleted']);

/** Status HTTP de consulta que vale esperar e repetir. */
export function isTransientPollStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Espera antes de repetir a consulta depois da N-ª falha passageira seguida: 3 s, 6 s, 10 s… O Retry-After (segundos
 * ou data HTTP) vale quando pede mais que isso, até 60 s.
 */
export function transientPollDelayMs(streak: number, retryAfter: string | null, now: number = Date.now()): number {
  const backoff = Math.min(POLL_BACKOFF_MIN_MS * 2 ** Math.max(streak - 1, 0), POLL_BACKOFF_MAX_MS);
  if (!retryAfter) return backoff;
  const trimmed = retryAfter.trim();
  let requested: number | null = null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    requested = Number(trimmed) * 1000;
  } else {
    const date = Date.parse(trimmed);
    if (Number.isFinite(date)) requested = date - now;
  }
  if (requested === null || !Number.isFinite(requested)) return backoff;
  return Math.min(Math.max(backoff, requested), POLL_RETRY_AFTER_MAX_MS);
}

export type WavespeedVideoResolution = '480p' | '720p' | '768p' | '1080p';
export type SeedanceVideoResolution = '480p' | '720p' | '1080p' | '4k';
export type WavespeedVideoPreset = 'tuned' | 'original';
export type SeedanceAspectRatio = '16:9' | '9:16' | '4:3' | '3:4' | '1:1' | '21:9';

/** MiniMax H3 — só expõe 480p (mais barato/rápido) e 768p (nativo). */
export type MinimaxH3Resolution = '480p' | '768p';
/** MiniMax H3 aspect ratios suportados (text/reference; image segue a imagem). */
export type MinimaxH3AspectRatio =
  | '16:9'
  | '9:16'
  | '1:1'
  | '4:3'
  | '3:4'
  | '21:9'
  | '9:21';

export interface WavespeedImageToVideoInput {
  id: string;
  prompt: string;
  /** URL pública da imagem de entrada (primeiro frame). */
  imageUrl: string;
  durationSeconds: number;
  resolution: WavespeedVideoResolution;
  preset?: WavespeedVideoPreset;
}

export interface SeedanceSpicyImageToVideoInput {
  id: string;
  prompt: string;
  imageUrl: string;
  durationSeconds: number;
  resolution: SeedanceVideoResolution;
  aspectRatio?: SeedanceAspectRatio;
  generateAudio: boolean;
}

export interface MinimaxH3TextToVideoInput {
  id: string;
  prompt: string;
  durationSeconds: number;
  resolution: MinimaxH3Resolution;
  aspectRatio?: MinimaxH3AspectRatio;
  /** 'kie' = roda só na kie, nunca na WaveSpeed (desvio explícito ou com foto da cliente, TKT-265/310). */
  providerLock?: 'kie';
}

export interface MinimaxH3ImageToVideoInput {
  id: string;
  prompt: string;
  /** URL pública da imagem de entrada (primeiro frame). */
  imageUrl: string;
  /** URL pública do último frame (opcional — interpola do primeiro para este). */
  lastImageUrl?: string;
  durationSeconds: number;
  resolution: MinimaxH3Resolution;
  /** 'kie' = roda só na kie, nunca na WaveSpeed (desvio explícito ou com foto da cliente, TKT-265/310). */
  providerLock?: 'kie';
}

/** Wan 3.0 reference-to-video: "Image 1" = a foto (quem), "Video 1" = o vídeo (movimento e cena); gera a cena de novo. */
export interface Wan3ReferenceInput {
  id: string;
  prompt: string;
  imageUrls: string[];
  videoUrls: string[];
  resolution: '480p' | '720p' | '1080p';
  aspectRatio: '16:9' | '9:16' | '1:1' | '4:3' | '3:4';
  durationSeconds: number;
  generateAudio?: boolean;
}

/** Uma etapa do head-swap: `head` = cabeça e cabelo; `face` = o passe de rosto por cima. */
export type HeadSwapStage = 'head' | 'face';

/**
 * A troca só do rosto recusou de vez: a WaveSpeed rejeitou o pedido (400/422) ou declarou a cabeça falha (conteúdo,
 * rosto não achado). Quem chama pode seguir na troca de pessoa. Dúvida (rede, tempo esgotado) nunca vira esta recusa
 * (a fila retoma a mesma previsão), nem a recusa por menor (encerra a geração, sem desvio: minor-refusal.ts).
 */
export class HeadSwapRefusedError extends Error {
  constructor(readonly detail: string) {
    super(`A troca só do rosto recusou: ${detail}`);
    this.name = 'HeadSwapRefusedError';
  }
}

/** Estado de uma previsão guardada: em curso ou pronta (ou dúvida), falha declarada, ou id desconhecido. */
type PredictionPeek = { state: 'alive' } | { state: 'failed'; error: string } | { state: 'gone' };

/** Troca só do rosto: URL pública do vídeo (fica tudo, menos a cabeça) e da foto (de quem é o rosto). */
export interface HeadSwapInput {
  id: string;
  videoUrl: string;
  imageUrl: string;
  resolution: '480p' | '720p';
  /**
   * Previsões criadas numa tentativa anterior do mesmo job (a fila repete 1 vez): retoma pelo id em vez de criar outra
   * e pagar 2 vezes. `onPredictionCreated` guarda cada id logo depois de a WaveSpeed aceitar, antes de esperar.
   */
  resume?: {
    headPredictionId?: string | null;
    facePredictionId?: string | null;
    /** seed guardada com o id da cabeça na tentativa anterior (VOS_TRACE_PARAMS; ausente = desconhecida) */
    headSeed?: number | null;
    /** `seed` só vem com VOS_TRACE_PARAMS ligada e só na cabeça (o passe de rosto não aceita seed) */
    onPredictionCreated?: (stage: HeadSwapStage, predictionId: string, seed?: number) => Promise<void>;
  };
  /**
   * Confere a cabeça pronta antes do passe de rosto (14/12: rosto colado em retângulo e troca que não mudou nada na
   * bancada 18+). Devolve o motivo quando a saída não serve (vira recusa: quem chama segue na troca de pessoa) ou null.
   * Erro dentro da conferência não trava a troca: entrega como antes.
   */
  checkHeadOutput?: (headUrl: string) => Promise<string | null>;
}

/** Wan 2.2 Animate: URLs públicas da foto (quem entra) e do vídeo (movimento/cena). */
export interface WanAnimateInput {
  id: string;
  imageUrl: string;
  videoUrl: string;
  mode: 'replace' | 'animate';
  resolution: '480p' | '720p';
  /** orientação curta opcional */
  prompt?: string;
}

export interface MinimaxH3ReferenceToVideoInput {
  id: string;
  prompt: string;
  durationSeconds: number;
  resolution: MinimaxH3Resolution;
  aspectRatio?: MinimaxH3AspectRatio;
  /** URLs públicas — citadas no prompt como <Picture 1>..<Picture 9>. Máx 9. */
  referenceImageUrls?: string[];
  /** URLs públicas — <Video 1>..<Video 3>. Máx 3, 480p, total ≤15s. */
  referenceVideoUrls?: string[];
  /** URLs públicas — <Audio 1>..<Audio 3>. Máx 3, ≤15s cada. */
  referenceAudioUrls?: string[];
}

interface CreatePredictionResponse {
  data?: { id?: string };
  id?: string;
  code?: number;
  message?: string;
}

interface PredictionResultResponse {
  code?: number;
  message?: string;
  data?: {
    id: string;
    status: 'created' | 'processing' | 'completed' | 'failed' | 'cancelled' | 'timeout' | 'deleted';
    outputs?: string[];
    error?: string;
  };
}

export interface WavespeedMultipleAnglesInput {
  id: string;
  /** URL pública da foto (a nossa cópia guardada da geração de origem) */
  imageUrl: string;
  horizontalAngle: number;
  verticalAngle: number;
  distance: number;
}

const IMAGE_EXTENSIONS: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export interface WavespeedTalkingAvatarInput {
  id: string;
  imageUrl: string;
  audioUrl: string;
}

@Injectable()
export class WavespeedVideoProvider {
  private readonly logger = new Logger(WavespeedVideoProvider.name);
  private readonly baseUrl: string;
  private readonly apiKey: string;
  /** MiniMax H3 na kie: null sem a NANO_BANANA_API_KEY (aí a kie nunca é usada, nem como desvio). */
  private readonly kieMinimaxH3: KieMinimaxH3Client | null;
  private readonly minimaxH3Primary: MinimaxH3Engine;
  private readonly minimaxH3Fallback: MinimaxH3FallbackMode;

  constructor(
    private readonly configService: ConfigService,
    private readonly uploadsService: UploadsService,
  ) {
    this.baseUrl = this.configService.get<string>(
      'WAVESPEED_BASE_URL',
      'https://api.wavespeed.ai',
    );
    this.apiKey = (
      this.configService.get<string>('WAVESPEED_API_KEY', '') ?? ''
    ).trim();
    if (!this.apiKey) {
      this.logger.warn(
        'WAVESPEED_API_KEY is not set. LTX Spicy video generation will fail with a 401 from the provider.',
      );
    }

    const kieApiKey = String(
      this.configService.get<string>('NANO_BANANA_API_KEY', '') ?? '',
    ).trim();
    this.kieMinimaxH3 = kieApiKey
      ? new KieMinimaxH3Client(
          this.configService.get<string>('NANO_BANANA_BASE_URL', 'https://api.kie.ai') ??
            'https://api.kie.ai',
          kieApiKey,
          FAILURE_MESSAGES['vídeo'],
        )
      : null;
    const engineFlag = parseMinimaxH3Engine(
      this.configService.get<string>('MINIMAX_H3_PROVIDER', ''),
    );
    this.minimaxH3Primary = engineFlag === 'kie' && this.kieMinimaxH3 ? 'kie' : 'wavespeed';
    this.minimaxH3Fallback = parseMinimaxH3FallbackMode(
      this.configService.get<string>('MINIMAX_H3_KIE_FALLBACK', ''),
    );
    if (engineFlag === 'kie' && !this.kieMinimaxH3) {
      this.logger.warn(
        '[MINIMAX_H3] MINIMAX_H3_PROVIDER=kie sem NANO_BANANA_API_KEY: o H3 segue só na WaveSpeed.',
      );
    }
    if (this.minimaxH3Primary !== 'wavespeed' || this.minimaxH3Fallback !== 'off') {
      this.logger.log(
        `[MINIMAX_H3] primário=${this.minimaxH3Primary} desvio=${this.minimaxH3Fallback}${this.minimaxH3Fallback !== 'off' && !this.isMinimaxH3EngineReady(this.otherMinimaxH3Engine(this.minimaxH3Primary)) ? ' (sem a chave do outro provedor: desvio desligado)' : ''}`,
      );
    }
  }

  /**
   * Avatar falante (OmniHuman 2.0): a pessoa da foto fala o áudio. A foto e o áudio já estão no nosso armazenamento
   * (URLs públicas: a foto subida no pedido e o áudio do TTS da própria plataforma). O vídeo sai no formato do retrato.
   */
  async generateTalkingAvatar(input: WavespeedTalkingAvatarInput): Promise<GenerationResult> {
    if (!this.apiKey) {
      throw new Error('Não foi possível gerar o vídeo agora. Entre em contato com o suporte.');
    }
    if (!input.imageUrl) throw new Error('WaveSpeed OmniHuman: foto ausente.');
    if (!input.audioUrl) throw new Error('WaveSpeed OmniHuman: áudio ausente.');

    this.logger.log(`[WAVESPEED_OMNIHUMAN] gen=${input.id} image=${input.imageUrl.slice(0, 60)} audio=${input.audioUrl.slice(0, 60)}`);

    const predictionId = await this.createPrediction(OMNIHUMAN_MODEL, {
      image: input.imageUrl,
      audio: input.audioUrl,
      enable_base64_output: false,
    });
    const videoUrl = await this.pollPrediction(predictionId);
    const outputUrl = await this.downloadAndUpload(videoUrl, input.id, 0);
    return { outputUrls: [outputUrl], modelUsed: OMNIHUMAN_MODEL };
  }

  /**
   * Ângulos (Qwen Image Edit Multiple Angles): a mesma foto vista de outro ângulo de câmera. Imagem, não vídeo: mora
   * aqui porque usa a mesma conta e o mesmo ciclo (criar → consultar → guardar). Sem prompt: o modelo monta o dele
   * pelo ângulo. A saída vai para generations/<id>/ no nosso armazenamento.
   */
  async generateMultipleAngles(input: WavespeedMultipleAnglesInput): Promise<GenerationResult> {
    if (!this.apiKey) {
      throw new Error('Não foi possível gerar a foto agora. Entre em contato com o suporte.');
    }
    if (!/^https:\/\//i.test(input.imageUrl)) throw new Error('WaveSpeed Multiple Angles: foto de origem ausente.');

    this.logger.log(
      `[WAVESPEED_ANGLES] gen=${input.id} h=${input.horizontalAngle} v=${input.verticalAngle} d=${input.distance} image=${input.imageUrl.slice(0, 60)}`,
    );

    const predictionId = await this.createPrediction(
      MULTIPLE_ANGLES_MODEL,
      {
        images: [input.imageUrl],
        horizontal_angle: input.horizontalAngle,
        vertical_angle: input.verticalAngle,
        distance: input.distance,
        output_format: 'jpeg',
        enable_base64_output: false,
        enable_sync_mode: false,
      },
      'foto',
    );
    const resultUrl = await this.pollPrediction(predictionId, 'foto');
    const outputUrl = await this.downloadAndUploadImage(resultUrl, input.id, 0);
    return { outputUrls: [outputUrl], modelUsed: MULTIPLE_ANGLES_MODEL };
  }

  async generateImageToVideo(
    input: WavespeedImageToVideoInput,
  ): Promise<GenerationResult> {
    if (!this.apiKey) {
      throw new Error(
        'Não foi possível gerar o vídeo agora. Entre em contato com o suporte.',
      );
    }
    if (!input.imageUrl) {
      throw new Error('WaveSpeed LTX: imagem de entrada ausente.');
    }

    // WaveSpeed fatura no mínimo 5s; o LTX aceita até 20s.
    const duration = Math.min(20, Math.max(5, Math.round(input.durationSeconds)));

    this.logger.log(
      `[WAVESPEED_LTX] gen=${input.id} resolution=${input.resolution} duration=${duration}s preset=${input.preset ?? 'tuned'} prompt="${input.prompt.slice(0, 80)}"`,
    );

    const predictionId = await this.createPrediction(LTX_MODEL, {
      image: input.imageUrl,
      prompt: adultSafePrompt(input.prompt, PROMPT_MAX_WITH_ANCHOR),
      preset: input.preset ?? 'tuned',
      resolution: input.resolution,
      duration,
      seed: -1,
    });
    this.logger.log(`[WAVESPEED_LTX] prediction created: ${predictionId}`);

    const resultUrl = await this.pollPrediction(predictionId);
    const outputUrl = await this.downloadAndUpload(resultUrl, input.id, 0);

    return { outputUrls: [outputUrl], modelUsed: LTX_MODEL };
  }

  async generateSeedanceImageToVideo(
    input: SeedanceSpicyImageToVideoInput,
  ): Promise<GenerationResult> {
    if (!this.apiKey) {
      throw new Error(
        'Não foi possível gerar o vídeo agora. Entre em contato com o suporte.',
      );
    }
    if (!input.imageUrl) {
      throw new Error('WaveSpeed Seedance: imagem de entrada ausente.');
    }

    // Seedance 2.0 Fast aceita 4–15s.
    const duration = Math.min(15, Math.max(4, Math.round(input.durationSeconds)));

    this.logger.log(
      `[WAVESPEED_SEEDANCE] gen=${input.id} resolution=${input.resolution} duration=${duration}s aspect=${input.aspectRatio ?? 'auto'} audio=${input.generateAudio} prompt="${input.prompt.slice(0, 80)}"`,
    );

    const body: Record<string, unknown> = {
      image: input.imageUrl,
      prompt: adultSafePrompt(input.prompt, PROMPT_MAX_WITH_ANCHOR),
      resolution: input.resolution,
      duration,
      generate_audio: input.generateAudio,
      seed: -1,
    };
    // aspect_ratio é opcional — omitido, o Seedance adapta à imagem de entrada.
    if (input.aspectRatio) body.aspect_ratio = input.aspectRatio;

    const predictionId = await this.createPrediction(SEEDANCE_MODEL, body);
    this.logger.log(`[WAVESPEED_SEEDANCE] prediction created: ${predictionId}`);

    const resultUrl = await this.pollPrediction(predictionId);
    const outputUrl = await this.downloadAndUpload(resultUrl, input.id, 0);

    return { outputUrls: [outputUrl], modelUsed: SEEDANCE_MODEL };
  }

  // ─── MiniMax H3 — text-to-video ──────────────────────────────
  // Roda na WaveSpeed ou na kie (MINIMAX_H3_PROVIDER / MINIMAX_H3_KIE_FALLBACK); o modelUsed é sempre o da
  // WaveSpeed para o cockpit não mudar.
  async generateMinimaxH3TextToVideo(
    input: MinimaxH3TextToVideoInput,
  ): Promise<GenerationResult> {
    const prompt = adultSafePrompt(input.prompt, PROMPT_MAX_WITH_ANCHOR);

    const resultUrl = await this.runMinimaxH3(input.id, {
      wavespeed: async () => {
        this.assertWavespeedKey();
        const duration = Math.min(15, Math.max(5, Math.round(input.durationSeconds)));

        this.logger.log(
          `[MINIMAX_H3_T2V] gen=${input.id} resolution=${input.resolution} duration=${duration}s aspect=${input.aspectRatio ?? '16:9'} prompt="${input.prompt.slice(0, 80)}"`,
        );

        const body: Record<string, unknown> = {
          prompt,
          resolution: input.resolution,
          duration,
          seed: -1,
        };
        if (input.aspectRatio) body.aspect_ratio = input.aspectRatio;

        const predictionId = await this.createPrediction(MINIMAX_H3_T2V_MODEL, body).catch(
          (error: unknown) => {
            throw asMinimaxH3StartFailure(error);
          },
        );
        this.logger.log(`[MINIMAX_H3_T2V] prediction created: ${predictionId}`);
        return predictionId;
      },
      kie: () => {
        const kieInput = buildKieMinimaxH3TextToVideoInput({
          prompt,
          durationSeconds: input.durationSeconds,
          aspectRatio: input.aspectRatio,
        });
        this.logger.log(
          `[MINIMAX_H3] provedor=kie modo=t2v gen=${input.id} duration=${String(kieInput.duration)}s aspect=${String(kieInput.aspect_ratio)} resolution=${String(kieInput.resolution)} prompt="${input.prompt.slice(0, 80)}"`,
        );
        return this.requireKieMinimaxH3().createTask(KIE_MINIMAX_H3_T2V_MODEL, kieInput);
      },
    }, input.providerLock);
    const outputUrl = await this.downloadAndUpload(resultUrl, input.id, 0);

    return { outputUrls: [outputUrl], modelUsed: MINIMAX_H3_T2V_MODEL };
  }

  // ─── MiniMax H3 — image-to-video (aspect segue a imagem) ─────
  async generateMinimaxH3ImageToVideo(
    input: MinimaxH3ImageToVideoInput,
  ): Promise<GenerationResult> {
    if (!input.imageUrl) {
      throw new Error('MiniMax H3: imagem de entrada ausente.');
    }
    const prompt = adultSafePrompt(input.prompt, PROMPT_MAX_WITH_ANCHOR);

    const resultUrl = await this.runMinimaxH3(input.id, {
      wavespeed: async () => {
        this.assertWavespeedKey();
        const duration = Math.min(15, Math.max(5, Math.round(input.durationSeconds)));

        this.logger.log(
          `[MINIMAX_H3_I2V] gen=${input.id} resolution=${input.resolution} duration=${duration}s lastFrame=${input.lastImageUrl ? 'yes' : 'no'} prompt="${input.prompt.slice(0, 80)}"`,
        );

        const body: Record<string, unknown> = {
          prompt,
          image: input.imageUrl,
          resolution: input.resolution,
          duration,
          seed: -1,
        };
        if (input.lastImageUrl) body.last_image = input.lastImageUrl;

        const predictionId = await this.createPrediction(MINIMAX_H3_I2V_MODEL, body).catch(
          (error: unknown) => {
            throw asMinimaxH3StartFailure(error);
          },
        );
        this.logger.log(`[MINIMAX_H3_I2V] prediction created: ${predictionId}`);
        return predictionId;
      },
      kie: () => {
        const kieInput = buildKieMinimaxH3ImageToVideoInput({
          prompt,
          imageUrl: input.imageUrl,
          lastImageUrl: input.lastImageUrl,
          durationSeconds: input.durationSeconds,
        });
        this.logger.log(
          `[MINIMAX_H3] provedor=kie modo=i2v gen=${input.id} duration=${String(kieInput.duration)}s resolution=${String(kieInput.resolution)} lastFrame=${input.lastImageUrl ? 'yes' : 'no'} prompt="${input.prompt.slice(0, 80)}"`,
        );
        return this.requireKieMinimaxH3().createTask(KIE_MINIMAX_H3_I2V_MODEL, kieInput);
      },
    }, input.providerLock);
    const outputUrl = await this.downloadAndUpload(resultUrl, input.id, 0);

    return { outputUrls: [outputUrl], modelUsed: MINIMAX_H3_I2V_MODEL };
  }

  /**
   * Cria a tarefa no primário e espera o vídeo; se falhar e o shouldDivertMinimaxH3 deixar, refaz uma vez no outro
   * provedor. Devolve a URL do vídeo no provedor (a re-hospedagem fica com quem chama). `start` de cada lado só cria
   * a tarefa: o que ele lança conta como falha de início; o que a espera lança conta como falha final. Início incerto
   * (MinimaxH3UncertainStartError: a tarefa pode existir) nunca desvia.
   *
   * `lock: 'kie'` (TKT-265/310): só a kie, sem desvio, qualquer que seja o primário da env. A WaveSpeed proíbe
   * explícito; o desvio de bloqueio de conteúdo e o que leva a foto da cliente chegam com essa trava. Sem kie
   * configurada, falha (a geração devolve os créditos) em vez de ir à WaveSpeed.
   */
  private async runMinimaxH3(
    generationId: string,
    start: Record<MinimaxH3Engine, () => Promise<string>>,
    lock?: 'kie',
  ): Promise<string> {
    if (lock === 'kie') {
      this.logger.log(`[MINIMAX_H3] gen=${generationId} trava kie: só a kie, sem desvio para a WaveSpeed`);
      const taskId = await start.kie();
      return this.waitMinimaxH3('kie', taskId);
    }
    const primary = this.minimaxH3Primary;
    const secondary = this.otherMinimaxH3Engine(primary);
    let stage: MinimaxH3FailureStage = 'start';
    let primaryError: unknown;
    try {
      const taskId = await start[primary]();
      stage = 'final';
      return await this.waitMinimaxH3(primary, taskId);
    } catch (caught) {
      primaryError = unwrapMinimaxH3Failure(caught);
      if (
        caught instanceof MinimaxH3UncertainStartError ||
        !this.isMinimaxH3EngineReady(secondary) ||
        !shouldDivertMinimaxH3(this.minimaxH3Fallback, stage, primaryError, FAILURE_MESSAGES['vídeo'])
      ) {
        throw primaryError;
      }
    }

    this.logger.warn(
      `[MINIMAX_H3] gen=${generationId} ${primary} falhou (${stage === 'start' ? 'início' : 'fim'}) → desvio para ${secondary} (modo ${this.minimaxH3Fallback}): ${failureDetail(primaryError)}`,
    );
    try {
      const taskId = await start[secondary]();
      return await this.waitMinimaxH3(secondary, taskId);
    } catch (caught) {
      const secondaryError = unwrapMinimaxH3Failure(caught);
      // A recusa do secundário (menor inclusive) é o motivo que vale; falha técnica dele não esconde o do primário
      // (moderação na WaveSpeed + 402 na kie tem de sair como bloqueio, não como "tente de novo").
      const keepSecondary =
        isMinimaxH3ContentRefusal(secondaryError) ||
        isMinorSafetyBlock(secondaryError) ||
        isMinorRefusal(secondaryError);
      this.logger.warn(
        `[MINIMAX_H3] gen=${generationId} desvio para ${secondary} também falhou: ${failureDetail(secondaryError)}; sobe o erro do ${keepSecondary ? secondary : primary}`,
      );
      throw keepSecondary ? secondaryError : primaryError;
    }
  }

  private waitMinimaxH3(engine: MinimaxH3Engine, taskId: string): Promise<string> {
    return engine === 'kie'
      ? this.requireKieMinimaxH3().waitForResult(taskId)
      : this.pollPrediction(taskId);
  }

  private otherMinimaxH3Engine(engine: MinimaxH3Engine): MinimaxH3Engine {
    return engine === 'kie' ? 'wavespeed' : 'kie';
  }

  private isMinimaxH3EngineReady(engine: MinimaxH3Engine): boolean {
    return engine === 'kie' ? this.kieMinimaxH3 !== null : !!this.apiKey;
  }

  private requireKieMinimaxH3(): KieMinimaxH3Client {
    if (!this.kieMinimaxH3) {
      throw new ProviderFailureError(
        FAILURE_MESSAGES['vídeo'].unavailable,
        'kie sem NANO_BANANA_API_KEY',
      );
    }
    return this.kieMinimaxH3;
  }

  private assertWavespeedKey(): void {
    if (!this.apiKey) {
      throw new Error(
        'Não foi possível gerar o vídeo agora. Entre em contato com o suporte.',
      );
    }
  }

  // ─── Wan 2.2 Animate — troca de pessoa (replace) ou movimento (animate) ────────────
  /**
   * `replace`: a pessoa do vídeo vira a da foto, com o movimento, o cenário e a câmera do vídeo.
   * `animate`: a foto faz o movimento e as expressões do vídeo.
   * A WaveSpeed cobra por segundo do vídeo de entrada (mínimo 3 s): o submit não é repetido (um 2º envio cobraria de
   * novo); só a consulta do resultado é refeita.
   */
  async generateWanAnimate(input: WanAnimateInput): Promise<GenerationResult> {
    if (!this.apiKey) {
      throw new Error(
        'Não foi possível gerar o vídeo agora. Entre em contato com o suporte.',
      );
    }

    this.logger.log(
      `[WAN_ANIMATE] gen=${input.id} mode=${input.mode} resolution=${input.resolution} prompt="${(input.prompt ?? '').slice(0, 80)}"`,
    );

    const body: Record<string, unknown> = {
      image: input.imageUrl,
      video: input.videoUrl,
      mode: input.mode,
      resolution: input.resolution,
      seed: -1,
    };
    if (input.prompt) body.prompt = adultSafePrompt(input.prompt, PROMPT_MAX_WITH_ANCHOR);

    // VOS_TRACE_PARAMS (TRD-08): seed sorteada vai no corpo no lugar do -1 e fica gravada; desligada = -1 como antes
    const vosTrace = vosTraceFor(this.configService, body, { drawSeed: true });
    const predictionId = await this.createPrediction(WAN_ANIMATE_MODEL, body);
    this.logger.log(`[WAN_ANIMATE] prediction created: ${predictionId}`);

    const resultUrl = await this.pollPrediction(predictionId);
    const outputUrl = await this.downloadAndUpload(resultUrl, input.id, 0);

    return withVosTrace({ outputUrls: [outputUrl], modelUsed: WAN_ANIMATE_MODEL }, vosTrace);
  }

  // ─── Head-swap — troca só o rosto, a roupa e a cena do vídeo ficam ────────────
  /**
   * Duas etapas: `video-head-swap` troca cabeça e cabelo; `video-face-swap` por cima firma a identidade (na bancada de
   * 14/12/2026 o passe subiu a identidade de 0,73 para 0,77 no talking head e de 0,55 para 0,73 na cena de avião, sem
   * mexer na cena). O som do vídeo fica nas duas. O passe de rosto falhou depois da cabeça pronta e paga = entrega a
   * cabeça (melhor que estornar um vídeo bom). Nenhuma etapa é criada 2 vezes: o id guardado é retomado.
   * A cabeça recusada de vez sobe `HeadSwapRefusedError` (quem chama segue na troca de pessoa); a guardada que já
   * falhou numa tentativa anterior é a mesma recusa e não é criada de novo.
   */
  async generateHeadSwap(input: HeadSwapInput): Promise<GenerationResult> {
    if (!this.apiKey) {
      throw new Error('Não foi possível gerar o vídeo agora. Entre em contato com o suporte.');
    }
    this.logger.log(
      `[HEAD_SWAP] gen=${input.id} resolution=${input.resolution} retomando=${input.resume?.headPredictionId ? 'cabeça' : 'não'}`,
    );

    const storedHead = input.resume?.headPredictionId || null;
    const storedHeadPeek = storedHead ? await this.peekPrediction(storedHead) : null;
    if (storedHead && storedHeadPeek?.state === 'failed') {
      throw this.headSwapRefusal(
        new ProviderFailureError(FAILURE_MESSAGES['vídeo'].failed, `status=failed ${storedHeadPeek.error}`),
        `a cabeça guardada ${storedHead} falhou: ${storedHeadPeek.error}`,
      );
    }
    const headBody: Record<string, unknown> = { video: input.videoUrl, face_image: input.imageUrl, resolution: input.resolution, seed: -1 };
    // VOS_TRACE_PARAMS (TRD-08): seed sorteada só na cabeça criada agora e guardada junto do id; retomada = a seed
    // guardada na 1ª tentativa (sem ela, nenhuma é inventada); o passe de rosto não aceita seed e não tem campo de texto
    const resumingHead = storedHeadPeek?.state === 'alive';
    const drawnTrace = vosTraceFor(this.configService, headBody, { drawSeed: !resumingHead });
    const vosTrace = resumingHead ? withResumedSeed(drawnTrace, input.resume?.headSeed) : drawnTrace;
    let headId: string;
    try {
      headId = await this.resumeOrCreatePrediction(
        HEAD_SWAP_MODEL,
        headBody,
        storedHeadPeek?.state === 'alive' ? storedHead : null,
        (predictionId) => input.resume?.onPredictionCreated?.('head', predictionId, vosTrace?.seed),
      );
    } catch (createError) {
      // 400/422 = a WaveSpeed recusou o pedido (nada criado); 429, 5xx e rede seguem como falha comum (a fila repete)
      if (createError instanceof ProviderFailureError && /^(400|422)\b/.test(createError.providerDetail)) {
        throw this.headSwapRefusal(createError, `pedido recusado: ${failureDetail(createError)}`);
      }
      throw createError;
    }
    let headUrl: string;
    try {
      headUrl = await this.pollPrediction(headId, 'vídeo', HEAD_SWAP_POLL_MAX_ATTEMPTS);
    } catch (headError) {
      // só a falha declarada pela WaveSpeed é recusa; tempo esgotado ou rede = a fila retoma a mesma previsão
      if ((await this.peekPrediction(headId)).state === 'failed') {
        throw this.headSwapRefusal(headError, `a cabeça ${headId} falhou: ${failureDetail(headError)}`);
      }
      throw headError;
    }

    if (input.checkHeadOutput) {
      let problem: string | null = null;
      try {
        problem = await input.checkHeadOutput(headUrl);
      } catch (checkError) {
        this.logger.warn(`[HEAD_SWAP] gen=${input.id} conferência da cabeça falhou, sigo sem ela: ${failureDetail(checkError)}`);
      }
      // antes do passe de rosto: a saída ruim não paga o 2º passe (pior caso = cabeça + kie, dentro da margem)
      if (problem) throw new HeadSwapRefusedError(`a cabeça ${headId} saiu ruim: ${problem}`);
    }

    let finalUrl = headUrl;
    const storedFace = input.resume?.facePredictionId || null;
    const storedFacePeek = storedFace ? await this.peekPrediction(storedFace) : null;
    if (storedFace && storedFacePeek?.state === 'failed') {
      // a tentativa anterior já entregou a cabeça por causa desta falha: mesma decisão, sem pagar outro passe
      this.logger.warn(`[HEAD_SWAP] gen=${input.id} o passe de rosto ${storedFace} já falhou; entrego a troca da cabeça`);
    } else {
      try {
        const faceId = await this.resumeOrCreatePrediction(
          FACE_SWAP_VIDEO_MODEL,
          // alvo = o maior rosto do vídeo (target_index 0), de qualquer gênero: o rosto que a cabeça acabou de trocar
          { video: headUrl, face_image: input.imageUrl },
          storedFacePeek?.state === 'alive' ? storedFace : null,
          (predictionId) => input.resume?.onPredictionCreated?.('face', predictionId),
        );
        finalUrl = await this.pollPrediction(faceId);
      } catch (faceError) {
        this.logger.warn(
          `[HEAD_SWAP] gen=${input.id} passe de rosto falhou; entrego a troca da cabeça: ${failureDetail(faceError)}`,
        );
      }
    }

    const outputUrl = await this.downloadAndUpload(finalUrl, input.id, 0);
    return withVosTrace({ outputUrls: [outputUrl], modelUsed: HEAD_SWAP_MODEL }, vosTrace);
  }

  /** Recusa por menor nunca vira desvio: sobe o erro original e a geração termina (minor-refusal.ts). */
  private headSwapRefusal(error: unknown, detail: string): unknown {
    if (isMinorSafetyBlock(error) || isMinorRefusal(error)) return error;
    return new HeadSwapRefusedError(detail);
  }

  /**
   * Retoma `resumeId` (uma previsão guardada que `peekPrediction` viu viva) ou cria uma nova e avisa o id, para a fila
   * guardar. Falha ao guardar não derruba a geração: sem o id, a próxima tentativa só cria outra, como antes.
   */
  private async resumeOrCreatePrediction(
    model: string,
    body: Record<string, unknown>,
    resumeId: string | null,
    onCreated?: (predictionId: string) => Promise<void> | undefined,
  ): Promise<string> {
    if (resumeId) {
      this.logger.log(`[WAVESPEED] ${model}: retomando a previsão ${resumeId} (não cria outra)`);
      return resumeId;
    }
    let predictionId: string;
    try {
      predictionId = await this.createPrediction(model, body);
    } catch (error) {
      // Sem resposta (rede, tempo), a previsão pode existir e ter sido cobrada. O histórico da WaveSpeed não devolve o
      // arquivo enviado: casar por hora entregaria o vídeo de uma cliente a outra. Fica o aviso para contar (TKT-557).
      if (!(error instanceof ProviderFailureError)) {
        this.logger.warn(`[PROVIDER_TASK] ${model}: criação sem resposta clara, pode ter sido cobrada: ${failureDetail(error)}`);
      }
      throw error;
    }
    try {
      await onCreated?.(predictionId);
    } catch (error) {
      this.logger.warn(`[WAVESPEED] ${model}: não guardei a previsão ${predictionId}: ${failureDetail(error)}`);
    }
    return predictionId;
  }

  /**
   * Uma consulta à previsão guardada: 'failed' = a WaveSpeed declarou o fim sem entregar (failed, cancelled, timeout,
   * deleted); 'gone' = id desconhecido (404), libera criar outra; 'alive' = em curso, pronta ou dúvida (rede, 5xx).
   * Na dúvida retoma: criar outra pagaria 2 vezes.
   */
  private async peekPrediction(predictionId: string): Promise<PredictionPeek> {
    try {
      const response = await this.fetchWithTimeout(
        `${this.baseUrl}/api/v3/predictions/${predictionId}/result`,
        { headers: this.headers() },
        30_000,
      );
      if (!response.ok) return response.status === 404 ? { state: 'gone' } : { state: 'alive' };
      const payload = (await response.json()) as PredictionResultResponse;
      const status = payload.data?.status;
      if (status && FINAL_FAILURE_STATUSES.has(status)) {
        return { state: 'failed', error: `${status}${payload.data?.error ? ` ${payload.data.error.slice(0, 200)}` : ''}` };
      }
      return { state: 'alive' };
    } catch {
      return { state: 'alive' };
    }
  }

  // ─── Wan 3.0 — reference-to-video (o motor dos templates do Genspicy) ────────────
  async generateWan3Reference(input: Wan3ReferenceInput): Promise<GenerationResult> {
    if (!this.apiKey) {
      throw new Error(
        'Não foi possível gerar o vídeo agora. Entre em contato com o suporte.',
      );
    }
    const duration = Math.min(30, Math.max(2, Math.round(input.durationSeconds)));
    this.logger.log(
      `[WAN3_REF] gen=${input.id} resolution=${input.resolution} aspect=${input.aspectRatio} duration=${duration}s images=${input.imageUrls.length} videos=${input.videoUrls.length} prompt="${input.prompt.slice(0, 80)}"`,
    );
    const body: Record<string, unknown> = {
      prompt: adultSafePrompt(input.prompt, PROMPT_MAX_WITH_ANCHOR),
      resolution: input.resolution,
      aspect_ratio: input.aspectRatio,
      duration,
      generate_audio: input.generateAudio ?? true,
      enable_prompt_expansion: false,
      seed: -1,
    };
    if (input.imageUrls.length) body.reference_images = input.imageUrls.slice(0, 10);
    if (input.videoUrls.length) body.reference_videos = input.videoUrls.slice(0, 5);

    // VOS_TRACE_PARAMS (TRD-08): seed sorteada vai no corpo no lugar do -1 e fica gravada; desligada = -1 como antes
    const vosTrace = vosTraceFor(this.configService, body, { drawSeed: true });
    const predictionId = await this.createPrediction(WAN3_REFERENCE_MODEL, body);
    this.logger.log(`[WAN3_REF] prediction created: ${predictionId}`);
    const resultUrl = await this.pollPrediction(predictionId);
    const outputUrl = await this.downloadAndUpload(resultUrl, input.id, 0);
    return withVosTrace({ outputUrls: [outputUrl], modelUsed: WAN3_REFERENCE_MODEL }, vosTrace);
  }

  // ─── MiniMax H3 — reference-to-video (multimodal) ────────────
  async generateMinimaxH3ReferenceToVideo(
    input: MinimaxH3ReferenceToVideoInput,
  ): Promise<GenerationResult> {
    if (!this.apiKey) {
      throw new Error(
        'Não foi possível gerar o vídeo agora. Entre em contato com o suporte.',
      );
    }

    const duration = Math.min(15, Math.max(5, Math.round(input.durationSeconds)));

    this.logger.log(
      `[MINIMAX_H3_REF] gen=${input.id} resolution=${input.resolution} duration=${duration}s aspect=${input.aspectRatio ?? '16:9'} refImages=${input.referenceImageUrls?.length ?? 0} refVideos=${input.referenceVideoUrls?.length ?? 0} refAudios=${input.referenceAudioUrls?.length ?? 0} prompt="${input.prompt.slice(0, 80)}"`,
    );

    const body: Record<string, unknown> = {
      prompt: adultSafePrompt(input.prompt, PROMPT_MAX_WITH_ANCHOR),
      resolution: input.resolution,
      duration,
      seed: -1,
    };
    if (input.aspectRatio) body.aspect_ratio = input.aspectRatio;
    if (input.referenceImageUrls?.length)
      body.reference_images = input.referenceImageUrls.slice(0, 9);
    if (input.referenceVideoUrls?.length)
      body.reference_videos = input.referenceVideoUrls.slice(0, 3);
    if (input.referenceAudioUrls?.length)
      body.reference_audios = input.referenceAudioUrls.slice(0, 3);

    // VOS_TRACE_PARAMS (TRD-08): seed sorteada vai no corpo no lugar do -1 e fica gravada; desligada = -1 como antes
    const vosTrace = vosTraceFor(this.configService, body, { drawSeed: true });
    const predictionId = await this.createPrediction(MINIMAX_H3_REF_MODEL, body);
    this.logger.log(`[MINIMAX_H3_REF] prediction created: ${predictionId}`);

    const resultUrl = await this.pollPrediction(predictionId);
    const outputUrl = await this.downloadAndUpload(resultUrl, input.id, 0);

    return withVosTrace({ outputUrls: [outputUrl], modelUsed: MINIMAX_H3_REF_MODEL }, vosTrace);
  }

  private async createPrediction(
    model: string,
    body: Record<string, unknown>,
    media: WavespeedMedia = 'vídeo',
  ): Promise<string> {
    const messages = FAILURE_MESSAGES[media];
    const response = await this.fetchWithTimeout(
      `${this.baseUrl}/api/v3/${model}`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
      },
      60_000,
    );

    if (!response.ok) {
      const errorText = await response.text();
      this.logger.error(
        `WaveSpeed ${model} createPrediction failed status=${response.status} body=${errorText.slice(0, 300)}`,
      );
      throw new ProviderFailureError(
        messages.unavailable,
        `${response.status} ${errorText.slice(0, 300)}`,
      );
    }

    const data = (await response.json()) as CreatePredictionResponse;
    const predictionId = data.data?.id ?? data.id;
    if (!predictionId) {
      this.logger.error(
        `WaveSpeed ${model} createPrediction missing id: ${JSON.stringify(data).slice(0, 300)}`,
      );
      throw new Error(messages.unexpected);
    }
    return predictionId;
  }

  private async pollPrediction(
    predictionId: string,
    media: WavespeedMedia = 'vídeo',
    maxAttempts: number = POLL_MAX_ATTEMPTS,
  ): Promise<string> {
    const messages = FAILURE_MESSAGES[media];
    let transientStreak = 0;
    let nextDelayMs = POLL_INTERVAL_MS;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) await this.wait(nextDelayMs);
      nextDelayMs = POLL_INTERVAL_MS;

      let response: Response;
      try {
        response = await this.fetchWithTimeout(
          `${this.baseUrl}/api/v3/predictions/${predictionId}/result`,
          { headers: this.headers() },
          30_000,
        );
      } catch (error) {
        const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        transientStreak++;
        if (transientStreak >= POLL_TRANSIENT_MAX) {
          this.logger.error(`WaveSpeed result unreachable predictionId=${predictionId} after ${transientStreak} tries: ${detail}`);
          throw new ProviderFailureError(messages.unavailable, `network ${detail.slice(0, 200)}`);
        }
        nextDelayMs = transientPollDelayMs(transientStreak, null);
        this.logger.warn(
          `WaveSpeed result network error predictionId=${predictionId} (${transientStreak}/${POLL_TRANSIENT_MAX}), retry in ${nextDelayMs} ms: ${detail.slice(0, 120)}`,
        );
        continue;
      }

      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        if (isTransientPollStatus(response.status)) {
          transientStreak++;
          if (transientStreak < POLL_TRANSIENT_MAX) {
            nextDelayMs = transientPollDelayMs(transientStreak, response.headers.get('retry-after'));
            this.logger.warn(
              `WaveSpeed result status=${response.status} predictionId=${predictionId} (${transientStreak}/${POLL_TRANSIENT_MAX}), retry in ${nextDelayMs} ms`,
            );
            continue;
          }
        }
        this.logger.error(
          `WaveSpeed result failed status=${response.status} predictionId=${predictionId} body=${errorText.slice(0, 200)}`,
        );
        throw new ProviderFailureError(
          messages.unavailable,
          `${response.status} ${errorText.slice(0, 200)}`,
        );
      }
      transientStreak = 0;

      const payload = (await response.json()) as PredictionResultResponse;
      const data = payload.data;
      if (!data) {
        throw new Error(messages.unexpected);
      }

      if (data.status === 'completed') {
        const resultUrl = data.outputs?.[0];
        if (!resultUrl) {
          throw new Error(messages.missingOutput);
        }
        return resultUrl;
      }

      if (data.status === 'failed') {
        this.logger.error(
          `WaveSpeed prediction failed predictionId=${predictionId} error=${data.error ?? 'unknown'}`,
        );
        throw new Error(data.error ?? messages.failed);
      }

      if (FINAL_FAILURE_STATUSES.has(data.status)) {
        this.logger.error(
          `WaveSpeed prediction ended status=${data.status} predictionId=${predictionId} error=${data.error ?? 'none'}`,
        );
        throw new ProviderFailureError(
          messages.failed,
          `status=${data.status}${data.error ? ` ${data.error.slice(0, 200)}` : ''}`,
        );
      }

      this.logger.debug(
        `WaveSpeed prediction ${predictionId} ${data.status} (attempt ${attempt + 1}/${maxAttempts})`,
      );
    }

    throw new Error(messages.tooSlow);
  }

  private wait(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async downloadAndUpload(
    sourceUrl: string,
    generationId: string,
    index: number,
  ): Promise<string> {
    const maxRetries = 3;
    let lastError: Error | undefined;

    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        if (attempt > 0) {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
        }
        const response = await this.fetchWithTimeout(sourceUrl, {}, 120_000);
        if (!response.ok) {
          throw new Error(
            `Failed to download video from WaveSpeed (${response.status}): ${sourceUrl}`,
          );
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        return await this.uploadsService.uploadBuffer(
          buffer,
          `generations/${generationId}`,
          `output_${index}.mp4`,
          'video/mp4',
        );
      } catch (error) {
        lastError = error as Error;
      }
    }

    throw lastError!;
  }

  /** Como o downloadAndUpload, mas para foto: o tipo vem da resposta (a WaveSpeed devolve jpeg, png ou webp). */
  private async downloadAndUploadImage(sourceUrl: string, generationId: string, index: number): Promise<string> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2_000));
        const response = await this.fetchWithTimeout(sourceUrl, {}, 60_000);
        if (!response.ok) throw new Error(`Failed to download image from WaveSpeed (${response.status})`);
        const declared = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        const mimeType = IMAGE_EXTENSIONS[declared] ? declared : 'image/jpeg';
        const buffer = Buffer.from(await response.arrayBuffer());
        if (buffer.length === 0) throw new Error('WaveSpeed devolveu uma foto vazia');
        return await this.uploadsService.uploadBuffer(
          buffer,
          `generations/${generationId}`,
          `output_${index}.${IMAGE_EXTENSIONS[mimeType]}`,
          mimeType,
        );
      } catch (error) {
        lastError = error as Error;
      }
    }
    throw lastError!;
  }

  private async fetchWithTimeout(
    url: string,
    options: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
  }
}
