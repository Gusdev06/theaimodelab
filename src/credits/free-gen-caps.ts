import { FreeGenerationType, Resolution } from '@prisma/client';

/**
 * Teto da geração GRÁTIS por modelo (auditoria de brindes 29/11, C4, com os tetos da verificação). Molde:
 * wanFreeOnLtxType, que já limita a grátis do Wan a um LTX de até 5 s em 480p/720p.
 *
 * Sem teto, a grátis do Pack saía no pedido mais caro de cada modelo (Motion Control 30 s 1080p = 10.200 cr,
 * Veo theaimodelab 4K × 4 amostras = 13.340 cr, Veo kie 4K, Grok 30 s). freeGenWithinCap é a função ÚNICA que decide
 * se o pedido cabe na grátis; o estimador (estimateCost, o "Grátis" da tela) e a geração (resolveFreeGenForRequest e
 * checkVeoAccess) chamam a mesma. Fora do teto: NÃO é grátis, a cota não é consumida e a geração cobra normal
 * (a tela mostra "{n} créditos"). Nada de clamp silencioso.
 *
 * Tetos (valor = padrão da própria tela; custo igual ao do padrão):
 *   - imagem (NB2, NB Pro, GPT Image, Seedream, Sem Censura, DeepDeep): até 2K (1K vira 2K pelo TKT-291);
 *   - Veo theaimodelab (THEAIMODELAB_FAST e _QUALITY): até 1080p, duração livre (preço fixo), sample_count = 1;
 *   - Veo kie (VEO_FAST e VEO_MAX): até 1080p, 8 s (fixo); 4K cobra normal;
 *   - Gemini Omni: até 1080p, até 8 s, sem vídeo de entrada;
 *   - Grok Imagine: até 720p, até 6 s (o mínimo do modelo);
 *   - Kling V3 Turbo: até 720p, até 5 s;
 *   - Motion Control: até 720p, vídeo de referência de até 5 s;
 *   - LTX no lugar do Wan (COMFYDEPLOY_WAN): já tem teto próprio (wanFreeOnLtxType), não muda aqui.
 * Tipos que a verificação não cita (Seedance, face swap, try-on, upscale) seguem sem teto, como hoje.
 *
 * Envs: ligado por padrão (a verificação manda). FREE_GEN_CAP=off desliga sem deploy de código.
 * FREE_GEN_MAX_SECONDS afina o teto de 5 s (Kling e Motion Control); nunca mexe no 6 s do Grok nem no 8 s do Veo/Omni.
 */

type EnvLike = Record<string, string | undefined>;

export interface FreeGenRequestShape {
  resolution?: string | null;
  durationSeconds?: number | null;
  sampleCount?: number | null;
  hasVideoInput?: boolean | null;
}

/** Duração fixa do Veo kie: o pedido não escolhe, o clipe sai com 8 s. */
export const VEO_FIXED_SECONDS = 8;
export const FREE_GEN_DEFAULT_SHORT_SECONDS = 5;

interface FreeGenCap {
  /** resoluções aceitas na grátis; ausente = qualquer uma */
  resolutions?: ReadonlySet<string>;
  /** duração máxima em segundos; 'short' = FREE_GEN_MAX_SECONDS (padrão 5); ausente = livre */
  maxSeconds?: number | 'short';
  /** máximo de amostras por pedido */
  maxSamples?: number;
  /** pedido com vídeo de entrada não é grátis */
  noVideoInput?: boolean;
}

const UP_TO_720P: ReadonlySet<string> = new Set<string>([Resolution.RES_480P, Resolution.RES_720P]);
const UP_TO_1080P: ReadonlySet<string> = new Set<string>([
  Resolution.RES_480P,
  Resolution.RES_720P,
  Resolution.RES_1080P,
]);
const IMAGE_UP_TO_2K: ReadonlySet<string> = new Set<string>([Resolution.RES_1K, Resolution.RES_2K]);

const IMAGE_CAP: FreeGenCap = { resolutions: IMAGE_UP_TO_2K };

export const FREE_GEN_CAP_BY_TYPE: Readonly<Partial<Record<FreeGenerationType, FreeGenCap>>> = {
  [FreeGenerationType.NB2]: IMAGE_CAP,
  [FreeGenerationType.NB_PRO]: IMAGE_CAP,
  [FreeGenerationType.GPT_IMAGE_2]: IMAGE_CAP,
  [FreeGenerationType.GPT_IMAGE_2_5]: IMAGE_CAP,
  [FreeGenerationType.SEEDREAM_LITE]: IMAGE_CAP,
  [FreeGenerationType.SEM_CENSURA]: IMAGE_CAP,
  [FreeGenerationType.DEEPDEEP]: IMAGE_CAP,
  [FreeGenerationType.THEAIMODELAB_FAST]: { resolutions: UP_TO_1080P, maxSamples: 1 },
  [FreeGenerationType.THEAIMODELAB_QUALITY]: { resolutions: UP_TO_1080P, maxSamples: 1 },
  [FreeGenerationType.VEO_FAST]: { resolutions: UP_TO_1080P, maxSeconds: VEO_FIXED_SECONDS },
  [FreeGenerationType.VEO_MAX]: { resolutions: UP_TO_1080P, maxSeconds: VEO_FIXED_SECONDS },
  [FreeGenerationType.GEMINI_OMNI]: { resolutions: UP_TO_1080P, maxSeconds: 8, noVideoInput: true },
  [FreeGenerationType.GROK_IMAGINE]: { resolutions: UP_TO_720P, maxSeconds: 6 },
  [FreeGenerationType.KLING_V3_TURBO]: { resolutions: UP_TO_720P, maxSeconds: 'short' },
  [FreeGenerationType.MOTION_CONTROL]: { resolutions: UP_TO_720P, maxSeconds: 'short' },
};

