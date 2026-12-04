import { envFlagOn } from '../common/env-flag';
import type { AiModelResponseDto } from './dto/ai-model-response.dto';

export const MODELS_HIDE_PROVIDER_ENV = 'MODELS_HIDE_PROVIDER';

/**
 * Campos internos do catálogo de modelos: quem executa a geração e a nota de operação. O site não mostra nenhum dos
 * dois ao público (usa slug, rótulo, isActive, statusMessage, sortOrder e isGateway).
 */
export const INTERNAL_MODEL_FIELDS = ['provider', 'description'] as const;

export type PublicAiModelView = Omit<
  AiModelResponseDto,
  (typeof INTERNAL_MODEL_FIELDS)[number]
> &
  Partial<Pick<AiModelResponseDto, (typeof INTERNAL_MODEL_FIELDS)[number]>>;

/**
 * A lista que sai para quem pediu. Desligado (MODELS_HIDE_PROVIDER ausente ou != "on"): a mesma de antes, para todo
 * mundo, e `perViewer: false`. Ligado: ADMIN recebe tudo, os demais sem os campos internos, e `perViewer: true` (a
 * resposta varia por conta e não pode ir para cache compartilhado).
 */
export function presentModelsFor(
  models: AiModelResponseDto[],
  role: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { body: AiModelResponseDto[] | PublicAiModelView[]; perViewer: boolean } {
  if (!envFlagOn(MODELS_HIDE_PROVIDER_ENV, env)) {
    return { body: models, perViewer: false };
  }
  if (role === 'ADMIN') return { body: models, perViewer: true };
  return { body: models.map(withoutInternalModelFields), perViewer: true };
}

/** Cópia sem os campos internos (o objeto recebido não muda). */
export function withoutInternalModelFields(
  model: AiModelResponseDto,
): PublicAiModelView {
  const copy: Partial<AiModelResponseDto> = { ...model };
  for (const field of INTERNAL_MODEL_FIELDS) delete copy[field];
  return copy as PublicAiModelView;
}
