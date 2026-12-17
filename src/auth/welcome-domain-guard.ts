import { isDisposableEmail, ownEmailDomain } from '../referrals/referral-signals';

/**
 * Farm das boas-vindas por domínio próprio (TKT-367). De 01/11 a 17/12/2026, 24 domínios com caixa catch-all abriram
 * 3 contas ou mais cada um e nenhuma pagou; em 15 e 16/12 foram 2 domínios e mais de 100 contas. A regra olha só o
 * domínio que não é provedor público: a partir da 3ª conta em 30 dias, a conta nova não ganha o crédito.
 * A conta continua aberta e compra normalmente: aqui ninguém é bloqueado.
 */
export const WELCOME_DOMAIN_WINDOW_DAYS = 30;
const DEFAULT_MAX_PER_DOMAIN = 2;

/** `WELCOME_DOMAIN_MAX`: contas do mesmo domínio próprio que ganham em 30 dias. Vazio ou inválido = 2; `0` desliga a regra. */
export function welcomeDomainMax(raw?: string | null): number {
  const text = String(raw ?? '').trim();
  return /^\d{1,4}$/.test(text) ? Number(text) : DEFAULT_MAX_PER_DOMAIN;
}

export interface WelcomeDomainLookup {
  /** Contas do mesmo domínio abertas antes desta, dentro da janela. */
  countEarlier(domain: string): Promise<number>;
  /** Alguém do domínio já pagou? Domínio com cliente de verdade não é farm. */
  hasPayer(domain: string): Promise<boolean>;
}

/** Motivo para não dar as boas-vindas, ou null quando a conta ganha normalmente. */
export async function welcomeDomainBlock(
  email: string | null | undefined,
  max: number,
  lookup: WelcomeDomainLookup,
): Promise<'caixa-temporaria' | 'dominio-em-serie' | null> {
  if (max <= 0) return null;
  if (isDisposableEmail(email)) return 'caixa-temporaria';
  const domain = ownEmailDomain(email);
  if (!domain) return null;
  if ((await lookup.countEarlier(domain)) < max) return null;
  return (await lookup.hasPayer(domain)) ? null : 'dominio-em-serie';
}
