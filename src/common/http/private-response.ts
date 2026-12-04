/** O mínimo da Response do Express que os cabeçalhos usam (facilita o teste). */
export interface HeaderTarget {
  setHeader(name: string, value: string | number | readonly string[]): unknown;
  getHeader(name: string): string | number | string[] | undefined;
}

/**
 * Resposta que muda por conta: nunca em cache compartilhado (CDN/proxy) e com Vary: Authorization. Junta ao Vary que
 * já existir (a compressão acrescenta Accept-Encoding depois, pelo mesmo cabeçalho).
 */
export function applyPrivateCacheHeaders(res: HeaderTarget | undefined): void {
  if (!res) return;
  res.setHeader('Cache-Control', 'private, no-store');
  const current = res.getHeader('Vary');
  const values = (Array.isArray(current) ? current.join(',') : String(current ?? ''))
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.includes('*')) return;
  if (!values.some((value) => value.toLowerCase() === 'authorization')) {
    values.push('Authorization');
  }
  res.setHeader('Vary', values.join(', '));
}
