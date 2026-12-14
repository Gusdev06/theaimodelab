export const GENERATION_QUEUE = 'generation';
export const GENERATION_UNLIMITED_QUEUE = 'generation-unlimited';

export enum GenerationJobName {
  IMAGE = 'image',
  IMAGE_WITH_FALLBACK = 'image-with-fallback',
  IMAGE_NANO_BANANA = 'image-nano-banana',
  TEXT_TO_VIDEO = 'text-to-video',
  IMAGE_TO_VIDEO = 'image-to-video',
  REFERENCE_VIDEO = 'reference-video',
  MOTION_CONTROL = 'motion-control',
  VIRTUAL_TRY_ON = 'virtual-try-on',
  FACE_SWAP = 'face-swap',
  TEXT_TO_VIDEO_KIE = 'text-to-video-kie',
  IMAGE_TO_VIDEO_KIE = 'image-to-video-kie',
  REFERENCE_TO_VIDEO_KIE = 'reference-to-video-kie',
  IMAGE_TO_VIDEO_GROK = 'image-to-video-grok',
  TEXT_TO_VIDEO_GROK = 'text-to-video-grok',
  OMNI_VIDEO = 'omni-video',
  SEEDANCE_VIDEO = 'seedance-video',
  KLING_IMAGE_TO_VIDEO = 'kling-image-to-video',
  COMFYDEPLOY_IMAGE_TO_VIDEO = 'comfydeploy-image-to-video',
  WAVESPEED_IMAGE_TO_VIDEO = 'wavespeed-image-to-video',
  WAVESPEED_SEEDANCE_IMAGE_TO_VIDEO = 'wavespeed-seedance-image-to-video',
  MINIMAX_H3_TEXT_TO_VIDEO = 'minimax-h3-text-to-video',
  MINIMAX_H3_IMAGE_TO_VIDEO = 'minimax-h3-image-to-video',
  MINIMAX_H3_REFERENCE_TO_VIDEO = 'minimax-h3-reference-to-video',
}

interface BaseJobData {
  generationId: string;
  userId: string;
  creditsConsumed: number;
  usedFreeGeneration?: boolean;
}

export interface ImageJobData extends BaseJobData {
  prompt: string;
  model: string;
  resolution: string;
  aspectRatio?: string;
  mimeType?: string;
  hasInputImages: boolean;
}

export interface ImageNanoBananaJobData extends BaseJobData {
  prompt: string;
  model: string;
  resolution: string;
  aspectRatio?: string;
  outputFormat?: string;
  googleSearch?: boolean;
  imageUrls?: string[];
}

export interface TextToVideoJobData extends BaseJobData {
  prompt: string;
  model: string;
  resolution: string;
  durationSeconds?: number;
  aspectRatio?: string;
  generateAudio: boolean;
  sampleCount?: number;
  negativePrompt?: string;
}

export interface ImageToVideoJobData extends TextToVideoJobData {
  resolvedModel: string;
}

export interface ReferenceVideoJobData extends TextToVideoJobData {
  resolvedModel: string;
}

export interface MotionControlJobData extends BaseJobData {
  videoUrl: string;
  imageUrl: string;
  resolution: string;
  /** ausente = 'kling' (jobs enfileirados antes do Wan) */
  engine?: 'kling' | 'wan-replace' | 'wan-animate' | 'wan3-reference' | 'head-swap';
  /** só no Wan 3.0: duração do vídeo de referência, para a saída ter o mesmo tamanho */
  durationSeconds?: number;
  /** só no Wan */
  prompt?: string | null;
  /** tamanho dos arquivos enviados: a kie só aceita até 10 MB cada (ausente = jobs antigos, vão à WaveSpeed) */
  videoBytes?: number;
  imageBytes?: number;
  /** só no Wan 3.0: fotos das outras pessoas da cena ("Image 2", "Image 3"), URLs públicas na ordem */
  extraImageUrls?: string[];
  /** só no Wan 3.0: amostra da voz da modelo (WAV público, até 14,5 s), vai à kie como "Audio 1" */
  voiceAudioUrl?: string;
  /** só no Wan 3.0: a frase que ela fala no vídeo */
  speechText?: string | null;
  /**
   * Reserva do desvio (generation-fallback): a troca de pessoa roda SÓ na kie, sem cair na WaveSpeed (que proíbe
   * explícito, TKT-265). Só vale com `engine: 'wan-replace'`.
   */
  providerLock?: 'kie';
}

