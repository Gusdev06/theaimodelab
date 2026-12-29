import { AsyncLocalStorage } from 'node:async_hooks';
import { HEAD_SWAP_MODEL } from '../motion-control-engine';

/**
 * Trilha de entrega (R49 · E-06 · TKT-732): grava em `parameters.vos_delivery` o modo pedido, o modo entregue, o
 * fornecedor que executou de fato, as tentativas por fornecedor, o que piorou num desvio e o estado do upscale.
 *
 * Só grava: nenhum status, preço, estorno ou caminho muda. Atrás da chave `VOS_DELIVERY_TRACE` (lida na hora da
 * chamada; ausente = off). Com a chave off ninguém abre a trilha e todas as anotações abaixo são no-op.
 *
 * Como funciona: o processador abre uma trilha por geração (`runWithDeliveryTrace`, AsyncLocalStorage) em volta do
 * `dispatchWithFallback`; provedores e processador anotam (`note*`) dentro dela; o `completeGeneration` monta o
 * registro e mescla no JSON `parameters` lido na hora da escrita (`stampDeliveryTrace`). Nenhuma anotação lança.
 */

export const DELIVERY_TRACE_FLAG = 'VOS_DELIVERY_TRACE';

/** Teto de tentativas gravadas (o desvio roda no máximo 1 vez; H3 e Wan têm 2 lados). */
const MAX_ATTEMPTS = 10;
const MAX_REASON_CHARS = 160;

export type UpscaleState = 'ok' | 'falhou' | 'nao_pedido';

export type EffectiveProviderSource =
  /** o provedor que entregou anotou quem executou, com o mesmo modelo gravado em `modelUsed` */
  | 'registro_do_provedor'
  /** nenhum provedor anotou e não houve desvio: vale o `parameters.provider` gravado na criação (como hoje) */
  | 'criacao'
  /** houve troca (desvio, modelo diferente do anotado) sem anotação confiável */
  | 'desconhecido';

export interface ProviderAttempt {
  provider: string | null;
  modelo: string | null;
  resultado: 'ok' | 'falhou';
  motivo?: string;
  /** estado do upscale da tentativa que foi abandonada num desvio (só quando foi pedido) */
  upscale?: Exclude<UpscaleState, 'nao_pedido'>;
}

export type DegradedField =
  | 'resolucao'
  | 'duracao'
  | 'proporcao'
  | 'audio'
  | 'upscale';

export interface DegradedItem {
  campo: DegradedField;
  pedido: string | number | boolean | null;
  entregue: string | number | boolean | null;
}

export interface VosDelivery {
  versao: 1;
  requested_mode: string | null;
  delivered_mode: string | null;
  effective_provider: string | null;
  effective_provider_fonte: EffectiveProviderSource;
  provider_attempts: ProviderAttempt[];
  degraded: DegradedItem[];
  upscale: UpscaleState;
  gravado_em: string;
}

interface DeliveryTraceStore {
  requestedMode: string | null;
  deliveredMode: string | null;
  /** última anotação de quem executou (a última chamada antes da conclusão é a que entregou) */
  executed: { provider: string; model: string | null } | null;
  diverted: boolean;
  attempts: ProviderAttempt[];
  degraded: DegradedItem[];
  upscale: UpscaleState;
}

const storage = new AsyncLocalStorage<DeliveryTraceStore>();

interface ConfigLike {
  get: (key: string, fallback?: string) => unknown;
}

/** `VOS_DELIVERY_TRACE=on` liga; ausente ou qualquer outro valor = off. Lida a cada chamada (sem deploy para mudar). */
export function deliveryTraceEnabled(
  config: ConfigLike | null | undefined,
): boolean {
  try {
    const value = config?.get?.(DELIVERY_TRACE_FLAG, 'off');
    return typeof value === 'string' && value.trim().toLowerCase() === 'on';
  } catch {
    return false;
  }
}

/** Modo de uma geração no vocabulário da trilha: o motor do Motion Control (`head-swap`, `wan-replace`...) ou o job. */
export function deliveryModeOf(jobName: string, data: unknown): string {
  const engine = (data as { engine?: unknown } | null | undefined)?.engine;
  return typeof engine === 'string' && engine.trim() ? engine.trim() : jobName;
}

