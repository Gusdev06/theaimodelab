import { AsyncLocalStorage } from 'node:async_hooks';
import { BrandKey, EnvReader, detectBrandFromHeaders } from '../../brand/brand';

/**
 * R49 · OBS-01 · carimbo de escopo na geração (`VOS_SCOPE_STAMP`).
 *
 * A mesma API atende a TAML e a Funvmake, mas a marca do pedido não ficava gravada na geração: o worker da fila não
 * tinha como saber se o pedido veio do site white. Com a chave `on`, toda geração criada por um POST do controller de
 * gerações leva `parameters.vos_scope = { brand, permitted_scope }`:
 *  - pedido reconhecido como Funvmake pelo `src/brand/brand.ts` (`Origin`/`Referer` nos hosts da Funvmake, ou
 *    `x-brand: funvmake`) → `{ brand: 'funvmake', permitted_scope: 'commercial_white' }`;
 *  - qualquer outro pedido → `{ brand: 'taml', permitted_scope: 'taml' }` (regras da TAML, como hoje).
 * A área white e a área comum da TAML dividem o domínio, então o `Origin` não separa uma da outra: o carimbo da TAML
 * não diz qual das duas pediu.
 *
 * Sem a chave (ou com qualquer valor diferente de `on`), nada é gravado e os parâmetros saem idênticos aos de hoje.
 * O carimbo vem só do servidor: um `vos_scope` que viesse nos parâmetros é sobrescrito.
 */

export const VOS_SCOPE_STAMP_KEY = 'VOS_SCOPE_STAMP';

export const COMMERCIAL_WHITE_SCOPE = 'commercial_white';

export type VosPermittedScope = typeof COMMERCIAL_WHITE_SCOPE | 'taml';

export interface VosScope {
  brand: BrandKey;
  permitted_scope: VosPermittedScope;
}

/** Leitor de config no molde do processor (`configService.get(chave, padrão)`). */
export interface VosConfigReader {
  get(key: string, defaultValue: string): string | undefined;
}

/** Só `on` liga; ausente ou qualquer outro valor = desligado. Lida na hora de cada pedido (sem deploy para desligar). */
export function vosScopeStampEnabled(config: VosConfigReader): boolean {
  return config.get(VOS_SCOPE_STAMP_KEY, 'off') === 'on';
}

/** Escopo de um pedido HTTP, pela mesma regra de marca dos e-mails (`detectBrandFromHeaders`). */
export function resolveVosScope(
  headers: Record<string, unknown> | undefined,
  env?: EnvReader,
): VosScope {
  const brand = detectBrandFromHeaders(headers, env);
  return brand === 'funvmake'
    ? { brand: 'funvmake', permitted_scope: COMMERCIAL_WHITE_SCOPE }
    : { brand: 'taml', permitted_scope: 'taml' };
}

const scopeStorage = new AsyncLocalStorage<VosScope>();

/** Roda `fn` com o escopo do pedido disponível para os `withVosScope` que ela alcançar (inclusive depois de `await`). */
export function runWithVosScope<T>(scope: VosScope, fn: () => T): T {
  return scopeStorage.run(scope, fn);
}

/** Escopo do pedido em andamento; `undefined` fora de um pedido carimbado (chave desligada, fila, cron, script). */
export function currentVosScope(): VosScope | undefined {
  return scopeStorage.getStore();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parâmetros da geração com o carimbo do pedido. Sem pedido carimbado devolve o MESMO valor recebido (nem cópia),
 * para a criação sair idêntica à de hoje. Com carimbo, mescla: tudo o que já existia fica, `vos_scope` entra por cima.
 */
export function withVosScope<T>(parameters: T): T {
  const scope = currentVosScope();
  if (!scope) return parameters;
  const base = isPlainObject(parameters) ? parameters : {};
  return { ...base, vos_scope: { ...scope } } as unknown as T;
}

/**
 * Mesma regra para criações que só gravam `parameters` em alguns casos (`...(x ? { parameters } : {})`): sem carimbo,
 * devolve o mesmo objeto; com carimbo, garante `parameters.vos_scope`.
 */
export function withVosScopeData<T extends object>(data: T): T {
  if (!currentVosScope()) return data;
  const current = (data as { parameters?: unknown }).parameters;
  return { ...data, parameters: withVosScope(isPlainObject(current) ? current : {}) };
}

/** `parameters.vos_scope.permitted_scope` gravado na geração, sem confiar no formato. */
export function permittedScopeOf(parameters: unknown): string | null {
  if (!isPlainObject(parameters)) return null;
  const scope = parameters.vos_scope;
  if (!isPlainObject(scope)) return null;
  return typeof scope.permitted_scope === 'string' ? scope.permitted_scope : null;
}