export interface VirtualTryOnJobData extends BaseJobData {
  prompt: string;
  model: string;
  resolution: string;
  aspectRatio?: string;
  mimeType?: string;
}

export interface FaceSwapJobData extends BaseJobData {
  sourceImageUrl: string;
  targetImageUrl: string;
  resolution: string;
  // Unlocked (NSFW): quando true, roda o face swap pelo Seedream sem censura.
  nsfw?: boolean;
}

export interface TextToVideoKieJobData extends BaseJobData {
  prompt: string;
  model: string;
  resolution: string;
  aspectRatio?: string;
  generateAudio: boolean;
  seed?: number;
}

export interface ImageToVideoKieJobData extends TextToVideoKieJobData {
  imageUrls: string[];
}

export interface ReferenceToVideoKieJobData extends TextToVideoKieJobData {
  imageUrls: string[];
}

export interface ImageToVideoGrokJobData extends BaseJobData {
  prompt?: string;
  resolution: string;
  durationSeconds: number;
  aspectRatio?: string;
  imageUrls: string[];
  mode?: 'fun' | 'normal' | 'spicy';
}

export interface TextToVideoGrokJobData extends BaseJobData {
  prompt: string;
  resolution: string;
  durationSeconds: number;
  aspectRatio?: string;
  mode?: 'fun' | 'normal' | 'spicy';
}

export interface OmniVideoClipData {
  url: string;
  start: number;
  ends: number;
}

export interface OmniVideoJobData extends BaseJobData {
  prompt: string;
  resolution: string;
  durationSeconds: number;
  aspectRatio?: string;
  imageUrls?: string[];
  videoList?: OmniVideoClipData[];
  hasVideoInput: boolean;
}

export interface SeedanceVideoJobData extends BaseJobData {
  prompt: string;
  /** Modelo KIE: 'bytedance/seedance-2' (default) ou 'bytedance/seedance-2-5'. */
  modelId?: 'bytedance/seedance-2' | 'bytedance/seedance-2-5';
  resolution: string;
  durationSeconds: number;
  aspectRatio?: string;
  referenceImageUrls?: string[];
  referenceVideoUrls?: string[];
  referenceAudioUrls?: string[];
  /** Só Seedance 2.5. */
  firstFrameUrl?: string;
  lastFrameUrl?: string;
  webSearch?: boolean;
  generateAudio: boolean;
  hasVideoInput: boolean;
}

export interface KlingImageToVideoJobData extends BaseJobData {
  prompt?: string;
  resolution: string;
  durationSeconds: number;
  imageUrls: string[];
  /** Proporção do vídeo: '16:9' | '9:16' | '1:1' (UI ou detectada da imagem). */
  aspectRatio: string;
  /** Gerar com áudio nativo (Kling V3 Turbo inclui áudio sem custo extra). */
  generateAudio: boolean;
}

export interface ComfyDeployImageToVideoJobData extends BaseJobData {
  prompt: string;
  resolution: string;
  durationSeconds: number;
  imageUrl: string;
}

export interface WavespeedImageToVideoJobData extends BaseJobData {
  prompt: string;
  /** Resolução DB (RES_480P | RES_720P | RES_1080P). */
  resolution: string;
  durationSeconds: number;
  imageUrl: string;
  /** Preset LTX: 'tuned' (recomendado) | 'original'. */
  preset?: 'tuned' | 'original';
}

