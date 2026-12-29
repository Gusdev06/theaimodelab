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
  /**
   * false = o fornecedor não recebeu o texto (o campo não existe ou não foi enviado); true = o texto foi no corpo.
   * AUSENTE = DESCONHECIDO: só os caminhos rastreados gravam (Veo, Wan 2.2 Replace e Wan 3.0 na kie; Wan 2.2 Animate,
   * Wan 3.0 R2V, H3 R2V e head-swap na WaveSpeed). Kling, LTX, Seedance, H3 T2V/I2V e o Replace legado não gravam
   * `vos_trace`: quem lê o banco não pode tomar a falta do campo como "entregue".
   */
  prompt_delivered?: boolean;
  /** seed que foi no corpo; ausente = desconhecida (nenhuma seed conhecida foi enviada ou o caminho não é rastreado) */
  seed?: number;
  /**
   * seed de cada previsão criada, gravada junto do id em `provider_tasks` (head-swap: `head`), para a nova tentativa
   * da fila, que retoma a previsão sem criar outra, gravar a seed que de fato foi ao fornecedor
   */
  task_seeds?: Record<string, number>;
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

export function isVosSeed(value: unknown): value is number {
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
 * Rastro a gravar na conclusão: o que o resultado do provedor trouxer. A chave NÃO é relida aqui: o rastro só nasce
 * com a chave ligada no envio (`vosTraceFor`), e reler na conclusão perderia a seed que já foi ao fornecedor se a
 * chave fosse desligada no meio de uma geração longa. Chave off no envio = sem rastro = a conclusão de sempre.
 */
export function vosTraceToPersist(result: object): VosTrace | undefined {
  const trace = (result as { vosTrace?: unknown }).vosTrace;
  if (!trace || typeof trace !== 'object' || Array.isArray(trace))
    return undefined;
  return trace as VosTrace;
}

/** Retomada: a previsão não é criada de novo; o rastro leva a seed guardada com o id na 1ª tentativa (se houver). */
export function withResumedSeed(
  trace: VosTrace | undefined,
  storedSeed: unknown,
): VosTrace | undefined {
  if (!trace || !isVosSeed(storedSeed)) return trace;
  return { ...trace, seed: storedSeed };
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

function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * `parameters` + a seed da previsão `stage` em `vos_trace.task_seeds`, mesclando com o que existe. Sem seed válida
 * (chave off no envio, ou caminho sem seed) devolve o mesmo objeto: a gravação do id fica a de sempre.
 */
export function withVosTaskSeed(
  parameters: Record<string, unknown>,
  stage: string,
  seed: number | undefined,
): Record<string, unknown> {
  if (!isVosSeed(seed)) return parameters;
  const previous = plainRecord(parameters[VOS_TRACE_PARAM]) ?? {};
  const seeds = plainRecord(previous.task_seeds) ?? {};
  return {
    ...parameters,
    [VOS_TRACE_PARAM]: { ...previous, task_seeds: { ...seeds, [stage]: seed } },
  };
}

/** Seed guardada da previsão `stage` (ver `withVosTaskSeed`); ausente ou inválida = `undefined`. */
export function vosTaskSeedOf(
  parameters: unknown,
  stage: string,
): number | undefined {
  const seed = plainRecord(
    plainRecord(plainRecord(parameters)?.[VOS_TRACE_PARAM])?.task_seeds,
  )?.[stage];
  return isVosSeed(seed) ? seed : undefined;
}
