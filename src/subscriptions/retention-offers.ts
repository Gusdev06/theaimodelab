/**
 * Ofertas do fluxo de cancelar, por meio de pagamento (auditoria de brindes 29/11, C14, com os ajustes da verificação).
 *
 * O desconto (15% e 20%) e a pausa só existem no Stripe: na Perfect Pay, na Cakto, no Asaas e no resto a cliente
 * aceitava a oferta e recebia erro na tela ("Assinatura sem vinculo com Stripe" / "Pausar não está disponível").
 * Com RETENTION_OFFERS_BY_PROVIDER=on:
 *   - paymentProvider === 'stripe': as ofertas de sempre;
 *   - paymentProvider === 'admin' (assinatura dada pelo admin, sem pagamento): nenhuma oferta (não é crédito sem
 *     receita); o acceptOffer devolve 400 e o GET devolve offersAvailable=false para o site esconder;
 *   - qualquer outro (perfectpay, cakto, asaas, greenn, vazio): 'expensive' e 'other' viram +100 cr e 'temporary'
 *     vira +50 cr; 'not_using' (+50), 'quality' (+30) e 'competitor' (+100) ficam como estão.
 * Conta do pior caso: 100 × US$ 0,000805 = US$ 0,08 por cancelamento salvo, no máximo 1 vez por assinatura (o claim
 * atômico de retentionOfferAcceptedAt continua). Teto realista: 116 assinaturas × US$ 0,08 ≈ US$ 9, uma vez.
 * Sem a env, as ofertas são as de sempre para todo mundo.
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

export type RetentionOffers = Readonly<Record<RetentionReason, RetentionOffer>>;

export const STRIPE_RETENTION_OFFERS: RetentionOffers = {
  expensive: { offerType: 'discount', percent: 15, months: 2 },
  not_using: { offerType: 'bonus_credits', credits: 50 },
  quality: { offerType: 'bonus_credits', credits: 30 },
  competitor: { offerType: 'bonus_credits', credits: 100 },
  temporary: { offerType: 'pause', days: 30 },
  other: { offerType: 'discount', percent: 20, months: 1 },
};

export const NON_STRIPE_RETENTION_OFFERS: RetentionOffers = {
  ...STRIPE_RETENTION_OFFERS,
  expensive: { offerType: 'bonus_credits', credits: 100 },
  temporary: { offerType: 'bonus_credits', credits: 50 },
  other: { offerType: 'bonus_credits', credits: 100 },
};

/** Provedor da assinatura dada pelo admin (sem pagamento). */
export const ADMIN_PAYMENT_PROVIDER = 'admin';

export function isRetentionByProviderEnabled(env: EnvLike = process.env): boolean {
  return (env.RETENTION_OFFERS_BY_PROVIDER ?? '').trim().toLowerCase() === 'on';
}

export interface RetentionSubscriptionShape {
  paymentProvider: string | null | undefined;
}

/**
 * Ofertas que a assinatura consegue receber. Sem a env, as do Stripe para todo mundo (como antes).
 * null = nenhuma oferta (assinatura do admin, com a env ligada).
 */
export function retentionOffersFor(
  sub: RetentionSubscriptionShape,
  env: EnvLike = process.env,
): RetentionOffers | null {
  if (!isRetentionByProviderEnabled(env)) return STRIPE_RETENTION_OFFERS;
  if (sub.paymentProvider === 'stripe') return STRIPE_RETENTION_OFFERS;
  if (sub.paymentProvider === ADMIN_PAYMENT_PROVIDER) return null;
  return NON_STRIPE_RETENTION_OFFERS;
}

/** A oferta do motivo foi trocada por créditos porque o desconto/pausa não existe fora do Stripe. */
export function retentionOfferSwapped(
  sub: RetentionSubscriptionShape,
  reason: RetentionReason,
  env: EnvLike = process.env,
): RetentionOffer | null {
  const offers = retentionOffersFor(sub, env);
  if (!offers) return null;
  const offer = offers[reason];
  return offer.offerType !== STRIPE_RETENTION_OFFERS[reason].offerType ? offer : null;
}

/** Motivo fora da lista cai em 'other', como o `default` do acceptOffer. */
export function normalizeRetentionReason(reason: string): RetentionReason {
  return (RETENTION_REASONS as readonly string[]).includes(reason) ? (reason as RetentionReason) : 'other';
}
