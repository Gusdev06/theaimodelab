import { randomInt } from 'crypto';

/**
 * E-08 parcial (TKT-731, TKT-736): grava em `parameters.vos_trace` o que de fato foi ao fornecedor.
 * - TRO-01: modelo pedido pela cliente × modelo que foi no corpo (Veo na kie roda Lite; rótulo e preço não mudam).
 * - TRD-03: o texto foi entregue? (Wan 2.2 Replace na kie não tem campo de prompt.)
 * - TRD-08: seed sorteada, enviada e gravada onde o contrato do fornecedor aceita seed (antes ia -1 fixa, sem registro).
 * Tudo atrás de `VOS_TRACE_PARAMS`, lida na hora da chamada: ausente ou qualquer valor diferente de `on` = desligada,
 * e corpo, resultado e gravação ficam idênticos aos de antes.
 */
export const VOS_TRACE_PARAMS_KEY = 'VOS_TRACE_PARAMS';

/** Chave do rastro dentro de `generation.parameters`. */
export const VOS_TRACE_PARAM = 'vos_trace';

/** Teto da seed aceito pelos contratos lidos (kie Wan 3.0: 0..2147483647; WaveSpeed: inteiro, -1 = aleatório). */
export const VOS_SEED_MAX = 2_147_483_647;

export interface VosTrace {
  /** slug que a cliente escolheu (o que vai em `modelUsed` e na cobrança) */
  requested_model?: string;
  /** modelo que foi no corpo do pedido ao fornecedor */
  effective_model?: string;
  /** false = o fornecedor não recebeu o texto (o campo não existe ou não foi enviado) */
  prompt_delivered?: boolean;
  /** seed que foi no corpo; ausente = nenhuma seed conhecida foi enviada */
  seed?: number;
}

/** Resultado de provedor com o rastro opcional (só existe com a chave ligada). */
export type WithVosTrace<T> = T & { vosTrace?: VosTrace };

interface ConfigReader {
  get<T = string>(key: string, defaultValue?: T): T | undefined;
}

export function vosTraceEnabled(config: ConfigReader): boolean {
  const value = config.get<string>(VOS_TRACE_PARAMS_KEY, 'off');
  return typeof value === 'string' && value.trim().toLowerCase() === 'on';
}

/** Inteiro uniforme em [0, 2147483647]. */
export function randomVosSeed(): number {
  return randomInt(0, VOS_SEED_MAX + 1);
}

function isVosSeed(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= VOS_SEED_MAX
  );
}

export interface VosTraceOptions {
  /** sorteia uma seed e põe no corpo ANTES do envio (só onde o contrato do fornecedor aceita seed) */
  drawSeed?: boolean;
  /** nome do campo de seed no corpo (Veo na kie: `seeds`) */
  seedField?: string;
  requestedModel?: string;
  effectiveModel?: string;
}

/**
 * Chave ligada: (se `drawSeed`) sorteia a seed e grava no `body`, e devolve o rastro do que o `body` leva: prompt
 * entregue, seed válida e os modelos informados. Chave desligada: devolve `undefined` e não toca no `body`.
 * Chamar depois de o corpo estar completo e antes de enviá-lo.
 */
export function vosTraceFor(
  config: ConfigReader,
  body: Record<string, unknown>,
  options: VosTraceOptions = {},
): VosTrace | undefined {
  if (!vosTraceEnabled(config)) return undefined;
  const seedField = options.seedField ?? 'seed';
  if (options.drawSeed) body[seedField] = randomVosSeed();
  const seed = body[seedField];
  return {
    ...(options.requestedModel
      ? { requested_model: options.requestedModel }
      : {}),
    ...(options.effectiveModel
      ? { effective_model: options.effectiveModel }
      : {}),
    prompt_delivered:
      typeof body.prompt === 'string' && body.prompt.trim().length > 0,
    ...(isVosSeed(seed) ? { seed } : {}),
  };
}

/** Anexa o rastro ao resultado do provedor; sem rastro, devolve o mesmo objeto (igual ao de antes). */
export function withVosTrace<T extends object>(
  result: T,
  trace: VosTrace | undefined,
): WithVosTrace<T> {
  return trace ? { ...result, vosTrace: trace } : result;
}

/**
 * Rastro a gravar na conclusão: só com a chave ligada NA HORA da gravação e com rastro válido no resultado.
 * Desligada = `undefined` (a conclusão grava exatamente o que gravava antes).
 */
export function vosTraceToPersist(
  config: ConfigReader,
  result: object,
): VosTrace | undefined {
  if (!vosTraceEnabled(config)) return undefined;
  const trace = (result as { vosTrace?: unknown }).vosTrace;
  if (!trace || typeof trace !== 'object' || Array.isArray(trace))
    return undefined;
  return trace as VosTrace;
}

/** `parameters` + rastro, mesclando com um `vos_trace` que já exista; nunca troca o objeto inteiro. */
export function mergeVosTraceParams(
  parameters: Record<string, unknown>,
  trace: VosTrace | undefined,
): Record<string, unknown> {
  if (!trace) return parameters;
  const current = parameters[VOS_TRACE_PARAM];
  const previous =
    current && typeof current === 'object' && !Array.isArray(current)
      ? (current as Record<string, unknown>)
      : {};
  return { ...parameters, [VOS_TRACE_PARAM]: { ...previous, ...trace } };
}
