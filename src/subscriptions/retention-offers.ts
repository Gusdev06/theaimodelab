/**
 * Ofertas do fluxo de cancelar, por meio de pagamento (auditoria de brindes 29/11, C14).
 *
 * O desconto (15% e 20%) e a pausa só existem no Stripe: na Perfect Pay e na Cakto a cliente aceitava a oferta e
 * recebia erro na tela ("Assinatura sem vinculo com Stripe" / "Pausar não está disponível"). Com
 * RETENTION_OFFERS_BY_PROVIDER=on, assinatura que não é Stripe recebe só o que funciona: +100 cr no lugar dos
 * descontos (a mesma oferta do concorrente) e +50 cr no lugar da pausa. Custo: até 100 × US$ 0,000805 = US$ 0,08,
 * uma vez por assinatura (cancelar e reassinar gera assinatura nova e outra vez; o teto é 1 por ciclo pago). Sem a
 * env, as ofertas são as de sempre.
 *
 * Quem consegue o quê é decidido pelo que o código do acceptOffer chama de fato:
 *   - desconto: stripeService.applyRetentionDiscount com o externalSubscriptionId. Vale para paymentProvider 'stripe'
 *     e para a assinatura Stripe antiga gravada sem provedor (null ou vazio) com id 'sub_...';
 *   - pausa: pause() exige paymentProvider === 'stripe'.
 * Sem desconto nem pausa (lista explícita do código hoje): perfectpay, cakto, asaas, greenn, admin e qualquer outro.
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

export interface RetentionSubscriptionShape {
  paymentProvider: string | null | undefined;
  externalSubscriptionId?: string | null;
}

/** O desconto do Stripe funciona nesta assinatura (inclui Stripe antiga sem provedor gravado, id 'sub_...'). */
export function canApplyStripeDiscount(sub: RetentionSubscriptionShape): boolean {
  if (sub.paymentProvider === 'stripe') return true;
  const noProvider = sub.paymentProvider === null || sub.paymentProvider === undefined || sub.paymentProvider.trim() === '';
  return noProvider && typeof sub.externalSubscriptionId === 'string' && sub.externalSubscriptionId.startsWith('sub_');
}

/** A pausa funciona nesta assinatura (o pause() só aceita paymentProvider 'stripe'). */
export function canPauseSubscription(sub: RetentionSubscriptionShape): boolean {
  return sub.paymentProvider === 'stripe';
}

/** @deprecated use canApplyStripeDiscount / canPauseSubscription (consideram a Stripe antiga sem provedor). */
export function isStripeSubscription(paymentProvider: string | null | undefined): boolean {
  return paymentProvider === 'stripe';
}

/** Ofertas que a assinatura consegue receber (sem a env, as do Stripe para todo mundo, como antes). */
export function retentionOffersFor(
  sub: RetentionSubscriptionShape,
  env: EnvLike = process.env,
): Readonly<Record<RetentionReason, RetentionOffer>> {
  if (!isRetentionByProviderEnabled(env)) return STRIPE_RETENTION_OFFERS;
  const discount = canApplyStripeDiscount(sub);
  const pause = canPauseSubscription(sub);
  if (discount && pause) return STRIPE_RETENTION_OFFERS;
  if (!discount && !pause) return NON_STRIPE_RETENTION_OFFERS;
  return {
    ...STRIPE_RETENTION_OFFERS,
    ...(discount ? {} : { expensive: NON_STRIPE_RETENTION_OFFERS.expensive, other: NON_STRIPE_RETENTION_OFFERS.other }),
    ...(pause ? {} : { temporary: NON_STRIPE_RETENTION_OFFERS.temporary }),
  };
}

/** A oferta do motivo foi trocada por créditos porque o desconto/pausa não funciona nesta assinatura. */
export function retentionOfferSwapped(
  sub: RetentionSubscriptionShape,
  reason: RetentionReason,
  env: EnvLike = process.env,
): RetentionOffer | null {
  const offer = retentionOffersFor(sub, env)[reason];
  return offer.offerType !== STRIPE_RETENTION_OFFERS[reason].offerType ? offer : null;
}

/** Motivo fora da lista cai em 'other', como o `default` do acceptOffer. */
export function normalizeRetentionReason(reason: string): RetentionReason {
  return (RETENTION_REASONS as readonly string[]).includes(reason) ? (reason as RetentionReason) : 'other';
}