export function isDeliveryTraceActive(): boolean {
  return storage.getStore() !== undefined;
}

/**
 * Abre a trilha em volta de `run` só com a chave on e se ainda não houver uma aberta (os executores diretos, que não
 * passam pelo `dispatchWithFallback`). Chave off = `run()` puro, como hoje.
 */
export function runTracedIfEnabled<T>(
  config: ConfigLike | null | undefined,
  requestedMode: string,
  run: () => Promise<T>,
): Promise<T> {
  if (!deliveryTraceEnabled(config) || isDeliveryTraceActive()) return run();
  return runWithDeliveryTrace(requestedMode, run);
}

/**
 * A conclusão grava `vos_delivery` só com a chave on E a trilha aberta: conclusão fora de uma trilha (caminho que não
 * abriu nenhuma) não grava um registro vazio, com modo pedido e entregue nulos.
 */
export function shouldStampDeliveryTrace(
  config: ConfigLike | null | undefined,
): boolean {
  return deliveryTraceEnabled(config) && isDeliveryTraceActive();
}

/** Abre a trilha da geração em volta de `run`. Só quem conferiu a chave chama. */
export function runWithDeliveryTrace<T>(
  requestedMode: string | null,
  run: () => Promise<T>,
): Promise<T> {
  const store: DeliveryTraceStore = {
    requestedMode,
    deliveredMode: null,
    executed: null,
    diverted: false,
    attempts: [],
    degraded: [],
    upscale: 'nao_pedido',
  };
  return storage.run(store, run);
}

function withStore(write: (store: DeliveryTraceStore) => void): void {
  const store = storage.getStore();
  if (!store) return;
  try {
    write(store);
  } catch {
    // anotação nunca derruba uma geração
  }
}

function shortReason(reason: unknown): string | undefined {
  if (reason === undefined || reason === null) return undefined;
  const text =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string'
        ? reason
        : (() => {
            try {
              return JSON.stringify(reason);
            } catch {
              return 'motivo ilegível';
            }
          })();
  const compact = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!compact) return undefined;
  return compact.length > MAX_REASON_CHARS
    ? `${compact.slice(0, MAX_REASON_CHARS - 1)}…`
    : compact;
}

function pushAttempt(
  store: DeliveryTraceStore,
  attempt: ProviderAttempt,
): void {
  store.attempts.push(attempt);
  if (store.attempts.length > MAX_ATTEMPTS)
    store.attempts.splice(0, store.attempts.length - MAX_ATTEMPTS);
}

/** Quem executou a chamada que está entregando (a última anotação antes da conclusão vale). */
export function noteProviderRun(provider: string, model?: string | null): void {
  withStore((store) => {
    store.executed = { provider, model: model ?? null };
  });
}

/** Uma tentativa num fornecedor que falhou (a geração seguiu por outro caminho ou vai falhar). */
export function noteProviderFailure(
  provider: string | null,
  model: string | null,
  reason: unknown,
): void {
  withStore((store) => {
    pushAttempt(store, {
      provider,
      modelo: model,
      resultado: 'falhou',
      motivo: shortReason(reason),
    });
  });
}

/** O que foi entregue de fato, quando difere do pedido (ex.: `head_only`, `person-swap-kie`). A última vale. */
export function noteDeliveredMode(mode: string): void {
  withStore((store) => {
    store.deliveredMode = mode;
  });
}

/** Troca de pessoa na kie no lugar de outro modo (head-swap recusado, reserva do desvio). */
export const PERSON_SWAP_KIE_MODE = 'person-swap-kie';

/**
 * Head-swap recusado de vez pela WaveSpeed: o processador segue na troca de pessoa da kie. Também na tentativa da
 * fila que retoma a tarefa da kie já guardada (a recusa foi numa tentativa anterior e não se repete aqui).
 */
export function noteHeadSwapRefused(detail: unknown): void {
  noteProviderFailure('wavespeed', HEAD_SWAP_MODEL, detail);
  noteDeliveredMode(PERSON_SWAP_KIE_MODE);
}

