import { FreeGenerationType, Resolution } from '@prisma/client';

/**
 * Teto da geração GRÁTIS (auditoria de brindes 29/11, C4). Molde: WAN_FREE_ON_LTX, que já limita a grátis do Wan a um
 * LTX de até 5 s em 480p/720p.
 *
 * Sem teto, a grátis do Pack saía no pedido mais caro de cada modelo (Grok 30 s 1080p, Kling 15 s, Veo 4K). Com
 * FREE_GEN_CAPS=on, a grátis só é usada quando o pedido cabe no teto; fora dele a geração é cobrada normal (a tela
 * mostra "{n} créditos", porque a estimativa segue a mesma regra):
 *   - vídeo: até FREE_GEN_MAX_SECONDS (padrão 5) e no máximo 720p. Modelo cujo mínimo passa de 5 s vale no mínimo
 *     dele, para a grátis nunca virar impossível de usar: Grok Imagine 6 s e Veo 8 s (o Veo só gera clipe fixo de
 *     8 s; exceção de propósito: Veo Fast 720p = 1.920 cr, o mesmo preço em 720p e 1080p);
 *   - imagem: no máximo 2K (o Unlocked 2K é o produto; 3K e 4K são cobrados);
 *   - tipos caros (FREE_GEN_BLOCKED_TYPES, padrão VEO_MAX e THEAIMODELAB_QUALITY) não saem de graça NO TIPO deles: o
 *     saldo vira o do substituto (FREE_GEN_BLOCKED_SUBSTITUTE: VEO_MAX → NB2, QUALITY → SEEDREAM_LITE). O saldo
 *     mostra a soma no substituto e a geração do substituto consome o saldo do tipo travado quando o dele acaba, para
 *     a cliente nunca ver um brinde que não consegue usar nem perder o que já tinha. Pior caso: VEO_MAX 720p é
 *     6.700 cr (US$ 5,39 a 0,000805/cr) e NB2 2K é 200 cr (US$ 0,16).
 * Sem a env (ou com outro valor), nada muda.
 */

type EnvLike = Record<string, string | undefined>;

export interface FreeGenRequestShape {
  resolution?: string | null;
  durationSeconds?: number | null;
}

export const FREE_GEN_DEFAULT_MAX_SECONDS = 5;
export const FREE_GEN_DEFAULT_BLOCKED_TYPES: readonly FreeGenerationType[] = [
  FreeGenerationType.VEO_MAX,
  FreeGenerationType.THEAIMODELAB_QUALITY,
];

const VIDEO_FREE_TYPES: ReadonlySet<FreeGenerationType> = new Set<FreeGenerationType>([
  FreeGenerationType.THEAIMODELAB_FAST,
  FreeGenerationType.THEAIMODELAB_QUALITY,
  FreeGenerationType.VEO_FAST,
  FreeGenerationType.VEO_MAX,
  FreeGenerationType.GROK_IMAGINE,
  FreeGenerationType.GEMINI_OMNI,
  FreeGenerationType.SEEDANCE_2,
  FreeGenerationType.SEEDANCE_2_5,
  FreeGenerationType.KLING_V3_TURBO,
  FreeGenerationType.COMFYDEPLOY_WAN,
  FreeGenerationType.MOTION_CONTROL,
]);

/** Duração fixa do Veo (kie e Vertex): o pedido não escolhe, o clipe sai com 8 s. */
export const VEO_FIXED_SECONDS = 8;

/** Menor duração que o modelo aceita, quando passa do teto (o DTO do Grok Imagine exige 6 s; o Veo é fixo em 8 s). */
const MODEL_MIN_SECONDS: Partial<Record<FreeGenerationType, number>> = {
  [FreeGenerationType.GROK_IMAGINE]: 6,
  [FreeGenerationType.VEO_FAST]: VEO_FIXED_SECONDS,
  [FreeGenerationType.VEO_MAX]: VEO_FIXED_SECONDS,
  [FreeGenerationType.THEAIMODELAB_FAST]: VEO_FIXED_SECONDS,
  [FreeGenerationType.THEAIMODELAB_QUALITY]: VEO_FIXED_SECONDS,
};

/** Para onde vai o saldo de um tipo travado pelo teto (tipo travado fora do mapa vai para NB2). */
export const FREE_GEN_BLOCKED_SUBSTITUTE: Readonly<Partial<Record<FreeGenerationType, FreeGenerationType>>> = {
  [FreeGenerationType.VEO_MAX]: FreeGenerationType.NB2,
  [FreeGenerationType.THEAIMODELAB_QUALITY]: FreeGenerationType.SEEDREAM_LITE,
};
const DEFAULT_BLOCKED_SUBSTITUTE = FreeGenerationType.NB2;

