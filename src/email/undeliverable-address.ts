/** Domínios reservados para teste e documentação (RFC 2606): nunca têm caixa de entrada, e o Resend recusa o envio. */
const RESERVED_DOMAIN = /@(?:[^@]+\.)?(?:example\.(?:com|net|org)|test|example|invalid|localhost)$/i;

/**
 * O Resend recusou o lote inteiro por causa de um endereço (nada foi enviado). Queda de rede, cota, domínio e erro do
 * servidor não entram: ali não dá para saber se saiu.
 */
export function isBatchRejectedByAddress(error: string | null | undefined): boolean {
  if (!error) return false;
  try {
    const parsed = JSON.parse(error) as { name?: unknown; statusCode?: unknown; message?: unknown } | null;
    return parsed?.name === 'validation_error' && parsed.statusCode === 422 && /`to`/.test(String(parsed.message));
  } catch {
    return false;
  }
}

export function isReservedEmailAddress(email: string): boolean {
  return RESERVED_DOMAIN.test(email.trim());
}