/** Upscale pedido (1080p, 4k): `ok` ou `falhou`. Falhou = a base foi entregue, o que conta como degradação. */
export function noteUpscale(requested: string, ok: boolean): void {
  withStore((store) => {
    store.upscale = ok ? 'ok' : 'falhou';
    if (!ok)
      store.degraded.push({
        campo: 'upscale',
        pedido: requested,
        entregue: 'base',
      });
  });
}

export interface DivertNote {
  fromModel: string | null;
  /** `parameters.provider` da criação: quem rodou o original quando o provedor dele não anotou */
  fromProvider?: unknown;
  reason: unknown;
  toMode: string;
  degraded: DegradedItem[];
}

/**
 * Registra a tentativa abandonada e zera o que era dela: quem executou (o destino precisa anotar de novo, senão o
 * fornecedor fica desconhecido), o upscale e a degradação de upscale (ficam na tentativa, não na entrega do destino).
 */
function abandonAttempt(
  store: DeliveryTraceStore,
  attempt: Omit<ProviderAttempt, 'resultado' | 'upscale'>,
): void {
  pushAttempt(store, {
    ...attempt,
    resultado: 'falhou',
    ...(store.upscale !== 'nao_pedido' ? { upscale: store.upscale } : {}),
  });
  store.diverted = true;
  store.executed = null;
  store.upscale = 'nao_pedido';
  store.degraded = store.degraded.filter((item) => item.campo !== 'upscale');
}

/**
 * Desvio do `tryFallback` para outro modelo. A fábrica só roda com a trilha aberta (chave on) e qualquer erro dela é
 * engolido: com a chave off nada é calculado.
 */
export function noteDivert(build: () => DivertNote): void {
  withStore((store) => {
    const divert = build();
    abandonAttempt(store, {
      provider:
        store.executed?.provider ??
        (typeof divert.fromProvider === 'string' && divert.fromProvider.trim()
          ? divert.fromProvider.trim()
          : null),
      modelo: divert.fromModel,
      motivo: shortReason(divert.reason),
    });
    store.deliveredMode = divert.toMode;
    store.degraded.push(...divert.degraded);
  });
}

/** Modo entregue pelo `fallbackToSeedream` (o mesmo rótulo que a conclusão grava em `modelUsed`). */
export const SAFETY_FALLBACK_MODE = 'sem-censura-fallback';

/**
 * Desvio interno do mesmo dispatch: recusa de segurança que o processador reroda no Unlocked (`fallbackToSeedream`,
 * GPT Image, Nano Banana, Seedream Lite...). A tentativa original fica como falha (fornecedor = quem anotou antes da
 * recusa, se alguém anotou) e a entrega passa a ser do desvio, nunca da criação.
 */
export function noteSafetyFallback(context: string, reason: unknown): void {
  withStore((store) => {
    const detail = shortReason(reason);
    abandonAttempt(store, {
      provider: store.executed?.provider ?? null,
      modelo: store.executed?.model ?? null,
      motivo: shortReason(detail ? `${context}: ${detail}` : context),
    });
    store.deliveredMode = SAFETY_FALLBACK_MODE;
  });
}

/**
 * Modo do destino de um desvio. A reserva do Motion Control (`motionControlReserve`: `wan-replace` com trava kie) é a
 * troca de pessoa na kie, gravada com o mesmo rótulo do head-swap recusado no `processMotionControl`
 * (`person-swap-kie`), para uma consulta só achar os dois caminhos.
 */
export function divertModeOf(jobName: string, data: unknown): string {
  const job = data as
    | { engine?: unknown; providerLock?: unknown }
    | null
    | undefined;
  if (job?.engine === 'wan-replace' && job.providerLock === 'kie')
    return PERSON_SWAP_KIE_MODE;
  return deliveryModeOf(jobName, data);
}

// ─── Degradação no desvio ─────────────────────────────────────

export interface DeliverySpec {
  resolution?: unknown;
  durationSeconds?: unknown;
  aspectRatio?: unknown;
  generateAudio?: unknown;
}

/** Altura em linhas de uma resolução escrita como `RES_1080P`, `720p`, `4k`, `2K`. `null` = não deu para ler. */
function resolutionRank(value: string): number | null {
  const k = /(\d+(?:\.\d+)?)\s*k\b/i.exec(value);
  if (k) {
    const n = Number(k[1]);
    if (n >= 4) return 2160;
    if (n >= 2) return 1440;
    return 1080;
  }
  const p = /(\d{3,4})\s*p/i.exec(value);
  return p ? Number(p[1]) : null;
}

