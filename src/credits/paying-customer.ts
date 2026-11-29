import { Prisma, SubscriptionStatus } from '@prisma/client';
import { findPackPurchase, parsePackCodes } from '../retencao/pack-purchase';

/**
 * "Já pagou" para os créditos diários (candy-retencao, L26, 24/11/2026): assinatura paga ativa OU um pagamento
 * concluído de pelo menos US$ 5 (plano, pré-pago, recarga) OU a compra do Pack 300+ na Perfect Pay nos últimos N dias.
 * A spec diz "plano ou pack": bump e outros produtos baratos da PP (que também viram bundle de gerações grátis) e
 * pagamento abaixo do piso não contam.
 *
 * Mesma definição de pagante do bônus semanal (RewardsService.userIsPaying: assinatura ACTIVE de plano que não é o
 * free), estendida ao pack como a spec pede. A janela fecha a conta de prejuízo zero no pior pagante aceito: 30 cr ×
 * 30 dias = 900 cr = US$ 0,72 por pagamento de US$ 5 ou mais (pack US$ 7,80 líquido − 0,72 = +7,08; Studio +1,22 −
 * 0,72 = +0,50). Teto da janela 30 dias: mais que isso passaria de 900 cr por pagamento.
 */
export const DEFAULT_PAID_WINDOW_DAYS = 30;
export const MAX_PAID_WINDOW_DAYS = 30;

/** Piso do pagamento que conta como pagante: US$ 5 (500 centavos) e, em real, R$ 29,00 (US$ 5 a R$ 5,80). */
export const MIN_PAID_CENTS = 500;
export const MIN_PAID_CENTS_BRL = 2900;

type PayingClient = Pick<
  Prisma.TransactionClient,
  'subscription' | 'payment' | 'pendingFreeGenerationGrant' | 'webhookLog'
>;

export interface PayingCustomerOptions {
  windowDays?: number;
  /** Lista dos códigos do Pack (LOYALTY_PACK_PRODUCT_CODES); vazio = a lista padrão. */
  packCodes?: string | null;
}

/** Filtro do pagamento acima do piso, por moeda (a moeda é gravada em maiúsculas pelos webhooks). */
export function paidAmountFloorWhere(): Prisma.PaymentWhereInput {
  return {
    OR: [
      { currency: 'BRL', amountCents: { gte: MIN_PAID_CENTS_BRL } },
      { currency: { not: 'BRL' }, amountCents: { gte: MIN_PAID_CENTS } },
    ],
  };
}

export async function isPayingCustomer(
  client: PayingClient,
  userId: string,
  now: Date = new Date(),
  options: PayingCustomerOptions = {},
): Promise<boolean> {
  const activePlan = await client.subscription.findFirst({
    where: { userId, status: SubscriptionStatus.ACTIVE, plan: { slug: { not: 'free' } } },
    select: { id: true },
  });
  if (activePlan) return true;

  const windowDays = Math.min(options.windowDays ?? DEFAULT_PAID_WINDOW_DAYS, MAX_PAID_WINDOW_DAYS);
  const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);
  const recentPayment = await client.payment.findFirst({
    where: { userId, status: 'COMPLETED', createdAt: { gte: since }, ...paidAmountFloorWhere() },
    select: { id: true },
  });
  if (recentPayment) return true;

  // Pack 300+: entra como bundle de gerações grátis (sem Payment). Só os códigos do Pack contam; estorno vira source
  // "perfectpay:refunded" e sai daqui.
  const pack = await findPackPurchase(client, userId, {
    since,
    packCodes: parsePackCodes(options.packCodes),
    order: 'desc',
    take: 5,
  });
  return !!pack;
}

type EnvLike = Record<string, string | undefined>;

/** DAILY_CREDITS_PAID_ONLY=true (ou on/1) liga a trava; padrão desligado (todo mundo com e-mail confirmado, como hoje). */
export function isDailyPaidOnly(env: EnvLike = process.env): boolean {
  const value = (env.DAILY_CREDITS_PAID_ONLY ?? '').trim().toLowerCase();
  return value === 'true' || value === 'on' || value === '1';
}

export function dailyPaidWindowDays(env: EnvLike = process.env): number {
  const parsed = Number.parseInt(env.DAILY_CREDITS_PAID_WINDOW_DAYS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, MAX_PAID_WINDOW_DAYS) : DEFAULT_PAID_WINDOW_DAYS;
}