const VIDEO_ALLOWED_RESOLUTIONS: ReadonlySet<string> = new Set<string>([
  Resolution.RES_480P,
  Resolution.RES_720P,
]);
const IMAGE_BLOCKED_RESOLUTIONS: ReadonlySet<string> = new Set<string>([
  Resolution.RES_3K,
  Resolution.RES_4K,
]);

/** '720p', '2K' e afins (motion control, face swap) viram o enum do banco. */
function normalizeResolution(value: string | null | undefined): string | null {
  if (!value) return null;
  const raw = String(value).trim().toUpperCase();
  if (raw.startsWith('RES_')) return raw;
  return `RES_${raw}`;
}

export function isFreeGenCapsEnabled(env: EnvLike = process.env): boolean {
  return (env.FREE_GEN_CAPS ?? '').trim().toLowerCase() === 'on';
}

export function freeGenMaxSeconds(env: EnvLike = process.env): number {
  const parsed = Number.parseInt((env.FREE_GEN_MAX_SECONDS ?? '').trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : FREE_GEN_DEFAULT_MAX_SECONDS;
}

export function freeGenBlockedTypes(env: EnvLike = process.env): ReadonlySet<string> {
  const raw = env.FREE_GEN_BLOCKED_TYPES;
  if (raw === undefined) return new Set<string>(FREE_GEN_DEFAULT_BLOCKED_TYPES);
  return new Set(
    raw
      .split(',')
      .map((item) => item.trim().toUpperCase())
      .filter(Boolean),
  );
}

/** O pedido pode usar a grátis deste tipo? Sempre true com FREE_GEN_CAPS desligado. */
export function freeGenWithinCaps(
  freeType: FreeGenerationType,
  request: FreeGenRequestShape | undefined,
  env: EnvLike = process.env,
): boolean {
  if (!isFreeGenCapsEnabled(env)) return true;
  if (freeGenBlockedTypes(env).has(freeType)) return false;

  const resolution = normalizeResolution(request?.resolution);
  if (VIDEO_FREE_TYPES.has(freeType)) {
    if (resolution && !VIDEO_ALLOWED_RESOLUTIONS.has(resolution)) return false;
    const seconds = request?.durationSeconds;
    if (typeof seconds === 'number' && Number.isFinite(seconds)) {
      const limit = Math.max(freeGenMaxSeconds(env), MODEL_MIN_SECONDS[freeType] ?? 0);
      if (seconds > limit) return false;
    }
    return true;
  }

  return !(resolution && IMAGE_BLOCKED_RESOLUTIONS.has(resolution));
}

/** Substituto vivo de um tipo travado; null quando o substituto também está travado. */
export function freeGenSubstituteFor(
  blockedType: FreeGenerationType,
  env: EnvLike = process.env,
): FreeGenerationType | null {
  const substitute = FREE_GEN_BLOCKED_SUBSTITUTE[blockedType] ?? DEFAULT_BLOCKED_SUBSTITUTE;
  if (substitute === blockedType || freeGenBlockedTypes(env).has(substitute)) return null;
  return substitute;
}

/**
 * Saldos que a geração deste tipo pode consumir, na ordem: o próprio tipo e depois os travados que caem nele.
 * Com FREE_GEN_CAPS desligado, só o próprio tipo (igual hoje).
 */
export function freeGenFallbackTypes(
  freeType: FreeGenerationType,
  env: EnvLike = process.env,
): FreeGenerationType[] {
  if (!isFreeGenCapsEnabled(env)) return [freeType];
  const blocked = freeGenBlockedTypes(env);
  if (blocked.has(freeType)) return [freeType];
  const fallbacks = Object.values(FreeGenerationType).filter(
    (type) => type !== freeType && blocked.has(type) && freeGenSubstituteFor(type, env) === freeType,
  );
  return [freeType, ...fallbacks];
}

/** Saldo como a cliente vê: com o teto ligado, o tipo travado aparece somado no substituto (e zerado no dele). */
export function foldBlockedFreeGenerations<T extends Partial<Record<FreeGenerationType, number>>>(
  freeGenerations: T,
  env: EnvLike = process.env,
): T {
  if (!isFreeGenCapsEnabled(env)) return freeGenerations;
  const folded: Partial<Record<FreeGenerationType, number>> = { ...freeGenerations };
  for (const blockedType of freeGenBlockedTypes(env)) {
    const type = blockedType as FreeGenerationType;
    const amount = folded[type] ?? 0;
    if (amount <= 0) continue;
    const substitute = freeGenSubstituteFor(type, env);
    if (!substitute) continue;
    folded[substitute] = (folded[substitute] ?? 0) + amount;
    folded[type] = 0;
  }
  return folded as T;
}
