/**
 * C24 item (a) (auditoria de brindes 29/11, verificação): as 12 cortesias (assinatura payment_provider 'admin', ACTIVE,
 * plano pago) já têm current_period_end vencido (07/08 a 24/11) e nenhum cron as expira, então seguem resgatando o
 * bônus de quarta e o feedback. Com COURTESY_REQUIRE_PERIOD_END=on, assinatura 'admin' só conta como pagante para
 * esses dois brindes enquanto currentPeriodEnd > agora. Assinatura de gateway (Perfect Pay, Cakto, Stripe…) não muda.
 *
 * Só a trava mínima: não toca em saldo, acesso, plano nem status (os itens (b) cron e (c) expiresAt no PATCH ficam
 * para depois, com a decisão do dono conta a conta). Sem a env, igual hoje.
 */

type EnvLike = Record<string, string | undefined>;

export const COURTESY_PAYMENT_PROVIDER = 'admin';

export function isCourtesyPeriodCheckEnabled(
  env: EnvLike = process.env,
): boolean {
  return (env.COURTESY_REQUIRE_PERIOD_END ?? '').trim().toLowerCase() === 'on';
}

export interface PaidSubscriptionShape {
  paymentProvider?: string | null;
  currentPeriodEnd?: Date | string | null;
  plan: { slug: string };
}

/** A assinatura ACTIVE conta como pagante para o bônus de quarta e o feedback? */
export function subscriptionCountsAsPaid(
  sub: PaidSubscriptionShape | null | undefined,
  now: Date,
  env: EnvLike = process.env,
): boolean {
  if (!sub || sub.plan.slug === 'free') return false;
  if (!isCourtesyPeriodCheckEnabled(env)) return true;
  if (
    (sub.paymentProvider ?? '').trim().toLowerCase() !==
    COURTESY_PAYMENT_PROVIDER
  )
    return true;
  if (!sub.currentPeriodEnd) return false;
  const end =
    sub.currentPeriodEnd instanceof Date
      ? sub.currentPeriodEnd
      : new Date(sub.currentPeriodEnd);
  return Number.isFinite(end.getTime()) && end.getTime() > now.getTime();
}