const asText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;
const asSeconds = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
const asBool = (value: unknown): boolean | null =>
  typeof value === 'boolean' ? value : null;

/**
 * O que piorou entre o pedido e o que o desvio vai rodar: resolução menor (ou ilegível e diferente), duração diferente,
 * proporção perdida ou trocada, áudio forçado ou perdido. Campo sem valor do lado pedido não é comparado.
 */
export function degradationBetween(
  requested: DeliverySpec,
  delivered: DeliverySpec,
): DegradedItem[] {
  const items: DegradedItem[] = [];

  const reqRes = asText(requested.resolution);
  const delRes = asText(delivered.resolution);
  if (reqRes && delRes && reqRes !== delRes) {
    const reqRank = resolutionRank(reqRes);
    const delRank = resolutionRank(delRes);
    if (reqRank === null || delRank === null || delRank < reqRank) {
      items.push({ campo: 'resolucao', pedido: reqRes, entregue: delRes });
    }
  }

  const reqSec = asSeconds(requested.durationSeconds);
  const delSec = asSeconds(delivered.durationSeconds);
  if (reqSec !== null && delSec !== null && reqSec !== delSec) {
    items.push({ campo: 'duracao', pedido: reqSec, entregue: delSec });
  }

  const reqAspect = asText(requested.aspectRatio);
  if (reqAspect) {
    const delAspect = asText(delivered.aspectRatio);
    if (delAspect !== reqAspect)
      items.push({
        campo: 'proporcao',
        pedido: reqAspect,
        entregue: delAspect,
      });
  }

  const reqAudio = asBool(requested.generateAudio);
  const delAudio = asBool(delivered.generateAudio);
  if (reqAudio !== null && delAudio !== null && reqAudio !== delAudio) {
    items.push({ campo: 'audio', pedido: reqAudio, entregue: delAudio });
  }

  return items;
}

/**
 * Degradação de um plano do `generation-fallback.ts`: o pedido sai do job original (duração e proporção caem para a
 * geração quando o job não leva), o entregue sai do job do plano e, no que faltar, da cobrança do plano. A proporção
 * só é comparada quando o job original a leva (Motion Control segue o vídeo de entrada e não tem proporção no job).
 */
export function fallbackDegradation(
  originalData: unknown,
  generation: { durationSeconds?: number | null; aspectRatio?: string | null },
  plan: {
    data: unknown;
    billing: {
      resolution?: string;
      durationSeconds?: number;
      hasAudio?: boolean;
    };
  },
): DegradedItem[] {
  const original = (originalData ?? {}) as Record<string, unknown>;
  const target = (plan.data ?? {}) as Record<string, unknown>;
  return degradationBetween(
    {
      resolution: original.resolution,
      durationSeconds: original.durationSeconds ?? generation.durationSeconds,
      aspectRatio: original.aspectRatio,
      generateAudio: original.generateAudio,
    },
    {
      resolution: target.resolution ?? plan.billing.resolution,
      durationSeconds: target.durationSeconds ?? plan.billing.durationSeconds,
      aspectRatio: target.aspectRatio,
      generateAudio: target.generateAudio ?? plan.billing.hasAudio,
    },
  );
}

// ─── Registro ─────────────────────────────────────────────────

/**
 * A trilha vive numa tentativa do BullMQ só. O desvio que falhou numa tentativa anterior fica em
 * `parameters.fallbackAttempt` (com `failed`): volta como 2 tentativas falhas (o original e o destino) quando esta
 * tentativa não desviou. O resto do que falhou em tentativas anteriores da fila não é recuperado.
 */