/** '720p', '2K' e afins (motion control, face swap) viram o enum do banco. */
function normalizeResolution(value: string | null | undefined): string | null {
  if (!value) return null;
  const raw = String(value).trim().toUpperCase();
  if (!raw) return null;
  return raw.startsWith('RES_') ? raw : `RES_${raw}`;
}

export function isFreeGenCapEnabled(env: EnvLike = process.env): boolean {
  const value = (env.FREE_GEN_CAP ?? '').trim().toLowerCase();
  return value !== 'off' && value !== 'false' && value !== '0';
}

export function freeGenShortMaxSeconds(env: EnvLike = process.env): number {
  const parsed = Number.parseInt((env.FREE_GEN_MAX_SECONDS ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : FREE_GEN_DEFAULT_SHORT_SECONDS;
}

/**
 * Duração máxima da grátis deste tipo (segundos), para a tela dizer "Grátis até 5 s"; null = sem teto de duração ou
 * FREE_GEN_CAP=off. Motion Control: antes do upload a tela estima com 5 s (MotionControlPanel videoDuration padrão)
 * e mostra "Grátis"; o vídeo real de 10 s reestima e cobra. Com este número a tela avisa antes do upload.
 */
export function freeGenCapMaxSeconds(freeType: FreeGenerationType, env: EnvLike = process.env): number | null {
  if (!isFreeGenCapEnabled(env)) return null;
  const cap = FREE_GEN_CAP_BY_TYPE[freeType];
  if (!cap || cap.maxSeconds === undefined) return null;
  return cap.maxSeconds === 'short' ? freeGenShortMaxSeconds(env) : cap.maxSeconds;
}

/**
 * O pedido cabe na grátis deste tipo? Função única do estimador e da geração. Sempre true com FREE_GEN_CAP=off.
 * Dado que o pedido não informa (resolução, duração) não barra: vale o padrão do modelo, que está dentro do teto.
 */
export function freeGenWithinCap(
  freeType: FreeGenerationType,
  _modelVariant: string | null | undefined,
  request: FreeGenRequestShape | undefined,
  env: EnvLike = process.env,
): boolean {
  if (!isFreeGenCapEnabled(env)) return true;
  const cap = FREE_GEN_CAP_BY_TYPE[freeType];
  if (!cap) return true;

  const resolution = normalizeResolution(request?.resolution);
  if (cap.resolutions && resolution && !cap.resolutions.has(resolution)) return false;

  if (cap.maxSeconds !== undefined) {
    const seconds = request?.durationSeconds;
    const limit = cap.maxSeconds === 'short' ? freeGenShortMaxSeconds(env) : cap.maxSeconds;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > limit) return false;
  }

  if (cap.maxSamples !== undefined) {
    const samples = request?.sampleCount;
    if (typeof samples === 'number' && Number.isFinite(samples) && samples > cap.maxSamples) return false;
  }

  if (cap.noVideoInput && request?.hasVideoInput === true) return false;

  return true;
}

/** Ordem das resoluções, da menor para a maior (para dizer o teto em 1 número na tela). */
const RESOLUTION_ORDER: readonly string[] = [
  Resolution.RES_480P,
  Resolution.RES_720P,
  Resolution.RES_1080P,
  Resolution.RES_1K,
  Resolution.RES_2K,
  Resolution.RES_3K,
  Resolution.RES_4K,
];

/**
 * O teto da grátis deste tipo em 2 números para a tela ("o grátis vale até 720p / 5 s"): a maior resolução aceita e a
 * duração máxima. null quando o tipo não tem teto (ou FREE_GEN_CAP=off). Lido pelo site (lib/free-gen-cap.ts).
 */
export function freeGenCapSummary(
  freeType: FreeGenerationType,
  env: EnvLike = process.env,
): { maxResolution: string | null; maxSeconds: number | null } | null {
  if (!isFreeGenCapEnabled(env)) return null;
  const cap = FREE_GEN_CAP_BY_TYPE[freeType];
  if (!cap) return null;
  let maxResolution: string | null = null;
  if (cap.resolutions) {
    for (const res of RESOLUTION_ORDER) if (cap.resolutions.has(res)) maxResolution = res;
  }
  return { maxResolution, maxSeconds: freeGenCapMaxSeconds(freeType, env) };
}
