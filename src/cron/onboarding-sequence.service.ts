import { resolveBrand } from '../brand/brand';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { x1LocaleFrom } from '../email/x1-footer';
import { SettingsService, SETTING_KEYS } from '../settings/settings.service';
import { CronLoggerService } from './cron-logger.service';
import { renderMarkdownToEmailHtml } from '../admin-emails/helpers/markdown.helper';
import { wrapInBroadcastTemplate } from '../admin-emails/helpers/email-template.helper';
import { applyMergeTags, buildMergeVars } from '../admin-emails/helpers/merge-tags.helper';
import {
  ONBOARDING_EMAILS,
  POST_SUBSCRIPTION_EMAILS,
  pickNextSequenceEmail,
  resolveEmailLocale,
  type SequenceEmail,
} from '../email-sequences/onboarding-sequence-templates';
import { withDescriptorLine } from '../email-sequences/retencao-templates';
import { billingDescriptorFor } from '../payments/billing-descriptor';

const SCHEDULE = '0 13 * * *'; // 1x/dia às 13h UTC = 10h BRT

/** Email expira se o dia dele passou há mais deste tanto de dias (sem rajada retroativa). */
const CATCHUP_DAYS = 3;

/** A partir deste tanto de pessoas na vez, um dia sem nenhum envio é falha do provedor, não acaso. */
const MIN_DUE_TO_FAIL = 5;

/** Dia em que havia e-mail para sair e nenhum saiu termina em ERROR, em vez de SUCCESS com zero. */
export function assertSequenceDelivered(tracks: { due: number; sent: number }[]): void {
  const due = tracks.reduce((sum, track) => sum + track.due, 0);
  const sent = tracks.reduce((sum, track) => sum + track.sent, 0);
  if (due >= MIN_DUE_TO_FAIL && sent === 0) {
    throw new Error(`Nenhum e-mail saiu: ${due} pessoas estavam na vez e nenhuma recebeu`);
  }
}

/**
 * O cadastro cria uma assinatura ACTIVE do plano grátis (936 de 936 contas novas em 21 dias, leitura de 23/11/2026).
 * Por isso a trilha de conversão (exige "nenhuma assinatura") nunca enviou um e-mail, e a pós-assinatura dizia
 * "sua assinatura está ativa" a quem não pagou. Env `CONVERSION_TRACK_FREE_PLAN_SINCE` (data ISO):
 * - vazia ou inválida = comportamento antigo (nada muda no deploy);
 * - com data = conta grátis criada a partir dela entra na trilha de conversão, e a pós-assinatura fica só com plano pago.
 *   Só contas novas a partir da data: ligar não dispara rajada para a base antiga.
 */
export function readFreePlanSince(raw: string | undefined | null): Date | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

interface SequenceRecipient {
  userId: string;
  email: string;
  name: string | null;
  plan: string | null;
  /** user.locale cru do banco — resolvido pra pt-BR/en/es na hora do envio. */
  locale: string | null;
  /** users.signup_brand: site em que a conta nasceu (null = The AI Model Lab) — marca e links do e-mail */
  signupBrand?: string | null;
  /** candy-retencao L17: gateway da assinatura (nome na fatura no e-mail de ativação; sem BILLING_DESCRIPTOR_* nada muda) */
  paymentProvider?: string | null;
}

@Injectable()
export class OnboardingSequenceService {
  private readonly logger = new Logger(OnboardingSequenceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
    private readonly settingsService: SettingsService,
    private readonly cronLogger: CronLoggerService,
  ) {}

  @Cron(SCHEDULE)
  async processSequences(): Promise<void> {
    try {
      // Flag editável pelo admin em /admin/emails (tabela app_settings)
      const enabled = await this.settingsService.getBool(
        SETTING_KEYS.onboardingSequenceEnabled,
        false,
      );
      if (!enabled) {
        this.logger.log('Sequência de onboarding desativada no admin — pulando');
        return;
      }

      await this.cronLogger.wrap(
        {
          cronName: 'OnboardingSequenceService.processSequences',
          schedule: SCHEDULE,
        },
        async () => {
          const appUrl =
            this.configService.get<string>('FRONTEND_URL')?.split(',')[0]?.trim() ||
            'https://theaimodelab.com';
          const logoUrl = this.configService.get<string>('LOGO_URL') || '';

          const conversion = await this.processConversionTrack(appUrl, logoUrl);
          const postSub = await this.processPostSubscriptionTrack(appUrl, logoUrl);

          assertSequenceDelivered([conversion, postSub]);
          return { conversion, postSub };
        },
      );
    } catch (err: any) {
      this.logger.error(`processSequences falhou: ${err.message}`);
    }
  }

