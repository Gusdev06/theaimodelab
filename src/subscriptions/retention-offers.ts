/**
 * Ofertas do fluxo de cancelar, por meio de pagamento (auditoria de brindes 29/11, C14).
 *
 * O desconto (15% e 20%) e a pausa só existem no Stripe: na Perfect Pay e na Cakto a cliente aceitava a oferta e
 * recebia erro na tela ("Assinatura sem vinculo com Stripe" / "Pausar não está disponível"). Com
 * RETENTION_OFFERS_BY_PROVIDER=on, assinatura que não é Stripe recebe só o que funciona: +100 cr no lugar dos
 * descontos (a mesma oferta do concorrente) e +50 cr no lugar da pausa. Custo: até 100 × US$ 0,000805 = US$ 0,08,
 * uma vez por assinatura. Sem a env, as ofertas são as de sempre.
 */

type EnvLike = Record<string, string | undefined>;

export const RETENTION_REASONS = [
  'expensive',
  'not_using',
  'quality',
  'competitor',
  'temporary',
  'other',
] as const;
export type RetentionReason = (typeof RETENTION_REASONS)[number];

export type RetentionOffer =
  | { offerType: 'discount'; percent: number; months: number }
  | { offerType: 'bonus_credits'; credits: number }
  | { offerType: 'pause'; days: number };

export const STRIPE_RETENTION_OFFERS: Readonly<Record<RetentionReason, RetentionOffer>> = {
  expensive: { offerType: 'discount', percent: 15, months: 2 },
  not_using: { offerType: 'bonus_credits', credits: 50 },
  quality: { offerType: 'bonus_credits', credits: 30 },
  competitor: { offerType: 'bonus_credits', credits: 100 },
  temporary: { offerType: 'pause', days: 30 },
  other: { offerType: 'discount', percent: 20, months: 1 },
};

export const NON_STRIPE_RETENTION_OFFERS: Readonly<Record<RetentionReason, RetentionOffer>> = {
  ...STRIPE_RETENTION_OFFERS,
  expensive: { offerType: 'bonus_credits', credits: 100 },
  temporary: { offerType: 'bonus_credits', credits: 50 },
  other: { offerType: 'bonus_credits', credits: 100 },
};

export function isRetentionByProviderEnabled(env: EnvLike = process.env): boolean {
  return (env.RETENTION_OFFERS_BY_PROVIDER ?? '').trim().toLowerCase() === 'on';
}

export function isStripeSubscription(paymentProvider: string | null | undefined): boolean {
  return paymentProvider === 'stripe';
}

/** Ofertas que a assinatura consegue receber (sem a env, as do Stripe para todo mundo, como antes). */
export function retentionOffersFor(
  paymentProvider: string | null | undefined,
  env: EnvLike = process.env,
): Readonly<Record<RetentionReason, RetentionOffer>> {
  if (!isRetentionByProviderEnabled(env) || isStripeSubscription(paymentProvider)) {
    return STRIPE_RETENTION_OFFERS;
  }
  return NON_STRIPE_RETENTION_OFFERS;
}

/** Motivo fora da lista cai em 'other', como o `default` do acceptOffer. */
export function normalizeRetentionReason(reason: string): RetentionReason {
  return (RETENTION_REASONS as readonly string[]).includes(reason) ? (reason as RetentionReason) : 'other';
}
