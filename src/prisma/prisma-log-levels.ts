import type { Prisma } from '@prisma/client';

/**
 * Níveis de log do Prisma. Cada SQL no log (nível `query`) afoga o resto do log do contêiner, então ele só entra com
 * PRISMA_LOG_QUERIES=on, para uma investigação pontual.
 */
export function prismaLogLevels(
  env: Record<string, string | undefined> = process.env,
): Prisma.LogLevel[] {
  const base: Prisma.LogLevel[] = ['info', 'warn', 'error'];
  return env.PRISMA_LOG_QUERIES?.trim().toLowerCase() === 'on' ? ['query', ...base] : base;
}