  // ────────────────────────────────────────────────────────
  // Trilha de conversão: cadastrou, nunca assinou
  // ────────────────────────────────────────────────────────
  private async processConversionTrack(appUrl: string, logoUrl: string) {
    const maxOffset = Math.max(...ONBOARDING_EMAILS.map((e) => e.offsetDays));
    const cutoff = this.daysAgo(maxOffset + CATCHUP_DAYS);

    const freePlanSince = readFreePlanSince(this.configService.get<string>('CONVERSION_TRACK_FREE_PLAN_SINCE'));
    const users = await this.prisma.user.findMany({
      where: freePlanSince
        ? {
            isActive: true,
            emailVerified: true,
            marketingOptOut: false,
            createdAt: { gte: cutoff > freePlanSince ? cutoff : freePlanSince },
            // Nunca teve plano pago (ativo, cancelado ou past_due); a assinatura do plano grátis não conta.
            subscriptions: { none: { plan: { slug: { not: 'free' } } } },
            // Já comprou pacote avulso: a trilha vende o Mini, que só vale na 1ª compra.
            payments: { none: { status: 'COMPLETED', amountCents: { gt: 0 } } },
          }
        : {
            isActive: true,
            emailVerified: true,
            marketingOptOut: false,
            createdAt: { gte: cutoff },
            // Nunca passou pelo checkout — quem já tem qualquer assinatura
            // (ativa, cancelada, past_due) sai da trilha de conversão.
            subscriptions: { none: {} },
            payments: { none: { status: 'COMPLETED', amountCents: { gt: 0 } } },
          },
      select: {
        id: true,
        email: true,
        name: true,
        locale: true,
        signupBrand: true,
        createdAt: true,
        emailSequenceLogs: { select: { emailKey: true } },
      },
    });

    let due = 0;
    let sent = 0;
    for (const user of users) {
      const sentKeys = new Set(user.emailSequenceLogs.map((l) => l.emailKey));
      const emailToSend = pickNextSequenceEmail(
        ONBOARDING_EMAILS,
        this.daysSince(user.createdAt),
        sentKeys,
        CATCHUP_DAYS,
      );
      if (!emailToSend) continue;
      due++;

      const ok = await this.sendSequenceEmail(
        emailToSend,
        { userId: user.id, email: user.email, name: user.name, plan: null, locale: user.locale, signupBrand: user.signupBrand },
        appUrl,
        logoUrl,
      );
      if (ok) sent++;
    }

    this.logger.log(`Trilha de conversão: ${users.length} usuários na janela, ${sent} emails enviados`);
    return { usersInWindow: users.length, due, sent };
  }

  // ────────────────────────────────────────────────────────
  // Trilha pós-assinatura: assinou → ativação
  // ────────────────────────────────────────────────────────
  private async processPostSubscriptionTrack(appUrl: string, logoUrl: string) {
    const maxOffset = Math.max(...POST_SUBSCRIPTION_EMAILS.map((e) => e.offsetDays));
    const cutoff = this.daysAgo(maxOffset + CATCHUP_DAYS);

    const freePlanSince = readFreePlanSince(this.configService.get<string>('CONVERSION_TRACK_FREE_PLAN_SINCE'));
    const subs = await this.prisma.subscription.findMany({
      where: {
        status: 'ACTIVE',
        createdAt: { gte: cutoff },
        // com a correção ligada, "assinatura ativa" é só plano pago (o grátis vai para a trilha de conversão)
        ...(freePlanSince ? { plan: { slug: { not: 'free' } } } : {}),
        user: {
          isActive: true,
          emailVerified: true,
        },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        createdAt: true,
        paymentProvider: true,
        plan: { select: { name: true } },
        user: {
          select: {
            id: true,
            email: true,
            name: true,
            locale: true,
            signupBrand: true,
            emailSequenceLogs: { select: { emailKey: true } },
          },
        },
      },
    });

    // Uma trilha por usuário — se houver mais de uma assinatura recente,
    // vale a mais nova (primeira no orderBy desc).
    const byUser = new Map<string, (typeof subs)[number]>();
    for (const sub of subs) {
      if (!byUser.has(sub.user.id)) byUser.set(sub.user.id, sub);
    }

    let due = 0;
    let sent = 0;
    for (const sub of byUser.values()) {
      const sentKeys = new Set(sub.user.emailSequenceLogs.map((l) => l.emailKey));
      const emailToSend = pickNextSequenceEmail(
        POST_SUBSCRIPTION_EMAILS,
        this.daysSince(sub.createdAt),
        sentKeys,
        CATCHUP_DAYS,
      );
      if (!emailToSend) continue;
      due++;

      const ok = await this.sendSequenceEmail(
        emailToSend,
        {
          userId: sub.user.id,
          email: sub.user.email,
          name: sub.user.name,
          plan: sub.plan.name,
          locale: sub.user.locale,
          signupBrand: sub.user.signupBrand,
          paymentProvider: sub.paymentProvider,
        },
        appUrl,
        logoUrl,
      );
      if (ok) sent++;
    }

    this.logger.log(`Trilha pós-assinatura: ${byUser.size} assinantes na janela, ${sent} emails enviados`);
    return { subscribersInWindow: byUser.size, due, sent };
  }

