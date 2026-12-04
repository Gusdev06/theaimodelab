/**
 * Interruptor por env: só liga com o valor "on" (sem diferenciar maiúsculas e espaços nas pontas). Ausente ou qualquer
 * outro valor = desligado, e a rota segue exatamente como antes.
 */
export function envFlagOn(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (env[name] ?? '').trim().toLowerCase() === 'on';
}

/** Inteiro >= 0 lido do env; ausente, vazio ou inválido = o padrão. */
export function envNonNegativeInt(
  name: string,
  fallback: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = (env[name] ?? '').trim();
  if (!/^\d+$/.test(raw)) return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : fallback;
}