function priorQueueAttempts(
  storedParams: Record<string, unknown> | undefined,
  storedProvider: unknown,
  diverted: boolean,
): ProviderAttempt[] {
  if (diverted || !storedParams) return [];
  const prior = storedParams.fallbackAttempt as
    | Record<string, unknown>
    | null
    | undefined;
  if (!prior || typeof prior !== 'object' || typeof prior.failed !== 'string')
    return [];
  const text = (value: unknown): string | null =>
    typeof value === 'string' && value.trim() ? value.trim() : null;
  return [
    {
      provider: text(storedProvider),
      modelo: text(prior.from),
      resultado: 'falhou',
      motivo: shortReason(
        `tentativa anterior da fila: ${text(prior.reason) ?? 'desvio'}`,
      ),
    },
    {
      provider: null,
      modelo: text(prior.to),
      resultado: 'falhou',
      motivo: shortReason(`desvio na tentativa anterior: ${prior.failed}`),
    },
  ];
}

/** Monta o `vos_delivery` da trilha aberta (ou de uma trilha vazia, se a geração concluiu fora dela). */
export function buildDeliveryTrace(
  input: {
    modelUsed: string;
    storedProvider?: unknown;
    /** `parameters` lido na conclusão: traz o desvio que falhou numa tentativa anterior da fila */
    storedParams?: Record<string, unknown>;
  },
  now = new Date(),
): VosDelivery {
  const store = storage.getStore();
  const executed = store?.executed ?? null;

  let effectiveProvider: string | null = null;
  let source: EffectiveProviderSource = 'desconhecido';
  if (executed && (!executed.model || executed.model === input.modelUsed)) {
    effectiveProvider = executed.provider;
    source = 'registro_do_provedor';
  } else if (
    !executed &&
    !store?.diverted &&
    typeof input.storedProvider === 'string' &&
    input.storedProvider.trim()
  ) {
    effectiveProvider = input.storedProvider.trim();
    source = 'criacao';
  }

  const requestedMode = store?.requestedMode ?? null;
  const delivered: ProviderAttempt = {
    provider: effectiveProvider,
    modelo: input.modelUsed || null,
    resultado: 'ok',
  };
  const attempts = [
    ...priorQueueAttempts(
      input.storedParams,
      input.storedProvider,
      !!store?.diverted,
    ),
    ...(store?.attempts ?? []),
    delivered,
  ].slice(-MAX_ATTEMPTS);

  return {
    versao: 1,
    requested_mode: requestedMode,
    delivered_mode: store?.deliveredMode ?? requestedMode,
    effective_provider: effectiveProvider,
    effective_provider_fonte: source,
    provider_attempts: attempts,
    degraded: [...(store?.degraded ?? [])],
    upscale: store?.upscale ?? 'nao_pedido',
    gravado_em: now.toISOString(),
  };
}

interface GenerationParametersReader {
  generation: {
    findUnique: (args: {
      where: { id: string };
      select: { parameters: true };
    }) => Promise<{ parameters: unknown } | null>;
  };
}

/**
 * Mescla `vos_delivery` no `parameters` que a conclusão vai gravar. Lê o JSON NA HORA (o mais perto possível da
 * escrita, para não perder o que outro passo gravou durante a geração, ex.: `provider_tasks`) e só soma a chave:
 * nada do que existe é tirado. Se a conclusão já ia gravar `provider`, ele é mantido. Falha aqui não muda a conclusão:
 * `updateData` fica como estava.
 */
export async function stampDeliveryTrace(
  prisma: GenerationParametersReader,
  generationId: string,
  updateData: Record<string, unknown>,
  modelUsed: string,
  logger?: { warn: (message: string) => void },
): Promise<void> {
  try {
    const fresh = await prisma.generation.findUnique({
      where: { id: generationId },
      select: { parameters: true },
    });
    const params =
      fresh?.parameters &&
      typeof fresh.parameters === 'object' &&
      !Array.isArray(fresh.parameters)
        ? { ...(fresh.parameters as Record<string, unknown>) }
        : {};
    const pending = updateData.parameters as
      | Record<string, unknown>
      | undefined;
    if (
      pending &&
      typeof pending === 'object' &&
      pending.provider !== undefined
    )
      params.provider = pending.provider;
    const trace = buildDeliveryTrace({
      modelUsed,
      storedProvider: params.provider,
      storedParams: params,
    });
    updateData.parameters = { ...params, vos_delivery: trace };
  } catch (error) {
    logger?.warn(
      `[VOS_DELIVERY_TRACE] gen=${generationId} trilha de entrega não gravada: ${(error as Error)?.message ?? String(error)}`,
    );
  }
}
