import { FreeGenerationType } from '@prisma/client';

type EnvLike = Record<string, string | undefined>;

// Sem dependência do Nest nem do Prisma client: o e-mail, o bônus semanal e o webhook leem a mesma regra.
/**
 * C20 (auditoria 29/11, verificação): THEAIMODELAB_QUALITY e THEAIMODELAB_FAST são o Veo 3.1 da Vertex, desligado no
 * catálogo (ai_models is_active=f): 4 das 38 gerações do Pack (e 1 das 6 da Hubla/Hotmart/CartPanda, e os 2 vídeos de
 * boas-vindas do Ultra Basic) não rodavam. Com PP_BUNDLE_LIVE_TYPES=on, a venda NOVA recebe esses tipos em
 * SEEDREAM_LITE, o tipo vivo mais barato (pior caso 135 cr = US$ 0,11 a 0,000805/cr; 4 × = US$ 0,43 no Pack, contra
 * US$ 0 de hoje porque o tipo morto não roda). O total segue 38. Saldo já creditado e grants pendentes NÃO são
 * migrados aqui (decisão do dono: converter no banco, até ~US$ 262 no pior caso, ou esconder).
 */
export const PP_BUNDLE_DEAD_TYPE_SWAP: Readonly<
  Partial<Record<FreeGenerationType, FreeGenerationType>>
> = {
  THEAIMODELAB_QUALITY: 'SEEDREAM_LITE',
  THEAIMODELAB_FAST: 'SEEDREAM_LITE',
};

export function isPpBundleLiveTypesEnabled(
  env: EnvLike = process.env,
): boolean {
  return (env.PP_BUNDLE_LIVE_TYPES ?? '').trim().toLowerCase() === 'on';
}

/** Tipo que a venda nova recebe no lugar de um tipo morto (sem a env, o próprio tipo, como hoje). */
export function liveFreeGenerationType(
  type: FreeGenerationType,
  env: EnvLike = process.env,
): FreeGenerationType {
  if (!isPpBundleLiveTypesEnabled(env)) return type;
  return PP_BUNDLE_DEAD_TYPE_SWAP[type] ?? type;
}
