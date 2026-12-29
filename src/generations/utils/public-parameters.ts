/** Chaves de `generation.parameters` que só servem à operação (motor, plano B, trilha interna): não saem na API. */
const INTERNAL_KEYS: ReadonlySet<string> = new Set([
  'provider',
  'model',
  'unlockedEngine',
  'refinedBySafetyAgent',
  'lineageSourceIds',
  // rastro do fornecedor (VOS_TRACE_PARAMS): modelo efetivo, seed e prompt entregue são bastidor
  'vos_trace',
]);
const INTERNAL_PREFIXES = ['fallback', 'seedream'] as const;

/** `parameters` como a cliente pode ver: o que ela escolheu fica, o bastidor sai. Não altera o objeto recebido. */
export function publicGenerationParameters(
  parameters: unknown,
): Record<string, unknown> | undefined {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return undefined;
  return Object.fromEntries(
    Object.entries(parameters as Record<string, unknown>).filter(
      ([key]) => !INTERNAL_KEYS.has(key) && !INTERNAL_PREFIXES.some((prefix) => key.startsWith(prefix)),
    ),
  );
}
