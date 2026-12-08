import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { SubscriptionStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { sitePathFor } from '../email/brand-email';
import { isPrepaidPlanSlug } from '../plans/prepaid-plan';
import { isFirstMonthOfferSlug } from '../plans/candy-vitrine';
import { prepaidPlanDisplayName } from '../cron/prepaid-expiry-notices.service';
import { showMiaFor } from '../email-sequences/mia-email';
import { appBaseUrl, emailLocaleOf, sendMiaEmail, toMailLocale } from '../email-sequences/mia-mailer';
import { buildRenewalReminderEmail } from '../email-sequences/retencao-templates';
import { billingDescriptorFor } from '../payments/billing-descriptor';
import { RENEWAL_REMINDER_EMAIL_ENV, isFlagOn } from './retencao-flags';
import { resolveBrand } from '../brand/brand';
import { x1LocaleFrom, x1TelegramUrl, x1WhatsAppUrl } from '../email/x1-footer';

/**
 * Lembrete 3 dias antes da renovação da Perfect Pay e da Cakto, com o nome na fatura (candy-retencao, L17, 24/11/2026).
 *
 * Molde: Candy escreve "Charge shown as "EverAI" on your bank statement" no checkout (candy.ai/subscriptions); no
 * varejo de assinatura, o aviso antes de cobrar reduz a ligação ao banco. Meta interna: disputa < 0,5% (hoje 0,8%,
 * TKT-353). Sem preço novo: conta de prejuízo zero n/a.
 *
 * - Quem: assinatura ATIVA da Perfect Pay/Cakto que não vai cancelar, de plano pago MENSAL (pré-pago fica no aviso
 *   próprio do sino; anual e parcelado ficam de fora porque "este mês" e o valor da última cobrança não valeriam para a
 *   próxima), com o fim do período entre 2 e 3 dias à frente e a última cobrança dentro deste ciclo de ~30 dias.
 * - Links pelo site da marca da conta (Funvmake no da Funvmake).
 * - Texto: plano, data, o valor da última cobrança desta assinatura (número real), o nome na fatura quando
 *   configurado (BILLING_DESCRIPTOR_*) e os créditos usados no ciclo; botão "Gerenciar assinatura".
 * - É aviso de cobrança, não marketing: sai mesmo para quem se descadastrou do marketing.
 * - Dedupe por claim em email_sequence_logs (sequence `renewal_reminder`, 1 por assinatura e ciclo).
 * - Desligado por padrão: RENEWAL_REMINDER_EMAIL=on liga.
 * - Frase do banco (07/12/2026): se o banco bloquear compra online/internacional, liberar no app antes da data, ou
 *   chamar no WhatsApp/Telegram (os links do rodapé x1). Sem oferta, preço, bônus nem crédito.
 * - Holdout de 20% (07/12/2026): sha256(subscriptionId), 1º byte % 5 === 0 = controle. O controle passa pelos MESMOS
 *   filtros, não recebe e-mail e grava a mesma linha de email_sequence_logs (mesma emailKey, mesmo dedupe por ciclo)
 *   com sequence `renewal_reminder_holdout`. A tabela não tem coluna de metadados e o banco não usa prisma migrate:
 *   a coluna `sequence` é o rótulo do grupo. Leitura: tratado = `renewal_reminder`, controle =
 *   `renewal_reminder_holdout`; o subId e o fim do ciclo saem da emailKey nos dois.
 */
export const RENEWAL_REMINDER_SEQUENCE = 'renewal_reminder';
export const RENEWAL_REMINDER_HOLDOUT_SEQUENCE = 'renewal_reminder_holdout';

/** 20% de controle, fixo por assinatura (o mesmo grupo em todo ciclo). */
export function isRenewalReminderHoldout(subscriptionId: string): boolean {
  return createHash('sha256').update(subscriptionId).digest()[0] % 5 === 0;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RUN_LIMIT = 500;
/** Ciclo mensal: entre 25 e 35 dias (a PP e a Cakto renovam a cada 30). */
const MONTHLY_MIN_MS = 25 * DAY_MS;
const MONTHLY_MAX_MS = 35 * DAY_MS;
/** A última cobrança precisa ser deste ciclo: no máximo 40 dias antes do fim do período. */
const LAST_PAYMENT_MAX_AGE_MS = 40 * DAY_MS;

const ANNUAL_SLUG = /-(anual|annual|yearly|ano)$/i;

/** Plano e período de renovação MENSAL (o texto diz "este mês" e o valor é o da última cobrança). */
export function isMonthlyRenewal(sub: {
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  plan: { slug: string; basePlanSlug?: string | null };
}): boolean {
  if (ANNUAL_SLUG.test(sub.plan.slug) || ANNUAL_SLUG.test(sub.plan.basePlanSlug ?? '')) return false;
  const length = sub.currentPeriodEnd.getTime() - sub.currentPeriodStart.getTime();
  return length >= MONTHLY_MIN_MS && length <= MONTHLY_MAX_MS;
}

export function renewalReminderKey(subscriptionId: string, periodEnd: Date): string {
  return `${RENEWAL_REMINDER_SEQUENCE}:${subscriptionId}:${periodEnd.toISOString().slice(0, 10)}`;
}

/** Janela do D-3: o fim do período cai entre 2 e 3 dias à frente (o cron roda 1×/dia, cada ciclo entra 1 vez). */
export function reminderWindow(now: Date): { gt: Date; lte: Date } {
  return { gt: new Date(now.getTime() + 2 * DAY_MS), lte: new Date(now.getTime() + 3 * DAY_MS) };
}

@Injectable()
export class RenewalReminderService {
  private readonly logger = new Logger(RenewalReminderService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
  ) {}

  isEnabled(): boolean {
    return isFlagOn(this.configService.get<string>(RENEWAL_REMINDER_EMAIL_ENV));
  }

  /** 1×/dia às 15h UTC (12h BRT). */
  @Cron('0 15 * * *')
  async run(now: Date = new Date()): Promise<{ due: number; sent: number; holdout: number }> {
    const result = { due: 0, sent: 0, holdout: 0 };
    if (!this.isEnabled()) return result;
    try {
      const subs = await this.prisma.subscription.findMany({
        where: {
          status: SubscriptionStatus.ACTIVE,
          cancelAtPeriodEnd: false,
          paymentProvider: { in: ['perfectpay', 'cakto'] },
          currentPeriodEnd: reminderWindow(now),
          plan: { slug: { not: 'free' } },
          user: { isActive: true },
        },
        orderBy: { currentPeriodEnd: 'asc' },
        take: RUN_LIMIT,
        select: {
          id: true,
          userId: true,
          currentPeriodStart: true,
          currentPeriodEnd: true,
          paymentProvider: true,
          plan: { select: { slug: true, name: true, basePlanSlug: true } },
          user: {
            select: { id: true, email: true, name: true, locale: true, country: true, signupBrand: true },
          },
        },
      });
      for (const sub of subs) {
        if (isPrepaidPlanSlug(sub.plan.slug) || !isMonthlyRenewal(sub)) continue;
        result.due++;
        try {
          const outcome = await this.remind(sub);
          if (outcome === 'sent') result.sent++;
          else if (outcome === 'holdout') result.holdout++;
        } catch (error: unknown) {
          this.logger.error(`Lembrete de renovação (sub ${sub.id}): ${messageOf(error)}`);
        }
      }
      if (result.sent || result.holdout) {
        this.logger.log(`Lembrete de renovação: ${result.sent}/${result.due} enviado(s), ${result.holdout} no controle`);
      }
    } catch (error: unknown) {
      this.logger.error(`Varredura do lembrete de renovação falhou: ${messageOf(error)}`);
    }
    return result;
  }

  private async remind(sub: {
    id: string;
    userId: string;
    currentPeriodStart: Date;
    currentPeriodEnd: Date;
    paymentProvider: string | null;
    plan: { slug: string; name: string; basePlanSlug?: string | null };
    user: { id: string; email: string; name: string | null; locale: string | null; country: string | null; signupBrand: string | null };
  }): Promise<'sent' | 'holdout' | 'skipped'> {
    // valor real: a última cobrança concluída desta assinatura; sem ela, não há número para dizer
    const lastPayment = await this.prisma.payment.findFirst({
      where: { subscriptionId: sub.id, status: 'COMPLETED', amountCents: { gt: 0 } },
      orderBy: { createdAt: 'desc' },
      select: { amountCents: true, currency: true, createdAt: true },
    });
    if (!lastPayment) return 'skipped';
    // cobrança de outro ciclo (parcelado, troca de preço): o número não seria o da próxima cobrança
    if (sub.currentPeriodEnd.getTime() - lastPayment.createdAt.getTime() > LAST_PAYMENT_MAX_AGE_MS) return 'skipped';

    // 1º mês de entrada: a última cobrança é a de entrada (ex.: US$ 14,90), mas a PP renova pelo preço cheio do plano
    // base. O e-mail diz o preço e o nome do base na moeda da cobrança; sem esse preço não há número certo: pula.
    let renewal = { amountCents: lastPayment.amountCents, currency: lastPayment.currency, planName: sub.plan.name };
    if (isFirstMonthOfferSlug(sub.plan.slug) && sub.plan.basePlanSlug) {
      const basePrice = await this.prisma.planPrice.findFirst({
        where: { currency: lastPayment.currency.toUpperCase(), isActive: true, plan: { slug: sub.plan.basePlanSlug } },
        select: { priceCents: true, plan: { select: { name: true } } },
      });
      if (!basePrice || basePrice.priceCents <= 0) return 'skipped';
      renewal = { amountCents: basePrice.priceCents, currency: lastPayment.currency, planName: basePrice.plan.name };
    }

    // controle: mesma elegibilidade do tratado, nenhum e-mail, a mesma linha de log com o rótulo do grupo
    if (isRenewalReminderHoldout(sub.id)) {
      try {
        await this.prisma.emailSequenceLog.create({
          data: {
            userId: sub.userId,
            sequence: RENEWAL_REMINDER_HOLDOUT_SEQUENCE,
            emailKey: renewalReminderKey(sub.id, sub.currentPeriodEnd),
          },
          select: { id: true },
        });
        return 'holdout';
      } catch (error: unknown) {
        if ((error as { code?: string } | null)?.code === 'P2002') return 'skipped';
        throw error;
      }
    }

    let claimId: string;
    try {
      const claim = await this.prisma.emailSequenceLog.create({
        data: {
          userId: sub.userId,
          sequence: RENEWAL_REMINDER_SEQUENCE,
          emailKey: renewalReminderKey(sub.id, sub.currentPeriodEnd),
        },
        select: { id: true },
      });
      claimId = claim.id;
    } catch (error: unknown) {
      if ((error as { code?: string } | null)?.code === 'P2002') return 'skipped';
      throw error;
    }

    let emailSent = false;
    try {
      const locale = emailLocaleOf(sub.user);
      const brand = resolveBrand(sub.user.signupBrand);
      const siteUrl = brand.key === 'taml' ? appBaseUrl() : brand.frontendUrl.replace(/\/+$/, '');
      const balance = await this.prisma.creditBalance.findUnique({
        where: { userId: sub.userId },
        select: { planCreditsUsed: true },
      });
      const descriptor = billingDescriptorFor(sub.paymentProvider, {
        BILLING_DESCRIPTOR: this.configService.get<string>('BILLING_DESCRIPTOR'),
        BILLING_DESCRIPTOR_PERFECTPAY: this.configService.get<string>('BILLING_DESCRIPTOR_PERFECTPAY'),
        BILLING_DESCRIPTOR_CAKTO: this.configService.get<string>('BILLING_DESCRIPTOR_CAKTO'),
      });
      const { subject, body } = buildRenewalReminderEmail(
        {
          planName: prepaidPlanDisplayName(renewal.planName),
          renewAt: sub.currentPeriodEnd,
          amountCents: renewal.amountCents,
          currency: renewal.currency,
          descriptor,
          creditsUsed: balance?.planCreditsUsed ?? 0,
          manageUrl: `${siteUrl}/${sitePathFor(toMailLocale(locale))}/perfil?utm_source=email&utm_campaign=renewal_reminder`,
          contact: this.contactLinks(sub.user.signupBrand, x1LocaleFrom(toMailLocale(locale))),
        },
        locale,
        { mia: showMiaFor(sub.user.signupBrand) },
      );
      const resendId = await sendMiaEmail(this.emailService, {
        recipient: sub.user,
        subject,
        bodyMarkdown: body,
        plan: sub.plan.name,
      });
      if (!resendId) {
        // e-mail não configurado: libera a reserva para a próxima rodada
        await this.prisma.emailSequenceLog.delete({ where: { id: claimId } }).catch(() => undefined);
        return 'skipped';
      }
      emailSent = true;
      await this.prisma.emailSequenceLog
        .update({ where: { id: claimId }, data: { resendEmailId: resendId } })
        .catch(() => undefined);
      return 'sent';
    } catch (error: unknown) {
      // a reserva só sai se o e-mail NÃO saiu (senão o mesmo aviso de cobrança iria 2×)
      if (!emailSent) await this.prisma.emailSequenceLog.delete({ where: { id: claimId } }).catch(() => undefined);
      throw error;
    }
  }

  /**
   * WhatsApp + Telegram da frase do banco: mesmo critério do rodapé (EmailService.withX1 e o contactX1 do D0) — só na
   * marca TAML e com EMAIL_X1_LINKS ligado; fora disso a frase pede para responder o e-mail.
   */
  private contactLinks(
    signupBrand: string | null,
    locale: ReturnType<typeof x1LocaleFrom>,
  ): { whatsappUrl: string; telegramUrl: string } | null {
    if (!showMiaFor(signupBrand)) return null;
    if ((this.configService.get<string>('EMAIL_X1_LINKS') ?? '').trim().toLowerCase() === 'off') return null;
    return { whatsappUrl: x1WhatsAppUrl(locale), telegramUrl: x1TelegramUrl(locale) };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
