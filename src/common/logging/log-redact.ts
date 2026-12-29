import { createHash } from 'node:crypto';

/**
 * Higiene de log (TKT-734 · LOG-01): com `VOS_LOG_REDACT=on`, o log não leva o texto do pedido da cliente nem a URL
 * da mídia dela. O pedido vira `len=<caracteres> sha256=<12 hex>` e a URL vira `<host>#<12 hex>`; o hash é estável,
 * então dá para casar duas linhas do mesmo pedido sem ler o conteúdo.
 *
 * Chave lida na hora de cada chamada, no molde das outras chaves do worker: ausente ou qualquer valor diferente de
 * "on" = desligada, e cada função devolve exatamente o mesmo texto que a interpolação de hoje (`${valor}`).
 */
export const LOG_REDACT_FLAG = 'VOS_LOG_REDACT';

/** O que a função precisa do ConfigService (aceita também os mocks das specs). */
export interface LogRedactConfig {
  get(key: string, defaultValue: string): unknown;
}

const HASH_HEX_CHARS = 12;
const MAX_BODY_DEPTH = 8;
/** Texto solto acima disto, mesmo fora de campo de pedido, vira hash (base64, roteiro, descrição longa). */
const LONG_TEXT_CHARS = 200;
const PROMPT_LIKE_KEY =
  /prompt|text|caption|lyrics|script|instruction|description|speech/i;
const URL_LIKE = /^(?:[a-z][a-z0-9+.-]*:\/\/|data:)/i;

/** Mesma saída da interpolação `${valor}` das linhas de hoje (texto, número, undefined, null). */
function asLoggedText(value: unknown): string {
  return String(value);
}

export function logRedactOn(
  config: LogRedactConfig | null | undefined,
): boolean {
  if (!config || typeof config.get !== 'function') return false;
  return config.get(LOG_REDACT_FLAG, 'off') === 'on';
}

export function shortSha256(text: string): string {
  return createHash('sha256')
    .update(text)
    .digest('hex')
    .slice(0, HASH_HEX_CHARS);
}

/** Pedido já resumido: tamanho + hash curto. Vazio ou ausente = `len=0`. */
export function redactPromptText(value: unknown): string {
  if (value === null || value === undefined) return 'len=0';
  const text = asLoggedText(value);
  if (text.length === 0) return 'len=0';
  return `len=${text.length} sha256=${shortSha256(text)}`;
}

/** URL já resumida: só o host + hash curto da URL inteira. Sem host (data:, chave solta) = `sem-host#<hash>`. */
export function redactUrlText(value: unknown): string {
  if (value === null || value === undefined) return asLoggedText(value);
  const text = asLoggedText(value);
  if (text.length === 0) return '';
  let host = '';
  try {
    host = new URL(text).host;
  } catch {
    host = '';
  }
  return `${host || 'sem-host'}#${shortSha256(text)}`;
}

/**
 * Texto do pedido (prompt, fala) para a linha de log. Desligada: `String(valor)`, cortado em `maxChars` quando a
 * linha de hoje corta (ex.: `.slice(0, 80)`). Ligada: tamanho + hash do texto inteiro.
 */
export function logPrompt(
  config: LogRedactConfig | null | undefined,
  value: unknown,
  maxChars?: number,
): string {
  if (logRedactOn(config)) return redactPromptText(value);
  const text = asLoggedText(value);
  return maxChars === undefined ? text : text.slice(0, maxChars);
}

/** URL de mídia para a linha de log. Desligada: `String(valor)` (cortado em `maxChars` se a linha de hoje corta). */
export function logUrl(
  config: LogRedactConfig | null | undefined,
  value: unknown,
  maxChars?: number,
): string {
  if (logRedactOn(config)) return redactUrlText(value);
  const text = asLoggedText(value);
  return maxChars === undefined ? text : text.slice(0, maxChars);
}

function redactBodyValue(value: unknown, key: string, depth: number): unknown {
  if (typeof value === 'string') {
    if (URL_LIKE.test(value)) return redactUrlText(value);
    if (PROMPT_LIKE_KEY.test(key) || value.length > LONG_TEXT_CHARS)
      return redactPromptText(value);
    return value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_BODY_DEPTH) return '[profundo]';
  if (Array.isArray(value))
    return value.map((item) => redactBodyValue(item, key, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [childKey, childValue] of Object.entries(
    value as Record<string, unknown>,
  )) {
    out[childKey] = redactBodyValue(childValue, childKey, depth + 1);
  }
  return out;
}

/**
 * Corpo enviado ao fornecedor, para a linha de log. Desligada: `JSON.stringify(corpo)`, igual a hoje. Ligada: mesmas
 * chaves, com URL → host + hash e texto de pedido (ou texto longo) → tamanho + hash.
 */
export function logBody(
  config: LogRedactConfig | null | undefined,
  body: unknown,
): string {
  if (!logRedactOn(config)) return JSON.stringify(body);
  return JSON.stringify(redactBodyValue(body, '', 0));
}
