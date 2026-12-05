import { FreeGenerationType } from '@prisma/client';

/**
 * TKT-496 · grátis do Veo 3.1 antigo valem no Veo 3 Fast da kie.
 *
 * O Pack (PERFECTPAY_COURSE_BUNDLE), as boas-vindas do Ultra Basic e os bundles da Hubla/Hotmart/CartPanda entregam
 * grátis do THEAIMODELAB_FAST e do THEAIMODELAB_QUALITY, que rodavam no provedor próprio do Veo 3.1, desligado no
 * catálogo (theaimodelab-fast/-quality is_active = false). Em 05/12: 1.698 contas com 3.331 e 1.592 com 3.184 grátis
 * paradas; o Pack prometia 38 e entregava 34. Molde: TKT-382 (a grátis do Wan desligado vale no LTX).
 *
 * Regra: um pedido do Veo 3 Fast (VEO_FAST, kie) dentro do teto da grátis do VEO_FAST (até 1080p, 8 s; free-gen-caps)
 * consome, nesta ordem, a grátis própria do VEO_FAST, a Fast antiga e a Quality antiga. O saldo mostrado à cliente
 * soma as antigas no VEO_FAST (é onde elas valem) e zera as antigas, para o site não precisar mudar.
 *
 * Custo (prejuízo zero): Veo 3 Fast na kie = US$ 0,40 por vídeo de 8 s até 1080p (o Veo próprio vendido custava
 * US$ 0,80 no Fast e US$ 3,20 no Quality). A Quality antiga vai para o Fast, não para o Veo 3 Quality da kie
 * (US$ 2,00): com ela o pior caso do Pack com afiliada de 35% ficava negativo. Pior caso a mais por Pack: 4 × 0,40.
 *
 * VEO_LEGACY_FREE_ON_KIE=off desliga sem deploy de código (volta ao comportamento de antes: antigas paradas).
 */

type EnvLike = Record<string, string | undefined>;

export const VEO_LEGACY_FREE_TYPES: readonly FreeGenerationType[] = [
  FreeGenerationType.THEAIMODELAB_FAST,
  FreeGenerationType.THEAIMODELAB_QUALITY,
];

/** Ordem de consumo de um pedido grátis do Veo 3 Fast (kie) com a chave ligada. */
export const VEO_FAST_FREE_SOURCES: readonly FreeGenerationType[] = [
  FreeGenerationType.VEO_FAST,
  ...VEO_LEGACY_FREE_TYPES,
];

export function isVeoLegacyFreeOnKieEnabled(env: EnvLike = process.env): boolean {
  const value = (env.VEO_LEGACY_FREE_ON_KIE ?? '').trim().toLowerCase();
  return value !== 'off' && value !== 'false' && value !== '0';
}

/** Tipos de grátis que pagam um pedido deste tipo, na ordem em que são consumidos. */
export function freeGenerationSources(
  primary: FreeGenerationType,
  env: EnvLike = process.env,
): readonly FreeGenerationType[] {
  if (primary === FreeGenerationType.VEO_FAST && isVeoLegacyFreeOnKieEnabled(env)) {
    return VEO_FAST_FREE_SOURCES;
  }
  return [primary];
}

/** Saldo de grátis visto pela cliente: as antigas somam no VEO_FAST e aparecem zeradas. Não altera o objeto recebido. */
export function foldVeoLegacyFree<T extends Partial<Record<FreeGenerationType, number>>>(
  freeGenerations: T,
  env: EnvLike = process.env,
): T {
  if (!isVeoLegacyFreeOnKieEnabled(env)) return freeGenerations;
  let legacy = 0;
  for (const type of VEO_LEGACY_FREE_TYPES) legacy += Math.max(0, freeGenerations[type] ?? 0);
  if (legacy === 0) return freeGenerations;
  const folded: T = { ...freeGenerations };
  for (const type of VEO_LEGACY_FREE_TYPES) (folded as Record<string, number>)[type] = 0;
  (folded as Record<string, number>)[FreeGenerationType.VEO_FAST] =
    Math.max(0, freeGenerations[FreeGenerationType.VEO_FAST] ?? 0) + legacy;
  return folded;
}
