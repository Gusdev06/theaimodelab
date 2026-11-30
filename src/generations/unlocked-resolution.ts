import { Resolution } from '@prisma/client';

/**
 * O Unlocked roda no Seedream da kie, que não tem 4K (TKT-292, 30/11/2026): o Pro para em `quality: high` (2K) e o
 * 5.5 em `size: 2K`, mas o pedido em "4K" cobrava a linha RES_4K (300 créditos contra 235 do 2K; 146 fotos em 14 dias).
 * Pedido em 4K nesses modelos vira 2K antes do preço, da grátis e da geração: cobra e grava o 2K que de fato sai. Vale
 * para o Unlocked (`sem-censura`), o despir (`deepdeep`, mesmo motor) e a troca de rosto sem censura. Os modelos que
 * entregam 4K de verdade (Nano Banana, GPT Image, troca de rosto comum) não mudam.
 *
 * Desligar: UNLOCKED_CAP_2K=off.
 */
export const UNLOCKED_CAP_ENV = 'UNLOCKED_CAP_2K';

/** Modelos de imagem que rodam no Seedream da kie (saída máxima 2K). */
const SEEDREAM_2K_MODELS: ReadonlySet<string> = new Set([
  'sem-censura',
  'deepdeep',
]);
/** Os mesmos modelos pela variante de cobrança (a estimativa pode chegar só com a variante). */
const SEEDREAM_2K_VARIANTS: ReadonlySet<string> = new Set([
  'SEM_CENSURA',
  'DEEPDEEP',
]);

export function unlockedCapOn(
  flag: string | undefined = process.env[UNLOCKED_CAP_ENV],
): boolean {
  const value = (flag ?? '').trim().toLowerCase();
  return value !== 'off' && value !== 'false';
}

export function isSeedream2kTarget(target: {
  model?: string | null;
  modelVariant?: string | null;
}): boolean {
  return (
    (!!target.model && SEEDREAM_2K_MODELS.has(target.model)) ||
    (!!target.modelVariant && SEEDREAM_2K_VARIANTS.has(target.modelVariant))
  );
}

/** Resolução efetiva de uma imagem: 4K num modelo do Seedream vira 2K. O resto passa intacto. */
export function capSeedreamResolution(
  resolution: Resolution,
  target: { model?: string | null; modelVariant?: string | null },
  flag?: string,
): Resolution {
  if (resolution !== Resolution.RES_4K || !isSeedream2kTarget(target))
    return resolution;
  return unlockedCapOn(flag ?? process.env[UNLOCKED_CAP_ENV])
    ? Resolution.RES_2K
    : resolution;
}

/** Mesma regra para o DTO da troca de rosto ('1K' | '2K' | '4K'): só a sem censura (model_variant SEM_CENSURA). */
export function capFaceSwapResolution<T extends string | undefined>(
  resolution: T,
  nsfw: boolean,
  flag?: string,
): T | '2K' {
  if (!nsfw || resolution !== '4K') return resolution;
  return unlockedCapOn(flag ?? process.env[UNLOCKED_CAP_ENV])
    ? '2K'
    : resolution;
}
