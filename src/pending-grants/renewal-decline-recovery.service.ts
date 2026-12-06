import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { CreditTransactionType, SubscriptionStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../email/email.service';
import { sitePathFor } from '../email/brand-email';
import { recoveryPlanFromName } from '../email/x1-footer';
import { PREPAID_TO_SUBSCRIPTION_CHECKOUT_CODE, isPrepaidPlanSlug } from '../plans/prepaid-plan';
import { PREPAID_RENEW_BASE_URL, prepaidPlanDisplayName } from '../cron/prepaid-expiry-notices.service';
import { showMiaFor, miaImageUrl } from '../email-sequences/mia-email';
import { emailLocaleOf, sendMiaEmail, toMailLocale } from '../email-sequences/mia-mailer';
import {
  RenewalDeclineReason,
  RenewalDeclinedData,
  RenewalRecoveryStep,
  buildRenewalDeclinedEmail,
  recoveryBonusBellText,
  renewCtaLabel,
  renewalDeclineReasonOf,
  renewalDeclinedBellText,
} from '../email-sequences/retencao-templates';
import { isDeclinedPerfectpaySale } from './decline-fallback.service';
import { resolveBrand } from '../brand/brand';
import { recoveryEmailUrl } from '../common/utils/recovery-utm';

/**
 * Régua de recuperação da RENOVAÇÃO recusada na Perfect Pay e na Cakto (candy-retencao, L04, 24/11/2026).
 *
 * Molde: Baremetrics Q3/2026 (203.756 cobranças): mediana de recuperação 29,4%; o e-mail do D0 recupera 32%, o do D3
 * 33% e o do D7 24%; 52% pagam em 3 dias, 75% em 7 e 90% em 14. Candy: cobra um meio de pagamento reserva quando a
 * renovação falha (candy.ai/terms-of-service).
 *
 * - Gatilho: postback de cobrança recusada de quem JÁ pagou a assinatura ao menos 1 vez (a 1ª compra recusada é do
 *   DeclineFallbackService, que pula de propósito quem já paga).
 * - D0 na hora do postback; D3 e D7 pelo cron abaixo. Canal: e-mail da Mia (com WhatsApp + Telegram no rodapé; no
 *   D3/D7 o bot já abre no assunto do plano) + sino com foto (botão só no D3/D7). O link é o pré-pago de 30 dias do
 *   mesmo plano (pagamento único aprova ~94% contra ~31% da recorrência no cartão estrangeiro), e a vitrine quando o
 *   plano não tem avulso.
 * - Bônus de volta: quem paga de novo dentro de RECOVERY_PP_BONUS_WINDOW_DAYS (padrão 10) a partir do D0 ganha o bônus
 *   do plano. Prejuízo zero: bônus = mínimo entre 2.000 cr e 50% da margem do plano (2.000 cr = US$ 1,61 no pior custo
 *   de 0,000805/cr): Creator/Pro/Advanced 2.000; Studio saiu em 05/12; plano sem conta feita = 0 (sem bônus e sem D7).
 * - Dedupe por claim em email_sequence_logs (sequence `pp_renewal_recovery`): 1 campanha por assinatura e ciclo
 *   (data do fim do período), 1 linha por passo, reserva ANTES de enviar e apagada no erro.
 * - Desligado por padrão: RECOVERY_PP_ENABLED=on liga. Sem ela, nem o D0 nem o cron fazem nada.
 *
 * Travas do PLANO-1K-DIA A2 (05/12/2026, antes de ligar pela fila da porta):
 * - Só Creator, Pro e Advanced (slug exato), os 3 com margem positiva no pior caso (DRE de 05/12 12h29). Studio (−4,23)
 *   e Agency (−8,20) ficam fora, e anual e avulso também. Só a Perfect Pay: a Cakto em R$ fica fora até a margem em R$
 *   ser conferida. RECOVERY_PP_PLANS e RECOVERY_PP_PROVIDERS só ESTREITAM essas listas; alargar = mudar o código com a conta.
 * - O D0 sai SEM link e é a J19 automática: o motivo do banco em 1 frase + "resolva o cartão antes da próxima tentativa".
 *   O rodapé do D0 abre o Telegram em x1_<idioma>, nunca em rec_<plano>, porque o bot manda o pré-pago na hora.
 * - Os passos COM link (D3 avulso de 30 d e D7 com bônus) só saem DEPOIS do estado final da PP neste ciclo: postback
 *   do mesmo PPSUB com `subscription_expired`/`subscription_canceled` (a mesma regra do classifyEvent), chegado depois do
 *   D0 e sem venda aprovada do PPSUB depois dele. Antes disso a PP ainda retenta (até 2,99 d depois da 1ª recusa, sempre
 *   com original_code e na hora da cobrança original), e avulso + retentativa aprovada = cobrança dupla (regra do dono:
 *   nunca). Depois do estado final a PP não cobra sozinha (FONTES #22 de 29/11, relido em 06/12 em 155 d de
 *   webhook_logs: 18 vendas aprovadas até 10 d depois do fim, 0 com original_code, 0 reaproveitando venda recusada,
 *   hora da cobrança original em 2 de 29): o pago depois é recompra da cliente pendurada no PPSUB antigo, e a campanha
 *   fecha por ele. A flag cancelAtPeriodEnd não serve de prova (o revoke só marca assinatura ainda ACTIVE/PAST_DUE).
 *   RECOVERY_PP_LINK_STEPS=off desliga os 2 passos sem deploy. (Em 05/12 a BIA leu a recompra como retentativa e
 *   segurou o D3/D7: errado.)
 * - Na recompra a PP reenvia a recusa ANTIGA do mesmo PPSUB (venda de 15 a 216 h antes, agora com status active) a
 *   ±42 s do aprovado. Não é ciclo novo: recusa de venda já vista recusada há mais de 1 h ('resent') e conta com
 *   assinatura paga nas últimas 24 h ('just_paid') não abrem D0. O pago de até 1 h antes do D0 também fecha a campanha.
 * - 1 bônus de volta por pagamento, mesmo que ele feche 2 campanhas.
 * - Ciclo que começou antes da 1ª mensagem desta régua (recusa anterior do mesmo PPSUB) fica com a J19, que pula quem
 *   tem `pp_renewal_recovery` em 14 d. Quem já pediu para cancelar (cancel_at_period_end) fica fora.
 * - Bônus de volta só para quem recebeu a oferta (D7) e pagou um plano da tabela de prejuízo zero, contado pelo plano
 *   PAGO. A volta pela retentativa da própria PP fecha a campanha sem bônus.
 */
export const RENEWAL_RECOVERY_SEQUENCE = 'pp_renewal_recovery';
export const RENEWAL_DECLINED_TYPE = 'payment-renewal-declined';
export const RENEWAL_BONUS_TYPE = 'payment-renewal-bonus';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Teto do bônus (spec: mínimo entre 2.000 cr e 50% da margem do plano). */
export const RECOVERY_BONUS_MAX_CREDITS = 2000;
/**
 * Bônus por plano (slug base). Plano fora daqui = 0: sem a conta da margem, não dá bônus. Studio saiu em 05/12: no
 * custo de 0,000805/cr o mensal dá −4,23 e o avulso de 30 d −1,19 no pior caso (DRE de 05/12 12h29).
 */
export const DEFAULT_RECOVERY_BONUS_BY_PLAN: Readonly<Record<string, number>> = {
  creator: 2000,
  pro: 2000,
  advanced: 2000,
};
/** Planos que a régua toca (slug exato do plano da assinatura). A env só estreita. */
export const DEFAULT_RECOVERY_PLANS: readonly string[] = ['creator', 'pro', 'advanced'];
/** Gateways que a régua toca. A env só estreita. */
export const DEFAULT_RECOVERY_PROVIDERS: readonly string[] = ['perfectpay'];
const DEFAULT_BONUS_WINDOW_DAYS = 10;
/** Cada passo tem 2 dias de janela: um cron perdido não vira rajada retroativa. */
const STEP_CATCHUP_MS = 2 * DAY_MS;
/** O D3 (1º passo com link) só a partir do 4º dia e depois do estado final da PP no ciclo (ver o topo). */
export const RECOVERY_LINK_AFTER_MS = 4 * DAY_MS;
/**
 * Estado final da PP procurado a partir do D0 menos esta folga (corrida de segundos entre postback e gravação do D0).
 * Numa campanha de verdade o fim vem de 1 a 4 dias DEPOIS do D0; o fim de um ciclo anterior (15 h ou mais antes) não vale.
 */
const GATEWAY_FINAL_LOOKBACK_MS = 10 * 60 * 1000;
/** Pago da assinatura até isto ANTES do D0 também fecha a campanha (recompra e recusa antiga reenviada no mesmo minuto). */
const PAID_BEFORE_START_MS = 60 * 60 * 1000;
/** Recusa de venda já vista recusada há mais que isto = reenvio da PP, não recusa nova (cada tentativa tem código novo). */
const RESENT_DECLINE_MIN_AGE_MS = 60 * 60 * 1000;
/** Assinatura paga nesta janela: a recusa que chega agora não é renovação perdida (recompra + reenvio da recusa velha). */
const JUST_PAID_MS = DAY_MS;
/** Recusa anterior do mesmo PPSUB com mais que isto = o ciclo começou antes desta régua (J19). */
const PRE_EXISTING_MIN_AGE_MS = 2 * 60 * 60 * 1000;
const PRE_EXISTING_LOOKBACK_MS = 5 * DAY_MS;
const SWEEP_LIMIT = 500;

type EnvLike = Record<string, string | undefined>;

function isOn(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  return value === 'on' || value === 'true' || value === '1';
}

export function isRenewalRecoveryEnabled(env: EnvLike = process.env): boolean {
  return isOn(env.RECOVERY_PP_ENABLED);
}

/**
 * Passos com link de pagamento (D3/D7) e o bônus do D7: ligados com a régua (dono aprovou D0/D3/D7, 05/12), e só depois
 * do estado final da PP no ciclo. RECOVERY_PP_LINK_STEPS=off desliga só os 2, sem deploy.
 */
export function isRecoveryLinkStepsEnabled(env: EnvLike = process.env): boolean {
  const value = (env.RECOVERY_PP_LINK_STEPS ?? '').trim().toLowerCase();
  return !(value === 'off' || value === 'false' || value === '0');
}

/**
 * Postback da PP com o estado final da assinatura: a PP parou de retentar este ciclo. Mesma regra do classifyEvent
 * (perfectpay-webhook.service.ts): `subscription.status_event` subscription_expired/subscription_canceled, ou
 * `subscription.status` cancelled/inactive/expired. A troca de plano da própria PP (new_subscription_purchased) não conta.
 */
export function isPerfectpaySubscriptionFinal(payload: unknown): boolean {
  const p = (payload ?? {}) as Record<string, any>;
  const lower = (value: unknown) => (typeof value === 'string' ? value.toLowerCase() : '');
  if (lower(p.sale_status_detail) === 'new_subscription_purchased') return false;
  const subEvent = lower(p.subscription?.status_event);
  const subStatus = lower(p.subscription?.status) || lower(p.subscription_status);
  return subEvent === 'subscription_canceled' || subEvent === 'subscription_expired' || /cancel|inactive|expired/.test(subStatus);
}

/** Venda aprovada da PP (a mesma leitura de "pago" do classifyEvent): depois do fim, é a recompra religando o PPSUB. */
export function isPerfectpayApprovedSale(payload: unknown): boolean {
  const p = (payload ?? {}) as Record<string, any>;
  const lower = (value: unknown) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
  const key = lower(p.sale_status_enum_key);
  if (key) return key === 'approved' || key === 'completed';
  const detail = lower(p.sale_status_detail);
  const status = Number(p.sale_status_enum);
  return status === 2 || status === 10 || detail === 'approved' || detail === 'completed';
}

/** Lista da env ∩ padrão: "pro" estreita para só o Pro; "studio" ou só vírgulas não alargam nada (= o padrão). */
function narrowList(raw: string | undefined, allowed: readonly string[]): readonly string[] {
  const items = (raw ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return items.length ? allowed.filter((item) => items.includes(item)) : allowed;
}

/** Plano que a régua toca: slug EXATO (anual, avulso e plano antigo ficam fora sem precisar de lista negra). */
export function isRecoveryPlanAllowed(plan: { slug: string }, env: EnvLike = process.env): boolean {
  return narrowList(env.RECOVERY_PP_PLANS, DEFAULT_RECOVERY_PLANS).includes(plan.slug.trim().toLowerCase());
}

export function isRecoveryProviderAllowed(provider: string, env: EnvLike = process.env): boolean {
  return narrowList(env.RECOVERY_PP_PROVIDERS, DEFAULT_RECOVERY_PROVIDERS).includes(provider.trim().toLowerCase());
}

/** Slug do plano sem o sufixo de anual ou pré-pago: "pro-anual" → "pro", "studio-30d" → "studio". */
export function basePlanSlugOf(plan: { slug: string; basePlanSlug?: string | null }): string {
  const raw = (plan.basePlanSlug || plan.slug).trim().toLowerCase();
  return raw.replace(/-(30d|90d|anual|annual|yearly|ano)$/, '');
}

/** "creator:2000,pro:2000,studio:1000" → mapa. Valor inválido some (o plano fica sem bônus). */
export function parseBonusByPlan(raw: string | undefined): Record<string, number> | null {
  if (!raw || !raw.trim()) return null;
  const out: Record<string, number> = {};
  for (const part of raw.split(',')) {
    const [slug, value] = part.split(':').map((x) => x?.trim().toLowerCase());
    const credits = Number.parseInt(value ?? '', 10);
    if (slug && Number.isFinite(credits) && credits >= 0) out[slug] = credits;
  }
  return out;
}

/**
 * Bônus de volta do plano. A env RECOVERY_PP_BONUS_CREDITS só pode BAIXAR o da tabela: o teto de cada plano é o da conta
 * de prejuízo zero (DEFAULT_RECOVERY_BONUS_BY_PLAN; "studio:2000" via env daria −0,39 no Studio). Plano fora da tabela = 0.
 */
export function recoveryBonusCreditsFor(
  plan: { slug: string; basePlanSlug?: string | null },
  env: EnvLike = process.env,
): number {
  const slug = basePlanSlugOf(plan);
  const ceiling = DEFAULT_RECOVERY_BONUS_BY_PLAN[slug] ?? 0;
  const override = parseBonusByPlan(env.RECOVERY_PP_BONUS_CREDITS);
  const credits = override && slug in override ? Math.min(override[slug], ceiling) : ceiling;
  return Math.max(0, Math.min(RECOVERY_BONUS_MAX_CREDITS, Math.floor(credits)));
}

/**
 * Checkout com o e-mail e o nome da conta (a mesma regra do withCheckoutIdentity do site): a ativação do avulso casa
 * pelo e-mail do comprador, e o bônus de volta procura o pagamento da conta. URL inválida volta como veio.
 */
export function withCheckoutIdentity(checkoutUrl: string, email: string | null, name: string | null): string {
  if (!email) return checkoutUrl;
  try {
    const url = new URL(checkoutUrl);
    url.searchParams.set('email', email);
    const firstName = (name ?? '').trim().split(/\s+/)[0];
    if (firstName) url.searchParams.set('name', firstName);
    return url.toString();
  } catch {
    return checkoutUrl;
  }
}

export function recoveryBonusWindowDays(env: EnvLike = process.env): number {
  const parsed = Number.parseInt(env.RECOVERY_PP_BONUS_WINDOW_DAYS ?? '', 10);
  if (!Number.isFinite(parsed)) return DEFAULT_BONUS_WINDOW_DAYS;
  return Math.max(1, Math.min(30, parsed));
}

/** 1 campanha por assinatura e ciclo: as retentativas da PP no mesmo ciclo caem no mesmo D0. */
export function recoveryCampaignKey(userId: string, subscriptionId: string, periodEnd: Date): string {
  return `${RENEWAL_RECOVERY_SEQUENCE}:${userId}:${subscriptionId}:${periodEnd.toISOString().slice(0, 10)}`;
}

export function parseRecoveryKey(
  emailKey: string,
): { campaign: string; userId: string; subscriptionId: string; step: string } | null {
  const parts = emailKey.split(':');
  if (parts.length !== 5 || parts[0] !== RENEWAL_RECOVERY_SEQUENCE) return null;
  return { campaign: parts.slice(0, 4).join(':'), userId: parts[1], subscriptionId: parts[2], step: parts[4] };
}

/**
 * Passo devido pela idade da campanha (a partir do D0). D7 só quando há bônus para oferecer. O "d3" sai a partir do 4º
 * dia (RECOVERY_LINK_AFTER_MS): é o 1º e-mail com link. A chave segue "d3". Quem chama só manda depois do estado final
 * da PP no ciclo e com RECOVERY_PP_LINK_STEPS ligada (ver o topo).
 */
export function dueRecoveryStep(ageMs: number, done: ReadonlySet<string>, hasBonus: boolean): RenewalRecoveryStep | null {
  if (done.has('won')) return null;
  if (hasBonus && !done.has('d7') && ageMs >= 7 * DAY_MS && ageMs < 7 * DAY_MS + STEP_CATCHUP_MS) return 'd7';
  if (
    !done.has('d3') &&
    !done.has('d7') &&
    ageMs >= RECOVERY_LINK_AFTER_MS &&
    ageMs < RECOVERY_LINK_AFTER_MS + STEP_CATCHUP_MS
  ) {
    return 'd3';
  }
  return null;
}

/**
 * Link do avulso de 30 dias a partir do link da ASSINATURA do plano (Perfect Pay: código PPU…; Cakto: código curto),
 * trocando só o código no fim do caminho. Null quando o link não tem avulso do mesmo gateway.
 */
export function prepaidUrlForProvider(subscriptionUrl: string | null | undefined, provider: string): string | null {
  if (typeof subscriptionUrl !== 'string' || !subscriptionUrl) return null;
  const clean = subscriptionUrl.split(/[?#]/)[0];
  const lastSlash = clean.lastIndexOf('/');
  const code = clean.slice(lastSlash + 1);
  const wantPerfectpay = provider !== 'cakto';
  const prepaid = Object.entries(PREPAID_TO_SUBSCRIPTION_CHECKOUT_CODE).find(
    ([prepaidCode, subscriptionCode]) => subscriptionCode === code && prepaidCode.startsWith('PPU') === wantPerfectpay,
  )?.[0];
  return prepaid ? `${clean.slice(0, lastSlash + 1)}${prepaid}` : null;
}

export type RenewalDeclineResult =
  | 'created'
  | 'disabled'
  | 'not_declined'
  | 'no_email'
  | 'no_account'
  | 'no_subscription'
  | 'prepaid'
  | 'first_purchase'
  | 'provider_excluded'
  | 'plan_excluded'
  | 'canceled_by_user'
  | 'just_paid'
  | 'resent'
  | 'pre_existing'
  | 'duplicate'
  | 'error';

type CampaignSubscription = {
  id: string;
  userId: string;
  status: SubscriptionStatus;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
  paymentProvider: string | null;
  externalSubscriptionId: string | null;
  plan: { id: string; slug: string; name: string; basePlanSlug: string | null; checkoutUrl: string | null };
};

/** O que só o D0 sabe: o motivo do banco e se o gateway ainda vai tentar de novo. */
type StepContext = { reason?: RenewalDeclineReason; gatewayRetries?: boolean };

type CampaignUser = {
  id: string;
  email: string;
  name: string | null;
  locale: string | null;
  country: string | null;
  signupBrand: string | null;
  isActive: boolean;
  marketingOptOut: boolean;
};

const USER_SELECT = {
  id: true,
  email: true,
  name: true,
  locale: true,
  country: true,
  signupBrand: true,
  isActive: true,
  marketingOptOut: true,
} as const;

const SUB_SELECT = {
  id: true,
  userId: true,
  status: true,
  currentPeriodEnd: true,
  cancelAtPeriodEnd: true,
  paymentProvider: true,
  externalSubscriptionId: true,
  plan: { select: { id: true, slug: true, name: true, basePlanSlug: true, checkoutUrl: true } },
} as const;

@Injectable()
export class RenewalDeclineRecoveryService {
  private readonly logger = new Logger(RenewalDeclineRecoveryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
  ) {}

  /** Envs da régua lidas pelo ConfigService (padrão desligado). */
  private env(): EnvLike {
    return {
      RECOVERY_PP_ENABLED: this.configService.get<string>('RECOVERY_PP_ENABLED'),
      RECOVERY_PP_LINK_STEPS: this.configService.get<string>('RECOVERY_PP_LINK_STEPS'),
      RECOVERY_PP_BONUS_CREDITS: this.configService.get<string>('RECOVERY_PP_BONUS_CREDITS'),
      RECOVERY_PP_BONUS_WINDOW_DAYS: this.configService.get<string>('RECOVERY_PP_BONUS_WINDOW_DAYS'),
      RECOVERY_PP_PLANS: this.configService.get<string>('RECOVERY_PP_PLANS'),
      RECOVERY_PP_PROVIDERS: this.configService.get<string>('RECOVERY_PP_PROVIDERS'),
      EMAIL_UTM_ALL: this.configService.get<string>('EMAIL_UTM_ALL'),
    };
  }

  /** Entrada do webhook da Perfect Pay (evento não pago). Nunca lança. */
  async onPerfectpayPostback(payload: any, email: string | null, subscriptionCode: string | null): Promise<RenewalDeclineResult> {
    const detail = typeof payload?.sale_status_detail === 'string' ? payload.sale_status_detail : null;
    // mesmo código de venda do webhook_logs.externalId (perfectpay-sale-<code>-<status>)
    const rawSaleCode = payload?.code ?? payload?.sale_code ?? null;
    const saleCode = rawSaleCode == null ? '' : String(rawSaleCode).trim();
    return this.onRenewalDeclined({
      provider: 'perfectpay',
      declined: isDeclinedPerfectpaySale(payload),
      email,
      subscriptionCode,
      saleCode: saleCode || null,
      reasonDetail: detail,
    });
  }

  /** D0: cobrança recusada de quem já pagou a assinatura. Nunca lança (o webhook responde 200 ao gateway). */
  async onRenewalDeclined(input: {
    provider: 'perfectpay' | 'cakto';
    declined: boolean;
    email: string | null;
    subscriptionCode: string | null;
    /** Código da venda recusada (PP: code). Venda já vista recusada há mais de 1 h = reenvio, não ciclo novo. */
    saleCode?: string | null;
    /** Texto do motivo no postback (PP: sale_status_detail). Vira a frase do D0. */
    reasonDetail?: string | null;
    now?: Date;
  }): Promise<RenewalDeclineResult> {
    const now = input.now ?? new Date();
    try {
      if (!isRenewalRecoveryEnabled(this.env())) return 'disabled';
      if (!input.declined) return 'not_declined';
      if (!isRecoveryProviderAllowed(input.provider, this.env())) return 'provider_excluded';
      if (!input.email) return 'no_email';

      const user = await this.prisma.user.findUnique({ where: { email: input.email }, select: USER_SELECT });
      if (!user) return 'no_account';

      const subscription = await this.prisma.subscription.findFirst({
        where: {
          userId: user.id,
          paymentProvider: input.provider,
          status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.PAST_DUE, SubscriptionStatus.CANCELED] },
          ...(input.subscriptionCode ? { externalSubscriptionId: input.subscriptionCode } : {}),
        },
        orderBy: { createdAt: 'desc' },
        select: SUB_SELECT,
      });
      if (!subscription || subscription.plan.slug === 'free') return 'no_subscription';
      if (isPrepaidPlanSlug(subscription.plan.slug)) return 'prepaid';
      if (!isRecoveryPlanAllowed(subscription.plan, this.env())) return 'plan_excluded';

      // Já pagou esta assinatura ao menos 1 vez: senão é 1ª compra (DeclineFallbackService cuida).
      const paidBefore = await this.prisma.payment.count({
        where: { subscriptionId: subscription.id, status: 'COMPLETED' },
      });
      if (paidBefore === 0) return 'first_purchase';

      // Pediu para cancelar (ou o gateway já deu o estado final): a renovação recusada não é recuperação (TKT-137, J19).
      if (subscription.cancelAtPeriodEnd) return 'canceled_by_user';

      // Recompra: a PP reenvia a recusa ANTIGA do PPSUB (status active) a segundos do aprovado, antes ou depois dele.
      // Quem pagou a assinatura nas últimas 24 h ou cuja venda já tinha sido recusada há mais de 1 h não recebe o
      // "sua renovação não passou" (06/12: 8 de 15 recompras depois do fim tiveram o reenvio a ±42 s).
      const justPaid = await this.prisma.payment.findFirst({
        where: {
          userId: user.id,
          type: 'SUBSCRIPTION',
          status: 'COMPLETED',
          createdAt: { gte: new Date(now.getTime() - JUST_PAID_MS) },
        },
        select: { id: true },
      });
      if (justPaid) return 'just_paid';
      if (input.provider === 'perfectpay' && input.saleCode && (await this.isResentDecline(input.saleCode, now))) {
        return 'resent';
      }

      const campaign = recoveryCampaignKey(user.id, subscription.id, subscription.currentPeriodEnd);
      if (
        input.provider === 'perfectpay' &&
        input.subscriptionCode &&
        (await this.cycleStartedBefore(input.subscriptionCode, user.id, campaign, now))
      ) {
        return 'pre_existing';
      }
      const sent = await this.sendStep('d0', campaign, user, subscription, now, now, {
        reason: renewalDeclineReasonOf(input.reasonDetail),
        // só a PP retenta sozinha (1×/dia até o 3º dia); na Cakto não há prova (J19, 03/12)
        gatewayRetries: input.provider === 'perfectpay',
      });
      return sent;
    } catch (error: unknown) {
      this.logger.error(`Recuperação da renovação (D0) falhou: ${messageOf(error)}`);
      return 'error';
    }
  }

  /**
   * O ciclo começou ANTES desta régua e fica com a J19 (dedupe com o toques.jsonl, DONO-DO-ASSUNTO): recusa anterior do
   * mesmo PPSUB nos últimos 5 dias, mais velha que 2 h e anterior à 1ª mensagem que esta régua já mandou (antes disso
   * quem cuidava era a J19). Recusa anterior de depois da régua ligada é deste ciclo: segue para o D0 (o claim impede o
   * 2º). Com o D0 já feito, o claim responde 'duplicate' como antes.
   */
  private async cycleStartedBefore(subscriptionCode: string, userId: string, campaign: string, now: Date): Promise<boolean> {
    const ownD0 = await this.prisma.emailSequenceLog.findFirst({
      where: { userId, emailKey: `${campaign}:d0` },
      select: { id: true },
    });
    if (ownD0) return false;
    const reguaStart = await this.prisma.emailSequenceLog.findFirst({
      where: { sequence: RENEWAL_RECOVERY_SEQUENCE },
      orderBy: { sentAt: 'asc' },
      select: { sentAt: true },
    });
    const from = now.getTime() - PRE_EXISTING_LOOKBACK_MS;
    const until = Math.min(now.getTime() - PRE_EXISTING_MIN_AGE_MS, reguaStart?.sentAt.getTime() ?? now.getTime());
    if (until <= from) return false;
    const earlier = await this.prisma.webhookLog.findMany({
      where: {
        provider: 'perfectpay',
        createdAt: { gte: new Date(from), lt: new Date(until) },
        OR: [
          { payload: { path: ['subscription', 'code'], equals: subscriptionCode } },
          { payload: { path: ['subscription_code'], equals: subscriptionCode } },
        ],
      },
      select: { payload: true },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return earlier.some((log) => isDeclinedPerfectpaySale(log.payload));
  }

  /** A mesma venda já chegou recusada há mais de 1 h: é reenvio da PP (cada retentativa tem código de venda novo). */
  private async isResentDecline(saleCode: string, now: Date): Promise<boolean> {
    const earlier = await this.prisma.webhookLog.findMany({
      where: {
        provider: 'perfectpay',
        externalId: { startsWith: `perfectpay-sale-${saleCode}-` },
        createdAt: { lt: new Date(now.getTime() - RESENT_DECLINE_MIN_AGE_MS) },
      },
      select: { payload: true },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return earlier.some((log) => isDeclinedPerfectpaySale(log.payload));
  }

  /**
   * A PP já deu o estado final desta assinatura neste ciclo? Prova = postback do mesmo PPSUB com
   * subscription_expired/canceled chegado depois do D0 (menos 10 min de corrida), sem venda aprovada do PPSUB depois
   * dele (recompra religa a cobrança mensal). Só a Perfect Pay tem a prova; outro gateway ou assinatura sem código = não.
   */
  private async gatewayStoppedRetrying(subscription: CampaignSubscription, startedAt: Date): Promise<boolean> {
    const code = subscription.externalSubscriptionId;
    if ((subscription.paymentProvider ?? 'perfectpay') !== 'perfectpay' || !code) return false;
    const logs = await this.prisma.webhookLog.findMany({
      where: {
        provider: 'perfectpay',
        createdAt: { gte: new Date(startedAt.getTime() - GATEWAY_FINAL_LOOKBACK_MS) },
        OR: [
          { payload: { path: ['subscription', 'code'], equals: code } },
          { payload: { path: ['subscription_code'], equals: code } },
        ],
      },
      select: { payload: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    // do mais novo para o mais velho: aprovado antes de achar o fim = o PPSUB voltou a cobrar (sem link)
    for (const log of logs) {
      if (isPerfectpayApprovedSale(log.payload)) return false;
      if (isPerfectpaySubscriptionFinal(log.payload)) return true;
    }
    return false;
  }

  /** D3, D7 e o bônus de volta. A cada 30 min; com a flag desligada não lê nada. */
  @Cron('*/30 * * * *')
  async runSteps(now: Date = new Date()): Promise<{ won: number; sent: number }> {
    const result = { won: 0, sent: 0 };
    if (!isRenewalRecoveryEnabled(this.env())) return result;
    try {
      const windowDays = recoveryBonusWindowDays(this.env());
      const since = new Date(now.getTime() - Math.max(windowDays * DAY_MS, 7 * DAY_MS + STEP_CATCHUP_MS) - DAY_MS);
      const starts = await this.prisma.emailSequenceLog.findMany({
        where: { sequence: RENEWAL_RECOVERY_SEQUENCE, sentAt: { gte: since }, emailKey: { endsWith: ':d0' } },
        select: { userId: true, emailKey: true, sentAt: true },
        orderBy: { sentAt: 'asc' },
        take: SWEEP_LIMIT,
      });
      if (!starts.length) return result;

      const logs = await this.prisma.emailSequenceLog.findMany({
        where: { sequence: RENEWAL_RECOVERY_SEQUENCE, userId: { in: [...new Set(starts.map((s) => s.userId))] } },
        select: { emailKey: true },
      });
      const doneByCampaign = new Map<string, Set<string>>();
      for (const log of logs) {
        const parsed = parseRecoveryKey(log.emailKey);
        if (!parsed) continue;
        const set = doneByCampaign.get(parsed.campaign) ?? new Set<string>();
        set.add(parsed.step);
        doneByCampaign.set(parsed.campaign, set);
      }

      for (const start of starts) {
        const parsed = parseRecoveryKey(start.emailKey);
        if (!parsed) continue;
        const done = doneByCampaign.get(parsed.campaign) ?? new Set<string>();
        if (done.has('won')) continue;
        try {
          const outcome = await this.advanceCampaign(parsed, start.sentAt, done, now, windowDays);
          if (outcome === 'won') result.won++;
          if (outcome === 'sent') result.sent++;
        } catch (error: unknown) {
          this.logger.error(`Recuperação ${parsed.campaign}: ${messageOf(error)}`);
        }
      }
      if (result.won || result.sent) {
        this.logger.log(`Recuperação da renovação: ${result.sent} envio(s), ${result.won} volta(s)`);
      }
    } catch (error: unknown) {
      this.logger.error(`Varredura da recuperação da renovação falhou: ${messageOf(error)}`);
    }
    return result;
  }

  private async advanceCampaign(
    parsed: { campaign: string; userId: string; subscriptionId: string },
    startedAt: Date,
    done: Set<string>,
    now: Date,
    windowDays: number,
  ): Promise<'won' | 'sent' | 'idle'> {
    const subscription = await this.prisma.subscription.findUnique({
      where: { id: parsed.subscriptionId },
      select: SUB_SELECT,
    });
    if (!subscription) return 'idle';

    // Reembolso ou chargeback desta assinatura depois do D0: a conta foi revogada, nada de "pague em 1 toque" nem de
    // bônus. Fecha a campanha sem envio (a linha 'won' para a varredura).
    const refunded = await this.prisma.payment.findFirst({
      where: { subscriptionId: subscription.id, status: 'REFUNDED', updatedAt: { gte: startedAt } },
      select: { id: true },
    });
    if (refunded) {
      await this.closeCampaign(parsed.campaign, parsed.userId, 0, subscription, null);
      return 'idle';
    }

    // Voltou a pagar (retentativa da PP, recompra, outro cartão ou o avulso): fecha a campanha. Conta também o pago de
    // até 1 h antes do D0: na recompra a PP reenvia a recusa antiga no mesmo minuto, e esse D0 não pode virar D3.
    // Bônus só para quem recebeu a oferta (D7) e pagou no prazo, pelo plano PAGO (Studio ou Agency pagos = 0).
    const paid = await this.prisma.payment.findFirst({
      where: {
        userId: parsed.userId,
        type: 'SUBSCRIPTION',
        status: 'COMPLETED',
        createdAt: { gt: new Date(startedAt.getTime() - PAID_BEFORE_START_MS) },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        createdAt: true,
        subscription: { select: { plan: { select: { slug: true, basePlanSlug: true } } } },
      },
    });
    if (paid) {
      const inWindow = paid.createdAt.getTime() - startedAt.getTime() <= windowDays * DAY_MS;
      const paidPlan = paid.subscription?.plan ?? null;
      const bonus = done.has('d7') && inWindow && paidPlan ? recoveryBonusCreditsFor(paidPlan, this.env()) : 0;
      const granted = await this.closeCampaign(parsed.campaign, parsed.userId, bonus, subscription, paid.id);
      return granted ? 'won' : 'idle';
    }

    // plano ou gateway fora da régua (env mudou depois do D0): fecha pelo pagamento acima, mas não manda mais nada
    if (!isRecoveryPlanAllowed(subscription.plan, this.env())) return 'idle';
    if (!isRecoveryProviderAllowed(subscription.paymentProvider ?? 'perfectpay', this.env())) return 'idle';
    // D3 e D7 levam link de pagamento (RECOVERY_PP_LINK_STEPS=off desliga os 2)
    if (!isRecoveryLinkStepsEnabled(this.env())) return 'idle';
    const bonus = recoveryBonusCreditsFor(subscription.plan, this.env());
    const step = dueRecoveryStep(now.getTime() - startedAt.getTime(), done, bonus > 0);
    if (!step) return 'idle';
    // Link só depois do estado final da PP neste ciclo: antes disso ela ainda retenta (cobrança dupla). Sem o postback
    // final o passo espera o próximo cron, dentro da janela dele.
    if (!(await this.gatewayStoppedRetrying(subscription, startedAt))) return 'idle';

    const user = await this.prisma.user.findUnique({ where: { id: parsed.userId }, select: USER_SELECT });
    if (!user || !user.isActive) return 'idle';
    // D7 é oferta (bônus): quem pediu para não receber marketing fica só com o aviso de cobrança (D0/D3)
    if (step === 'd7' && user.marketingOptOut) return 'idle';
    const outcome = await this.sendStep(step, parsed.campaign, user, subscription, startedAt, now);
    if (outcome === 'created') done.add(step);
    return outcome === 'created' ? 'sent' : 'idle';
  }

  /** Reserva o passo, manda o e-mail e o sino; sem envio, libera a reserva. */
  private async sendStep(
    step: RenewalRecoveryStep,
    campaign: string,
    user: CampaignUser,
    subscription: CampaignSubscription,
    startedAt: Date,
    now: Date,
    context: StepContext = {},
  ): Promise<RenewalDeclineResult> {
    let claimId: string;
    try {
      const claim = await this.prisma.emailSequenceLog.create({
        data: { userId: user.id, sequence: RENEWAL_RECOVERY_SEQUENCE, emailKey: `${campaign}:${step}` },
        select: { id: true },
      });
      claimId = claim.id;
    } catch (error: unknown) {
      if ((error as { code?: string } | null)?.code === 'P2002') return 'duplicate';
      throw error;
    }

    // e-mail saiu = a reserva fica (senão a próxima rodada reenviaria o mesmo e-mail enquanto o sino falhar)
    let emailSent = false;
    try {
      const locale = emailLocaleOf(user);
      const provider = subscription.paymentProvider ?? 'perfectpay';
      // D0 sem link: o gateway ainda retenta (avulso pago agora + retentativa aprovada amanhã = cobrança dupla)
      const pay = step === 'd0' ? null : await this.payUrlFor(subscription, provider, toMailLocale(locale), user.signupBrand);
      const balance = await this.prisma.creditBalance.findUnique({
        where: { userId: user.id },
        select: { planCreditsRemaining: true, bonusCreditsRemaining: true },
      });
      const bonus = recoveryBonusCreditsFor(subscription.plan, this.env());
      const data: RenewalDeclinedData = {
        planName: prepaidPlanDisplayName(subscription.plan.name),
        savedCredits: (balance?.planCreditsRemaining ?? 0) + (balance?.bonusCreditsRemaining ?? 0),
        payUrl: pay?.url ?? null,
        bonusCredits: bonus,
        bonusDeadline: new Date(startedAt.getTime() + recoveryBonusWindowDays(this.env()) * DAY_MS),
        reason: context.reason,
        gatewayRetries: context.gatewayRetries,
        // mesmo critério do withX1 do EmailService: rodapé WhatsApp + Telegram só na marca TAML e com EMAIL_X1_LINKS ligado
        contactX1:
          showMiaFor(user.signupBrand) &&
          (this.configService.get<string>('EMAIL_X1_LINKS') ?? '').trim().toLowerCase() !== 'off',
      };
      // no e-mail o checkout já vai com o e-mail da conta; o sino leva a URL limpa (o site põe a identidade)
      // R02 (EMAIL_UTM_ALL=on): só o link do e-mail que vai direto ao checkout leva utm_source=email&utm_medium=
      // recovery_checkout; o sino e o link que cai no site ficam sem carimbo (não tiram a venda da campanha da Meta)
      const emailData: RenewalDeclinedData =
        pay && pay.gateway
          ? {
              ...data,
              payUrl: withCheckoutIdentity(
                recoveryEmailUrl(pay.url, pay.gateway, `renewal_recovery_${step}`, this.env()),
                user.email,
                user.name,
              ),
            }
          : data;
      const { subject, body } = buildRenewalDeclinedEmail(step, emailData, locale, { mia: showMiaFor(user.signupBrand) });

      const resendId = user.isActive
        ? await sendMiaEmail(this.emailService, {
            recipient: user,
            subject,
            bodyMarkdown: body,
            plan: subscription.plan.name,
            // D0: Telegram em x1_<idioma>; o rec_<plano> faz o bot mandar o pré-pago na hora (só D3/D7 têm link)
            x1Options: step === 'd0' ? undefined : { recoveryPlan: recoveryPlanFromName(subscription.plan.name) },
          })
        : null;
      if (resendId) {
        emailSent = true;
        await this.prisma.emailSequenceLog
          .update({ where: { id: claimId }, data: { resendEmailId: resendId } })
          .catch(() => undefined);
      }

      const bell = this.notifications.create(user.id, RENEWAL_DECLINED_TYPE, {
        key: `${campaign}:${step}`,
        step,
        reason: renewalDeclinedBellText(step, data, locale),
        planSlug: subscription.plan.slug,
        planName: data.planName,
        // D0 sem botão (o site só mostra o botão com ctaUrl): o gateway ainda retenta
        ...(data.payUrl ? { checkoutUrl: data.payUrl, ctaUrl: data.payUrl, ctaLabel: renewCtaLabel(locale) } : {}),
        imageUrl: miaImageUrl(step === 'd7' ? 'renewal_bonus' : step === 'd0' ? 'renewal_retry' : 'renewal_failed'),
        bonusCredits: step === 'd7' ? bonus : 0,
        declinedAt: startedAt.toISOString(),
        sentAt: now.toISOString(),
      });
      await (emailSent
        ? bell.catch((error: unknown) => this.logger.warn(`Sino da recuperação ${step} falhou (e-mail já saiu): ${messageOf(error)}`))
        : bell);
      this.logger.log(`Recuperação ${step.toUpperCase()} de ${subscription.plan.slug} (user ${user.id}) enviada.`);
      return 'created';
    } catch (error: unknown) {
      if (!emailSent) await this.prisma.emailSequenceLog.delete({ where: { id: claimId } }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Fecha a campanha (linha `won`) e credita o bônus na MESMA transação: a 2ª instância bate no P2002 e não
   * credita de novo. Devolve true quando fechou agora.
   */
  private async closeCampaign(
    campaign: string,
    userId: string,
    bonus: number,
    subscription: CampaignSubscription,
    paymentId: string | null,
  ): Promise<boolean> {
    let grantedBonus = bonus > 0 ? bonus : 0;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.emailSequenceLog.create({
          data: { userId, sequence: RENEWAL_RECOVERY_SEQUENCE, emailKey: `${campaign}:won` },
        });
        if (bonus <= 0) return;
        // 1 bônus de volta por pagamento: o mesmo pago pode fechar 2 campanhas da conta (fecha a 2ª sem bônus)
        if (paymentId) {
          const alreadyGranted = await tx.creditTransaction.findFirst({
            where: {
              userId,
              paymentId,
              type: CreditTransactionType.REFERRAL_BONUS,
              description: { startsWith: 'Bônus de retorno' },
            },
            select: { id: true },
          });
          if (alreadyGranted) {
            grantedBonus = 0;
            return;
          }
        }
        await tx.creditBalance.upsert({
          where: { userId },
          create: { userId, bonusCreditsRemaining: bonus, planCreditsRemaining: 0, planCreditsUsed: 0 },
          update: { bonusCreditsRemaining: { increment: bonus } },
        });
        await tx.creditTransaction.create({
          data: {
            userId,
            // mesmo tipo do bônus de volta da campanha Stripe (payments.service.ts closeRecoveryCampaignIfAny)
            type: CreditTransactionType.REFERRAL_BONUS,
            amount: bonus,
            source: 'bonus',
            description: `Bônus de retorno: +${bonus} créditos (renovação recusada recuperada, ${subscription.paymentProvider ?? 'perfectpay'})`,
            paymentId: paymentId ?? undefined,
            metadata: { campaign },
          },
        });
      });
    } catch (error: unknown) {
      if ((error as { code?: string } | null)?.code === 'P2002') return false;
      throw error;
    }

    if (grantedBonus > 0) {
      const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { locale: true, country: true } });
      const locale = emailLocaleOf(user ?? {});
      await this.notifications
        .create(userId, RENEWAL_BONUS_TYPE, {
          key: `${campaign}:won`,
          reason: recoveryBonusBellText(grantedBonus, locale),
          bonusCredits: grantedBonus,
          planSlug: subscription.plan.slug,
        })
        .catch((error: unknown) => this.logger.warn(`Sino do bônus de volta falhou: ${messageOf(error)}`));
      this.logger.log(`Bônus de volta +${grantedBonus} cr (user ${userId}, ${subscription.plan.slug}).`);
    }
    return true;
  }

  /**
   * Avulso de 30 d do mesmo plano no mesmo gateway; sem ele, a vitrine no idioma dela. Conta de outra marca (Funvmake)
   * vai à vitrine do site dela: o checkout do plano aqui é o da TAML. `gateway` = link do checkout (leva a identidade).
   */
  private async payUrlFor(
    subscription: CampaignSubscription,
    provider: string,
    locale: 'pt' | 'es' | 'en',
    signupBrand: string | null,
  ): Promise<{ url: string; gateway: boolean }> {
    const brand = resolveBrand(signupBrand);
    if (brand.key !== 'taml' && brand.frontendUrl) {
      return { url: `${brand.frontendUrl.replace(/\/+$/, '')}/${sitePathFor(locale)}/pricing`, gateway: false };
    }
    const monthly = subscription.plan.basePlanSlug
      ? await this.prisma.plan.findFirst({
          where: { slug: subscription.plan.basePlanSlug },
          select: { checkoutUrl: true, prices: { select: { checkoutUrl: true } } },
        })
      : await this.prisma.plan.findUnique({
          where: { id: subscription.plan.id },
          select: { checkoutUrl: true, prices: { select: { checkoutUrl: true } } },
        });
    const candidates = [monthly?.checkoutUrl, ...(monthly?.prices ?? []).map((price) => price.checkoutUrl)];
    for (const url of candidates) {
      const prepaid = prepaidUrlForProvider(url, provider);
      if (prepaid) return { url: prepaid, gateway: true };
    }
    return { url: `${PREPAID_RENEW_BASE_URL}/${sitePathFor(locale)}/pricing`, gateway: false };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