  // ────────────────────────────────────────────────────────
  // Envio — mesmo pipeline de render dos broadcasts do admin
  // ────────────────────────────────────────────────────────
  private async sendSequenceEmail(
    template: SequenceEmail,
    recipient: SequenceRecipient,
    appUrl: string,
    logoUrl: string,
  ): Promise<boolean> {
    try {
      // conta que nasceu noutra marca (Funvmake): links, logo, nome e remetente dela
      const brand = resolveBrand(recipient.signupBrand);
      const brandAppUrl = brand.key === 'taml' ? appUrl : brand.frontendUrl;
      const brandLogoUrl = brand.key === 'taml' ? logoUrl : brand.logoUrl || logoUrl;
      const emailLocale = resolveEmailLocale(recipient.locale);
      const content = template.content[emailLocale];
      // candy-retencao L17: o nome na fatura no e-mail de ativação da Perfect Pay/Cakto (só com BILLING_DESCRIPTOR_*)
      const descriptor =
        template.key === 'postsub_1_activation' && recipient.paymentProvider
          ? billingDescriptorFor(recipient.paymentProvider, {
              BILLING_DESCRIPTOR: this.configService.get<string>('BILLING_DESCRIPTOR'),
              BILLING_DESCRIPTOR_PERFECTPAY: this.configService.get<string>('BILLING_DESCRIPTOR_PERFECTPAY'),
              BILLING_DESCRIPTOR_CAKTO: this.configService.get<string>('BILLING_DESCRIPTOR_CAKTO'),
            })
          : null;
      const innerHtml = await renderMarkdownToEmailHtml(
        withDescriptorLine(content.body(brandAppUrl, { mia: brand.key === 'taml' }), emailLocale, descriptor),
      );
      const wrappedHtml = wrapInBroadcastTemplate(innerHtml, brandLogoUrl, x1LocaleFrom(recipient.locale));
      const vars = buildMergeVars({
        name: recipient.name,
        plan: recipient.plan,
        email: recipient.email,
      });
      const html = applyMergeTags(wrappedHtml, vars);
      const subject = applyMergeTags(
        brand.key === 'taml' ? content.subject : (content.subjectNeutral ?? content.subject),
        vars,
      );

      const { id } = await this.emailService.sendRawEmail({
        to: recipient.email,
        subject,
        html,
        brand,
        x1Locale: x1LocaleFrom(recipient.locale),
        marketing: { locale: x1LocaleFrom(recipient.locale) },
      });
      if (!id) {
        this.logger.warn(`Email ${template.key} não enviado para ${recipient.email} (service não configurado)`);
        return false;
      }

      await this.prisma.emailSequenceLog.create({
        data: {
          userId: recipient.userId,
          sequence: template.sequence,
          emailKey: template.key,
          resendEmailId: id,
        },
      });

      this.logger.log(`Sequência ${template.key} enviada para ${recipient.email} (resend id: ${id})`);
      return true;
    } catch (err: any) {
      // Violação do unique (userId, emailKey) = corrida benigna — já foi enviado.
      if (err.code === 'P2002') return false;
      this.logger.error(`Sequência ${template.key} falhou para ${recipient.email}: ${err.message}`);
      return false;
    }
  }

  private daysSince(date: Date): number {
    return Math.floor((Date.now() - date.getTime()) / (24 * 60 * 60 * 1000));
  }

  private daysAgo(days: number): Date {
    return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  }
}