export interface WavespeedSeedanceImageToVideoJobData extends BaseJobData {
  prompt: string;
  /** Resolução DB (RES_480P | RES_720P | RES_1080P | RES_4K). */
  resolution: string;
  durationSeconds: number;
  imageUrl: string;
  /** Proporção do vídeo (opcional — Seedance adapta à imagem se ausente). */
  aspectRatio?: string;
  /** Áudio nativo (Seedance 2.0 Fast suporta; muda o custo). */
  generateAudio: boolean;
}

// MiniMax H3 — resolução DB é RES_480P ou RES_720P (RES_720P mapeia p/ '768p'
// no provider). Áudio nativo sempre on (generateAudio sempre true).
/**
 * `providerLock: 'kie'` = o H3 roda SÓ na kie, sem desvio para a WaveSpeed (que proíbe explícito, TKT-265). Vem do
 * plano de desvio (generation-fallback.ts) quando o motivo é bloqueio de conteúdo ou o pedido leva mídia da cliente.
 */
export type MinimaxH3ProviderLock = 'kie';

export interface MinimaxH3TextToVideoJobData extends BaseJobData {
  prompt: string;
  resolution: string;
  durationSeconds: number;
  aspectRatio?: string;
  generateAudio: boolean;
  providerLock?: MinimaxH3ProviderLock;
}

export interface MinimaxH3ImageToVideoJobData extends BaseJobData {
  prompt: string;
  resolution: string;
  durationSeconds: number;
  imageUrl: string;
  lastImageUrl?: string;
  generateAudio: boolean;
  providerLock?: MinimaxH3ProviderLock;
}

export interface MinimaxH3ReferenceToVideoJobData extends BaseJobData {
  prompt: string;
  resolution: string;
  durationSeconds: number;
  aspectRatio?: string;
  referenceImageUrls?: string[];
  referenceVideoUrls?: string[];
  referenceAudioUrls?: string[];
  generateAudio: boolean;
}


// Audio job shapes — no longer queued via BullMQ. Kept here as parameter
// types for the GenerationProcessor's runTextToSpeechDirectly /
// runVoiceCloneDirectly methods, which are invoked synchronously
// (fire-and-forget) from generations.service.
/** Avatar falante: texto → TTS (voz da plataforma) → OmniHuman 2.0 com a foto; roda direto, sem fila (como o TTS). */
export interface TalkingAvatarJobData extends BaseJobData {
  imageUrl: string;
  text: string;
  voiceId: string;
  language?: string;
  speed?: number;
}

/** Ângulos (Qwen Multiple Angles): a saída guardada da geração de origem vista de outro ângulo; roda direto, sem fila. */
export interface MultipleAnglesJobData extends BaseJobData {
  /** URL pública da NOSSA cópia da foto de origem (nunca bytes do pedido) */
  imageUrl: string;
  horizontalAngle: number;
  verticalAngle: number;
  distance: number;
}

export interface TextToSpeechJobData extends BaseJobData {
  text: string;
  voiceId: string;
  language?: string;
  speed?: number;
}

export interface VoiceCloneJobData extends BaseJobData {
  text: string;
  audioUrl: string;
  language?: string;
}

export type GenerationJobData =
  | ImageJobData
  | ImageNanoBananaJobData
  | TextToVideoJobData
  | ImageToVideoJobData
  | ReferenceVideoJobData
  | MotionControlJobData
  | VirtualTryOnJobData
  | FaceSwapJobData
  | TextToVideoKieJobData
  | ImageToVideoKieJobData
  | ReferenceToVideoKieJobData
  | ImageToVideoGrokJobData
  | TextToVideoGrokJobData
  | OmniVideoJobData
  | SeedanceVideoJobData
  | KlingImageToVideoJobData
  | ComfyDeployImageToVideoJobData
  | WavespeedImageToVideoJobData
  | WavespeedSeedanceImageToVideoJobData
  | MinimaxH3TextToVideoJobData
  | MinimaxH3ImageToVideoJobData
  | MinimaxH3ReferenceToVideoJobData;

export const IMAGE_JOB_TIMEOUT = 5 * 60 * 1000; // 5 min
export const VIDEO_JOB_TIMEOUT = 12 * 60 * 1000; // 12 min
