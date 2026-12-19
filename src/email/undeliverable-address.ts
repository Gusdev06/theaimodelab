/** Domínios reservados para teste e documentação (RFC 2606): nunca têm caixa de entrada, e o Resend recusa o envio. */
const RESERVED_DOMAIN = /@(?:[^@]+\.)?(?:example\.(?:com|net|org)|test|example|invalid|localhost)$/i;

export function isReservedEmailAddress(email: string): boolean {
  return RESERVED_DOMAIN.test(email.trim());
}
