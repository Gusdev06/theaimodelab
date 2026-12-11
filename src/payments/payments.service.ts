import { resolveBrand } from '../brand/brand';
import { envFlagOn } from '../common/env-flag';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { liveFreeGenerationType } from '../pending-grants/pending-grants.service';
import { FreeGenerationType, PaymentStatus, PaymentType, Prisma } from '@prisma/client';
import { EmailService } from '../email/email.service';
import { AsaasSubscriptionsService } from './asaas-subscriptions.service';
import { StripeService } from './stripe.service';
import { MetaConversionsService } from '../meta/meta-conversions.service';
import { renewalEarnsCommission, resolveAffiliateRecurringWindow } from '../affiliates/affiliate-recurring';
import { computeAffiliateNetCents, warnDiscardedAffiliateGatewayFees } from '../affiliates/affiliate-net';
import { affiliatePayoutCapsEnabled, affiliatePayoutRule } from '../affiliates/affiliate-payout-policy';
import {
  DEFAULT_FX_USD_BRL,
  affiliateProductKey,
  directCapWithSecondLevel,
  isNewAffiliateForCap,
  newAffiliatePlanCapPercent,
  packZeroLossCapPercent,
  parseAffiliateCapNewSince,
  parseAffiliatePercentByPlan,
  resolveEffectiveAffiliatePercent,
} from '../affiliates/affiliate-percent-by-plan';
import {
  AFFILIATE_EARNING_LEVEL_DIRECT,
  AFFILIATE_EARNING_LEVEL_PARENT,
  computeSecondLevelCommissionCents,
  resolveSecondLevelPercent,
} from '../affiliates/affiliate-second-level';
import {
  ANNUAL_FIRST_MONTH_BONUS_DESCRIPTION,
  ANNUAL_FIRST_MONTH_BONUS_KIND,
  computeAnnualFirstMonthBonusCredits,
} from './annual-bonus';
import { isPrepaidPlanSlug } from '../plans/prepaid-plan';
import {
  activationPlanCredits,
  addBillingPeriod,
  affiliateMaxPercentForPlan,
  billingPeriodMonths,
  firstMonthRenewsOnBaseEnabled,
  minAffiliateCap,
  isCandyBillingPlan,
  isFirstMonthOfferSlug,
  subscriptionBillingNote,
} from '../plans/candy-vitrine';

const ULTRA_BASIC_WELCOME_FREE_GENERATIONS = 2;
/** Validade do cookie _fbc da Meta: 90 dias. */
const META_IDS_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/** Cobrança atrasada da mesma recorrência reabre a assinatura cancelada pelo cron (padrão ligado; `off` volta ao antigo). */
export function lapsedRenewalReopenEnabled(): boolean {
  return (process.env.LAPSED_RENEWAL_REOPEN ?? 'on').trim().toLowerCase() !== 'off';
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly asaasSubscriptionsService: AsaasSubscriptionsService,
    private readonly stripeService: StripeService,
    private readonly metaConversionsService: MetaConversionsService,
  ) {}

  /**
   * Serializa o processamento do MESMO pagamento externo. A checagem
   * `payment.findFirst({ externalPaymentId })` dentro da transaction não basta: em
   * READ COMMITTED, dois webhooks da mesma cobrança chegando juntos (ex.: Cakto
   * `purchase_approved` + `subscription_created`, ou reenvio da Perfect Pay) enxergam
   * "nenhum pagamento" ao mesmo tempo e gravam dois — com assinatura gêmea e crédito
   * em dobro (achado 29/09/2026: 99 pagamentos duplicados). O advisory lock faz o
   * segundo esperar o commit do primeiro e então cair no skip de idempotência.
   */
  private async lockExternalPayment(tx: Prisma.TransactionClient, externalPaymentId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${externalPaymentId}, 0))`;
  }

  async createPayment(
    userId: string,
    type: PaymentType,
    amountCents: number,
    provider: string,
    metadata?: Prisma.InputJsonValue,
  ) {
    return this.prisma.payment.create({
      data: {
        userId,
        type,
        amountCents,
        provider,
        metadata: metadata ?? Prisma.JsonNull,
      },
    });
  }

  async updatePaymentStatus(
    id: string,
    status: PaymentStatus,
    externalPaymentId?: string,
  ) {
    return this.prisma.payment.update({
      where: { id },
      data: {
        status,
        ...(externalPaymentId && { externalPaymentId }),
      },
    });
  }

  async findByExternalPaymentId(externalPaymentId: string) {
    return this.prisma.payment.findFirst({
      where: { externalPaymentId },
    });
  }

  /**
   * Processa o primeiro pagamento de uma assinatura (checkout.session.completed).
   * Cria subscription local, inicializa créditos e registra payment.
   */
  async processSubscriptionPayment(
    userId: string,
    planSlug: string,
    stripeSubscriptionId: string,
    amountCents: number,
    externalPaymentId: string,
    currency: string,
    referredByCode?: string,
  ): Promise<void> {
    const plan = await this.prisma.plan.findUnique({
      where: { slug: planSlug },
    });

    if (!plan) {
      throw new NotFoundException(`Plano "${planSlug}" não encontrado`);
    }

    const now = new Date();
    const periodEnd = new Date(now);
    periodEnd.setMonth(periodEnd.getMonth() + 1);

    const transactionResult = await this.prisma.$transaction(async (tx) => {
      // Idempotência: lock + check DENTRO da transaction para evitar race condition
      await this.lockExternalPayment(tx, externalPaymentId);
      const existingPayment = await tx.payment.findFirst({
        where: { externalPaymentId },
      });
      if (existingPayment) {
        this.logger.log(
          `Payment ${externalPaymentId} already exists, skipping subscription creation`,
        );
        return { processed: false };
      }

      // Cancelar subscriptions anteriores do usuário
      await tx.subscription.updateMany({
        where: {
          userId,
          status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] },
        },
        data: {
          status: 'CANCELED',
          cancelAtPeriodEnd: false,
        },
      });

      // Criar subscription local
      const subscription = await tx.subscription.create({
        data: {
          userId,
          planId: plan.id,
          status: 'ACTIVE',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          paymentProvider: 'stripe',
          externalSubscriptionId: stripeSubscriptionId,
        },
      });

      // Inicializar/resetar saldo de créditos
      await tx.creditBalance.upsert({
        where: { userId },
        create: {
          userId,
          planCreditsRemaining: plan.creditsPerMonth,
          bonusCreditsRemaining: 0,
          planCreditsUsed: 0,
          periodStart: now,
          periodEnd: periodEnd,
        },
        update: {
          planCreditsRemaining: plan.creditsPerMonth,
          planCreditsUsed: 0,
          periodStart: now,
          periodEnd: periodEnd,
        },
      });

      // Registrar transação de créditos
      const payment = await tx.payment.create({
        data: {
          userId,
          type: 'SUBSCRIPTION',
          amountCents,
          currency: currency.toUpperCase(),
          status: 'COMPLETED',
          provider: 'stripe',
          externalPaymentId,
          subscriptionId: subscription.id,
        },
      });

      await tx.creditTransaction.create({
        data: {
          userId,
          type: 'SUBSCRIPTION_RENEWAL',
          amount: plan.creditsPerMonth,
          source: 'plan',
          description: `Assinatura criada — plano ${plan.name}`,
          paymentId: payment.id,
        },
      });

      // Registrar comissão do afiliado se o usuário foi indicado
      await this.recordAffiliateEarning(tx, userId, payment, amountCents, referredByCode);

      // Welcome bonus Ultra Basic: 2 vídeos grátis (THEAIMODELAB_FAST) no primeiro acesso.
      // Idempotente por usuário: só concede se o user nunca teve ultra-basic antes.
      if (plan.slug === 'ultra-basic') {
        const priorUltraBasic = await tx.subscription.findFirst({
          where: { userId, planId: plan.id, id: { not: subscription.id } },
          select: { id: true },
        });
        if (!priorUltraBasic) {
          // C20: THEAIMODELAB_FAST (Veo Vertex) está desligado; com PP_BUNDLE_LIVE_TYPES=on vira SEEDREAM_LITE, que roda
          const welcomeType = liveFreeGenerationType(FreeGenerationType.THEAIMODELAB_FAST);
          await tx.userFreeGeneration.upsert({
            where: { userId_type: { userId, type: welcomeType } },
            create: {
              userId,
              type: welcomeType,
              remaining: ULTRA_BASIC_WELCOME_FREE_GENERATIONS,
            },
            update: { remaining: { increment: ULTRA_BASIC_WELCOME_FREE_GENERATIONS } },
          });
          this.logger.log(
            `Granted Ultra Basic welcome bonus (${ULTRA_BASIC_WELCOME_FREE_GENERATIONS}× ${welcomeType}) to user ${userId}`,
          );
        }
      }

      return { processed: true, paymentId: payment.id };
    });

    if (!transactionResult.processed) {
      return;
    }

    this.logger.log(
      `Processed subscription payment for user ${userId}, plan ${planSlug}`,
    );

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        country: true,
        fbp: true,
        fbc: true,
        fbclid: true,
        createdAt: true,
        signupBrand: true,
      },
    });

    if (user?.email) {
      await this.emailService.sendSubscriptionEmail(
        user.email,
        user.name,
        plan.name,
        plan.creditsPerMonth,
        resolveBrand(user.signupBrand),
      );
    }

    if (user?.email) {
      await this.metaConversionsService.trackPurchase({
        user: await this.withRecentMetaIds(user),
        eventId: externalPaymentId,
        contentId: plan.slug,
        contentName: plan.name,
        valueCents: amountCents,
        currency,
        orderId: externalPaymentId,
        provider: 'stripe',
        purchaseType: 'subscription',
      });
    }
  }

  /**
   * CAPI_ENRICH=on: o fbp e o fbc mais novos que o site mandou desta pessoa (eventos logados em analytics_events) no
   * lugar dos gravados no cadastro. Sem registro, ou com a flag desligada, seguem os do cadastro (TKT-461).
   */
  private async withRecentMetaIds<
    T extends { id: string; fbp: string | null; fbc: string | null },
  >(user: T): Promise<T> {
    if (!envFlagOn('CAPI_ENRICH')) return user;
    try {
      const event = await this.prisma.analyticsEvent.findFirst({
        where: {
          userId: user.id,
          createdAt: { gte: new Date(Date.now() - META_IDS_MAX_AGE_MS) },
          payload: { path: ['fbc'], string_starts_with: 'fb.' },
        },
        orderBy: { createdAt: 'desc' },
        select: { payload: true },
      });
      const ids = (event?.payload ?? {}) as { fbp?: unknown; fbc?: unknown };
      return {
        ...user,
        fbp: typeof ids.fbp === 'string' && ids.fbp ? ids.fbp : user.fbp,
        fbc: typeof ids.fbc === 'string' && ids.fbc ? ids.fbc : user.fbc,
      };
    } catch (error) {
      this.logger.warn(
        `CAPI_ENRICH: fbp/fbc recentes do usuário ${user.id} não lidos: ${error instanceof Error ? error.message : String(error)}`,
      );
      return user;
    }
  }

  /**
   * Ativa ou renova uma assinatura mensal paga via Perfect Pay.
   *
   * A recorrência é gerida pela Perfect Pay: cada cobrança mensal dispara um
   * webhook de venda aprovada, que cai aqui. Comportamento:
   *  - Assinatura perfectpay ativa do MESMO plano → renova (estende período +1 mês
   *    a partir do fim do período vigente, reseta créditos do plano).
   *  - Assinatura ativa de OUTRO plano → troca (cancela a antiga, cria a nova).
   *  - Sem assinatura ativa → cria nova (cancela quaisquer outras ativas).
   *
   * Idempotente pelo código da venda (Payment.externalPaymentId). Comissão de
   * afiliado só é registrada na primeira ativação; nas renovações, só quando a env
   * AFFILIATE_RECURRING_MONTHS liga a recorrência (ver affiliate-recurring.ts).
   */
  async activateOrRenewPerfectpaySubscription(params: {
    userId: string;
    planId: string;
    saleCode: string;
    /** Código estável da assinatura recorrente na PerfectPay (PPSUB…). Distingue
     *  renovação (mesmo código) de troca de plano (código novo). */
    subscriptionCode?: string;
    amountCents: number;
    currency: string;
    referredByCode?: string;
    /** Gateway que originou a venda. Default 'perfectpay' (USD). A Cakto ('cakto',
     *  BRL/Brasil) reutiliza este método passando provider:'cakto'. O provider é
     *  gravado em subscription/payment e usado para casar a assinatura correta. */
    provider?: string;
    /** R06: metadata do Payment novo (ex.: `{ origin }` do webhook com PAYMENT_ORIGIN_CAPTURE=on). Ausente = sem metadata, como sempre. */
    metadata?: Prisma.InputJsonValue;
  }): Promise<{ processed: boolean; reason?: string }> {
    const {
      userId,
      planId,
      saleCode,
      subscriptionCode,
      amountCents,
      currency,
      referredByCode,
      metadata,
    } = params;
    const provider = params.provider ?? 'perfectpay';

    const plan = await this.prisma.plan.findUnique({ where: { id: planId } });
    if (!plan) {
      throw new NotFoundException(`Plano "${planId}" não encontrado`);
    }

    // Anual: a cobrança cobre 12 meses, mas os créditos são mensais — o ciclo do
    // creditBalance fica em 1 mês e o cron AnnualCreditsRefillService recarrega a
    // cada virada até o fim da assinatura.
    // Pré-pago de 90 dias (*-90d): 3 meses de acesso e os créditos dos 3 meses de uma vez (o plano oculto já
    // guarda 3× o mensal em creditsPerMonth; não há recarga mensal para ele).
    // Trimestral (candy-vitrine L13): 3 meses de acesso, créditos mês a mês como o anual. 28 dias (L21):
    // 1 período de 28 dias (addBillingPeriod), créditos do período inteiro.
    const periodMonths = billingPeriodMonths(plan);
    // Pré-pago (slug *-30d) não renova sozinho: já nasce "cancelado no fim do período".
    // O cron de vencimento corta na hora do fim (sem a carência de 3 dias) e o site mostra
    // "acesso até {data}". Vale também na recompra, que antes voltava o flag para false.
    const cancelAtPeriodEnd = isPrepaidPlanSlug(plan.slug);

    let created = false;
    let skipped = false;
    let annualBonusCredits = 0;
    let grantedPlanCredits = plan.creditsPerMonth;
    // Plano em que a assinatura fica: o do postback, exceto a renovação da entrada que passa para o plano cheio.
    let effectivePlan = plan;

    await this.prisma.$transaction(async (tx) => {
      // Idempotência dentro da transaction (evita crédito duplicado em retries do webhook)
      await this.lockExternalPayment(tx, saleCode);
      const existingPayment = await tx.payment.findFirst({
        where: { externalPaymentId: saleCode },
      });
      if (existingPayment) {
        skipped = true;
        return;
      }

      const now = new Date();

      const activeSub = await tx.subscription.findFirst({
        where: {
          userId,
          paymentProvider: provider,
          status: { in: ['ACTIVE', 'PAST_DUE'] },
        },
        orderBy: { createdAt: 'desc' },
      });

      // Retentativa tardia (23/11): a Perfect Pay/Cakto recupera a cobrança da MESMA assinatura recorrente
      // dias depois do vencimento (mediana ~10 d; 15 de 19 voltaram depois da carência de 3 d), quando o
      // PerfectpaySubscriptionExpiryService já a pôs em CANCELED. [29/11, FONTES #22, relido em 06/12: na PP isso é
      // RECOMPRA da cliente, que a PP pendura no PPSUB antigo sem original_code; depois do subscription_expired/canceled
      // a PP não cobra sozinha.] Sem assinatura ativa no gateway, a cobrança
      // com o mesmo código PPSUB reabre a assinatura antiga: conta como renovação (torre e leitura da porta),
      // sem Purchase no CAPI, sem e-mail de boas-vindas e sem comissão de 1ª venda. Antes criava uma assinatura
      // nova (7 de 12 "assinaturas novas" de 20 a 23/11 eram isso). Desfazer: LAPSED_RENEWAL_REOPEN=off.
      const lapsedSub =
        !activeSub && subscriptionCode && !cancelAtPeriodEnd && lapsedRenewalReopenEnabled()
          ? await tx.subscription.findFirst({
              where: {
                userId,
                paymentProvider: provider,
                externalSubscriptionId: subscriptionCode,
                status: 'CANCELED',
              },
              orderBy: { createdAt: 'desc' },
            })
          : null;
      const renewSub = activeSub ?? lapsedSub;

      // 1º mês de entrada: toda renovação volta com o código da entrada. O plano cheio (basePlanSlug) é lido antes
      // do isRenewal porque a assinatura que já passou para ele também precisa casar no match legado sem PPSUB.
      const entradaBasePlan =
        renewSub && isFirstMonthOfferSlug(plan.slug) && plan.basePlanSlug
          ? await tx.plan.findUnique({ where: { slug: plan.basePlanSlug } })
          : null;
      const renewalBasePlan =
        entradaBasePlan && entradaBasePlan.billingInterval === plan.billingInterval ? entradaBasePlan : null;

      // Renovação = MESMA assinatura recorrente (mesmo código PPSUB). Quando o
      // postback traz o código da assinatura, casamos por ele; sem código (subs
      // legadas/admin sem PPSUB), caímos no match por plano para manter compat.
      const isRenewal = !!renewSub && (
        subscriptionCode
          ? renewSub.externalSubscriptionId === subscriptionCode
          : renewSub.planId === plan.id ||
            (firstMonthRenewsOnBaseEnabled() && !!renewalBasePlan && renewSub.planId === renewalBasePlan.id)
      );

      let subscription;
      if (isRenewal && renewSub) {
        if (lapsedSub) {
          // Reabrir a antiga não pode deixar outra assinatura ativa ao lado (ex.: a grátis do cadastro):
          // mesma regra da criação, que cancela as ativas antes de abrir a nova.
          await tx.subscription.updateMany({
            where: { userId, id: { not: lapsedSub.id }, status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
            data: { status: 'CANCELED', cancelAtPeriodEnd: false },
          });
          this.logger.log(
            `[RENOVACAO_TARDIA] user ${userId}: ${provider} ${subscriptionCode} cobrada depois da carência; assinatura ${lapsedSub.id} reaberta (venda ${saleCode})`,
          );
        }
        // Renovação: estende a partir do fim do período vigente. A PerfectPay pode
        // trocar o plano DENTRO da mesma assinatura recorrente (mesmo PPSUB), então
        // o planId segue o plano do postback, exceto a entrada (FIRST_MONTH_RENEWS_ON_BASE=on), que vai para o cheio.
        if (isFirstMonthOfferSlug(plan.slug) && plan.basePlanSlug && firstMonthRenewsOnBaseEnabled()) {
          if (renewalBasePlan) {
            effectivePlan = renewalBasePlan;
            if (renewSub.planId !== renewalBasePlan.id) {
              this.logger.log(
                `[ENTRADA_RENOVA_NO_BASE] user ${userId}: assinatura ${renewSub.id} sai de ${plan.slug} para ${renewalBasePlan.slug} (venda ${saleCode})`,
              );
            }
          } else {
            this.logger.warn(
              `[ENTRADA_SEM_BASE] user ${userId}: renovação de ${plan.slug} (venda ${saleCode}) sem plano base "${plan.basePlanSlug}" ` +
                `${entradaBasePlan ? `com o mesmo intervalo (${entradaBasePlan.billingInterval} ≠ ${plan.billingInterval})` : 'no banco'}; segue no plano de entrada`,
            );
          }
        }
        const base =
          renewSub.currentPeriodEnd > now ? renewSub.currentPeriodEnd : now;
        const periodEnd = new Date(base);
        addBillingPeriod(periodEnd, effectivePlan, billingPeriodMonths(effectivePlan));
        subscription = await tx.subscription.update({
          where: { id: renewSub.id },
          data: {
            planId: effectivePlan.id,
            status: 'ACTIVE',
            currentPeriodStart: now,
            currentPeriodEnd: periodEnd,
            cancelAtPeriodEnd,
            paymentRetryCount: 0,
            // Preenche o código PPSUB se ainda não estava salvo (ex.: sub legada/admin).
            externalSubscriptionId:
              subscriptionCode ?? renewSub.externalSubscriptionId,
          },
        });
      } else {
        // Primeira compra ou TROCA DE PLANO (upgrade/downgrade): cancela ativas e
        // cria nova. A recorrência antiga na PerfectPay é auto-cancelada por lá
        // ("new_subscription_purchased"), cujo postback é ignorado no webhook.
        if (cancelAtPeriodEnd && activeSub && provider === 'perfectpay') {
          // Pré-pago é compra avulsa: não há garantia de que a Perfect Pay cancele a
          // recorrência antiga. Marca no log para o suporte cancelar lá (cobrança em dobro).
          const replaced = await tx.plan.findUnique({
            where: { id: activeSub.planId },
            select: { slug: true },
          });
          if (!isPrepaidPlanSlug(replaced?.slug)) {
            this.logger.warn(
              `[PREPAGO_SOBRE_RECORRENTE] user ${userId}: pré-pago ${plan.slug} (venda ${saleCode}) substituiu a assinatura recorrente ${activeSub.externalSubscriptionId ?? activeSub.id} (${replaced?.slug ?? activeSub.planId}); conferir/cancelar a recorrência na Perfect Pay`,
            );
          }
        }
        await tx.subscription.updateMany({
          where: { userId, status: { in: ['ACTIVE', 'TRIALING', 'PAST_DUE'] } },
          data: { status: 'CANCELED', cancelAtPeriodEnd: false },
        });
        const periodEnd = new Date(now);
        addBillingPeriod(periodEnd, plan, periodMonths);
        subscription = await tx.subscription.create({
          data: {
            userId,
            planId: plan.id,
            status: 'ACTIVE',
            currentPeriodStart: now,
            currentPeriodEnd: periodEnd,
            cancelAtPeriodEnd,
            paymentProvider: provider,
            // Guarda o código ESTÁVEL da assinatura (PPSUB…) quando houver; senão o
            // código da venda como fallback.
            externalSubscriptionId: subscriptionCode ?? saleCode,
          },
        });
        created = true;
      }

      // Reset dos créditos do plano (não acumulam). bonusCreditsRemaining é preservado no update.
      // No anual o ciclo de crédito é de 1 mês (não o período de 12 da assinatura).
      const creditPeriodEnd =
        billingPeriodMonths(effectivePlan) === 1 || isPrepaidPlanSlug(effectivePlan.slug) ? subscription.currentPeriodEnd : (() => { const d = new Date(now); d.setMonth(d.getMonth() + 1); return d; })();
      // 1º mês de entrada (candy-vitrine L03): na ativação, FIRST_MONTH_CREDITS; renovação e todo outro plano = cheio.
      const planCredits = created ? activationPlanCredits(plan) : effectivePlan.creditsPerMonth;
      grantedPlanCredits = planCredits;
      await tx.creditBalance.upsert({
        where: { userId },
        create: {
          userId,
          planCreditsRemaining: planCredits,
          bonusCreditsRemaining: 0,
          planCreditsUsed: 0,
          periodStart: now,
          periodEnd: creditPeriodEnd,
        },
        update: {
          planCreditsRemaining: planCredits,
          planCreditsUsed: 0,
          periodStart: now,
          periodEnd: creditPeriodEnd,
        },
      });

      // Plano VENDIDO gravado no pagamento da 1ª cobrança da entrada: a renovação move a assinatura para o plano cheio e
      // os relatórios que leem o plano pela assinatura passariam a ver a venda de entrada como plano cheio.
      const paymentMetadata: Prisma.InputJsonValue | undefined =
        created && isFirstMonthOfferSlug(plan.slug)
          ? { ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? (metadata as Prisma.InputJsonObject) : {}), planSlug: plan.slug }
          : metadata;
      const payment = await tx.payment.create({
        data: {
          userId,
          type: 'SUBSCRIPTION',
          amountCents,
          currency: currency.toUpperCase(),
          status: 'COMPLETED',
          provider,
          externalPaymentId: saleCode,
          subscriptionId: subscription.id,
          ...(paymentMetadata !== undefined ? { metadata: paymentMetadata } : {}),
        },
      });

      await tx.creditTransaction.create({
        data: {
          userId,
          type: 'SUBSCRIPTION_RENEWAL',
          amount: planCredits,
          source: 'plan',
          description: created
            ? `Assinatura criada — plano ${plan.name}`
            : `Renovação do plano ${effectivePlan.name} — ${effectivePlan.creditsPerMonth} créditos`,
          paymentId: payment.id,
        },
      });

      // Bônus do anual no 1º mês (atrás da env ANNUAL_FIRST_MONTH_BONUS_PERCENT, padrão
      // desligado). Só na ATIVAÇÃO da assinatura (`created`): renovação e cron mensal
      // não passam aqui. Entra na mesma transaction do pagamento, então o retry do
      // webhook (saleCode já gravado) nunca credita 2x.
      if (created) {
        const bonusCredits = computeAnnualFirstMonthBonusCredits(plan);
        if (bonusCredits > 0) {
          const bonusGranted = await this.grantAnnualFirstMonthBonus(tx, {
            userId,
            subscriptionId: subscription.id,
            paymentId: payment.id,
            credits: bonusCredits,
          });
          annualBonusCredits = bonusGranted ? bonusCredits : 0;
        }
      }

      if (created || (await this.renewalEarnsAffiliateCommission(tx, userId, referredByCode, now))) {
        // Plano novo do candy-vitrine com teto de comissão (pior caso da conta de prejuízo zero); null = sem teto.
        // Postback da entrada (inclusive a recompra a US$ 14,90 pendurada no PPSUB antigo, que reabre como renovação no
        // plano cheio): vale o teto MAIS restritivo entre a entrada e o plano efetivo.
        const capPercent =
          effectivePlan.id !== plan.id
            ? minAffiliateCap(affiliateMaxPercentForPlan(plan.slug), affiliateMaxPercentForPlan(effectivePlan.slug))
            : affiliateMaxPercentForPlan(plan.slug);
        await this.recordAffiliateEarning(tx, userId, payment, amountCents, referredByCode, capPercent);
      }
    });

    if (skipped) {
      this.logger.log(`${provider} sale ${saleCode} já processado — skip`);
      return { processed: false, reason: 'duplicate sale' };
    }

    this.logger.log(
      `${provider} subscription ${created ? 'ATIVADA' : 'RENOVADA'} — user ${userId}, plano ${effectivePlan.slug} (${grantedPlanCredits} créditos)`,
    );
    if (annualBonusCredits > 0) {
      this.logger.log(
        `${provider} bônus do anual (1º mês) concedido — user ${userId}, plano ${plan.slug}, +${annualBonusCredits} créditos`,
      );
    }

    if (created) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          name: true,
          phone: true,
          country: true,
          fbp: true,
          fbc: true,
          fbclid: true,
          createdAt: true,
          signupBrand: true,
        },
      });
      if (user?.email) {
        // candy-vitrine: plano novo (entrada, trimestral, 28 dias) leva a cobrança escrita no e-mail; o resto, igual.
        const billingNote = isCandyBillingPlan(plan)
          ? await this.candyBillingNote(plan, grantedPlanCredits, amountCents, currency)
          : null;
        await this.emailService.sendSubscriptionEmail(
          user.email,
          user.name,
          plan.name,
          grantedPlanCredits,
          resolveBrand(user.signupBrand),
          ...(billingNote ? [billingNote] : []),
        );
        // Purchase no Meta CAPI apenas na ATIVAÇÃO (primeira compra/troca de
        // plano). Renovações mensais não disparam — decisão de negócio: o pixel
        // otimiza para aquisição, não para receita recorrente.
        await this.metaConversionsService.trackPurchase({
          user: await this.withRecentMetaIds(user),
          eventId: saleCode,
          contentId: plan.slug,
          contentName: plan.name,
          valueCents: amountCents,
          currency,
          orderId: saleCode,
          provider,
          purchaseType: 'subscription',
        });
      }
    }

    return { processed: true };
  }

  /**
   * Concede o bônus de créditos do plano anual (1º mês) UMA vez por assinatura.
   * Roda dentro da transaction da ativação. Além de só ser chamado quando a
   * assinatura acabou de ser criada, confere o extrato: se já existe bônus gravado
   * para esta assinatura, não credita de novo. Retorna true quando creditou.
   */
  private async grantAnnualFirstMonthBonus(
    tx: Prisma.TransactionClient,
    params: { userId: string; subscriptionId: string; paymentId: string; credits: number },
  ): Promise<boolean> {
    const { userId, subscriptionId, paymentId, credits } = params;

    const alreadyGranted = await tx.creditTransaction.findFirst({
      where: {
        userId,
        type: 'ONBOARDING_BONUS',
        metadata: { path: ['subscriptionId'], equals: subscriptionId },
      },
      select: { id: true },
    });
    if (alreadyGranted) return false;

    // O upsert da ativação já rodou, então o saldo existe; o increment só soma o bônus.
    await tx.creditBalance.update({
      where: { userId },
      data: { bonusCreditsRemaining: { increment: credits } },
    });
    await tx.creditTransaction.create({
      data: {
        userId,
        type: 'ONBOARDING_BONUS',
        amount: credits,
        source: 'bonus',
        description: ANNUAL_FIRST_MONTH_BONUS_DESCRIPTION,
        paymentId,
        metadata: { kind: ANNUAL_FIRST_MONTH_BONUS_KIND, subscriptionId },
      },
    });
    return true;
  }

  /**
   * Revoga a assinatura Perfect Pay ativa do usuário.
   *  - immediate=false (cancelamento normal): mantém acesso até o fim do período pago
   *    (cancelAtPeriodEnd=true). Um cron expira ao fim do período.
   *  - immediate=true (reembolso/chargeback): cancela e zera os créditos do plano na hora.
   */
  async revokePerfectpaySubscription(
    userId: string,
    opts: {
      immediate: boolean;
      reason: string;
      subscriptionCode?: string;
      /** Gateway da assinatura a revogar. Default 'perfectpay'; Cakto passa 'cakto'. */
      provider?: string;
    },
  ): Promise<{ processed: boolean; reason?: string }> {
    const provider = opts.provider ?? 'perfectpay';
    const sub = await this.prisma.subscription.findFirst({
      where: {
        userId,
        paymentProvider: provider,
        status: { in: ['ACTIVE', 'PAST_DUE'] },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!sub) {
      return { processed: false, reason: `no active ${provider} subscription` };
    }

    // Só revoga se o cancelamento for da assinatura ATUAL. Se o postback é de uma
    // recorrência antiga já substituída (código PPSUB diferente do salvo), ignora —
    // senão o cancelamento automático da troca de plano cancelaria a assinatura nova.
    if (
      opts.subscriptionCode &&
      sub.externalSubscriptionId &&
      sub.externalSubscriptionId !== opts.subscriptionCode
    ) {
      this.logger.log(
        `Perfectpay: cancelamento (${opts.reason}) da assinatura ${opts.subscriptionCode} ` +
          `ignorado — a assinatura atual do user ${userId} é ${sub.externalSubscriptionId} (já substituída).`,
      );
      return {
        processed: false,
        reason: 'cancellation is for a superseded subscription — ignored',
      };
    }

    if (opts.immediate) {
      await this.prisma.$transaction(async (tx) => {
        await tx.subscription.update({
          where: { id: sub.id },
          data: { status: 'CANCELED', cancelAtPeriodEnd: false },
        });
        const balance = await tx.creditBalance.findUnique({ where: { userId } });
        await tx.creditBalance.updateMany({
          where: { userId },
          data: { planCreditsRemaining: 0, planCreditsUsed: 0 },
        });
        // Antes os créditos do plano sumiam sem transação: o extrato não fechava (TKT-110).
        if (balance && balance.planCreditsRemaining > 0) {
          await tx.creditTransaction.create({
            data: {
              userId,
              type: 'SUBSCRIPTION_RENEWAL',
              amount: -balance.planCreditsRemaining,
              source: 'plan',
              description: `Assinatura revogada (${opts.reason}): ${balance.planCreditsRemaining} créditos do plano retirados`,
            },
          });
        }
      });
      this.logger.log(
        `Perfectpay subscription ${sub.id} REVOGADA imediatamente (${opts.reason}) — user ${userId}`,
      );
    } else {
      await this.prisma.subscription.update({
        where: { id: sub.id },
        data: { cancelAtPeriodEnd: true },
      });
      this.logger.log(
        `Perfectpay subscription ${sub.id} marcada p/ cancelar no fim do período (${opts.reason}) — user ${userId}`,
      );
    }

    return { processed: true };
  }

  /**
   * Reembolso/chargeback de uma venda já registrada (TKT-099/110), idempotente
   * pelo status do Payment:
   *  - marca o Payment como REFUNDED (o /admin/stats para de contar a venda);
   *  - apaga a comissão de afiliado ainda PENDING (PAID fica e é avisada no log);
   *  - pacote de créditos: retira do bônus o que ainda sobra, até o valor do
   *    pacote, com transação negativa ligada ao pagamento.
   * Não toca em assinatura: quem chama decide se revoga.
   */
  async refundExternalPayment(
    externalPaymentId: string,
    reason: string,
  ): Promise<{
    found: boolean;
    type?: PaymentType;
    alreadyRefunded?: boolean;
    creditsRevoked?: number;
    creditsShortfall?: number;
    earningsCanceled?: number;
  }> {
    return this.prisma.$transaction(async (tx) => {
      await this.lockExternalPayment(tx, externalPaymentId);
      const payment = await tx.payment.findFirst({
        where: { externalPaymentId },
        include: { creditPackage: { select: { name: true, credits: true } } },
      });
      if (!payment) return { found: false };
      if (payment.status === PaymentStatus.REFUNDED) {
        return { found: true, type: payment.type, alreadyRefunded: true };
      }

      let creditsRevoked = 0;
      let creditsShortfall = 0;
      if (payment.type === PaymentType.CREDIT_PURCHASE) {
        const purchased =
          payment.creditPackage?.credits ??
          (
            await tx.creditTransaction.aggregate({
              where: { paymentId: payment.id, type: 'PURCHASE', amount: { gt: 0 } },
              _sum: { amount: true },
            })
          )._sum.amount ??
          0;
        for (let attempt = 0; attempt < 2 && purchased > 0; attempt += 1) {
          const balance = await tx.creditBalance.findUnique({
            where: { userId: payment.userId },
          });
          const take = Math.min(purchased, balance?.bonusCreditsRemaining ?? 0);
          if (take <= 0) break;
          // Decremento condicional: um débito de geração concorrente não deixa o saldo negativo.
          const updated = await tx.creditBalance.updateMany({
            where: { userId: payment.userId, bonusCreditsRemaining: { gte: take } },
            data: { bonusCreditsRemaining: { decrement: take } },
          });
          if (updated.count === 1) {
            creditsRevoked = take;
            break;
          }
        }
        creditsShortfall = Math.max(0, purchased - creditsRevoked);
        if (creditsRevoked > 0) {
          await tx.creditTransaction.create({
            data: {
              userId: payment.userId,
              type: 'PURCHASE',
              amount: -creditsRevoked,
              source: 'bonus',
              description: `Estorno da compra ${payment.creditPackage?.name ?? ''} (${reason}): ${creditsRevoked} de ${purchased} créditos retirados`.replace('  ', ' '),
              paymentId: payment.id,
              metadata: { reason, purchased, creditsRevoked, creditsShortfall },
            },
          });
        }
      }

      await tx.payment.update({
        where: { id: payment.id },
        data: { status: PaymentStatus.REFUNDED },
      });
      const canceled = await tx.affiliateEarning.deleteMany({
        where: { paymentId: payment.id, status: 'PENDING' },
      });
      const paid = await tx.affiliateEarning.count({
        where: { paymentId: payment.id, status: 'PAID' },
      });
      if (paid > 0) {
        this.logger.warn(
          `Venda ${externalPaymentId} reembolsada (${reason}) com comissão de afiliado já PAGA — cobrar de volta manualmente`,
        );
      }
      this.logger.warn(
        `Venda ${externalPaymentId} (${payment.type}) reembolsada (${reason}): créditos retirados ${creditsRevoked}, já consumidos ${creditsShortfall}, comissões canceladas ${canceled.count}`,
      );
      return {
        found: true,
        type: payment.type,
        creditsRevoked,
        creditsShortfall,
        earningsCanceled: canceled.count,
      };
    });
  }

  /**
   * Processa compra avulsa de créditos (checkout.session.completed).
   * Adiciona bonus credits e registra payment.
   */
  async processCreditPurchase(
    userId: string,
    packageId: string,
    amountCents: number,
    externalPaymentId: string,
    currency: string,
    referredByCode?: string,
    provider: 'stripe' | 'asaas' | 'perfectpay' | 'cakto' = 'stripe',
    /** R06: metadata do Payment novo (origem do webhook com PAYMENT_ORIGIN_CAPTURE=on). Ausente = sem metadata, como sempre. */
    metadata?: Prisma.InputJsonValue,
  ): Promise<void> {
    const creditPackage = await this.prisma.creditPackage.findUnique({
      where: { id: packageId },
    });

    if (!creditPackage) {
      throw new NotFoundException(`Pacote "${packageId}" não encontrado`);
    }

    const transactionResult = await this.prisma.$transaction(async (tx) => {
      // Idempotência: lock + check DENTRO da transaction para evitar race condition
      await this.lockExternalPayment(tx, externalPaymentId);
      const existingPayment = await tx.payment.findFirst({
        where: { externalPaymentId },
      });
      if (existingPayment) {
        this.logger.log(
          `Payment ${externalPaymentId} already exists, skipping credit purchase`,
        );
        return { processed: false };
      }

      // Adicionar créditos bônus
      await tx.creditBalance.upsert({
        where: { userId },
        create: {
          userId,
          planCreditsRemaining: 0,
          bonusCreditsRemaining: creditPackage.credits,
          planCreditsUsed: 0,
        },
        update: {
          bonusCreditsRemaining: {
            increment: creditPackage.credits,
          },
        },
      });

      const payment = await tx.payment.create({
        data: {
          userId,
          type: 'CREDIT_PURCHASE',
          amountCents,
          currency: currency.toUpperCase(),
          status: 'COMPLETED',
          provider,
          externalPaymentId,
          creditPackageId: packageId,
          ...(metadata !== undefined ? { metadata } : {}),
        },
      });

      await tx.creditTransaction.create({
        data: {
          userId,
          type: 'PURCHASE',
          amount: creditPackage.credits,
          source: 'bonus',
          description: `Compra avulsa — ${creditPackage.name} (${creditPackage.credits} créditos)`,
          paymentId: payment.id,
        },
      });

      // Registrar comissão do afiliado se o usuário foi indicado
      await this.recordAffiliateEarning(tx, userId, payment, amountCents, referredByCode);

      return { processed: true, paymentId: payment.id };
    });

    if (!transactionResult.processed) {
      return;
    }

    this.logger.log(
      `Processed credit purchase for user ${userId}, package ${creditPackage.name}`,
    );

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        phone: true,
        country: true,
        fbp: true,
        fbc: true,
        fbclid: true,
        createdAt: true,
        signupBrand: true,
      },
    });

    if (user?.email) {
      await this.emailService.sendCreditPurchaseEmail(
        user.email,
        user.name,
        creditPackage.credits,
        creditPackage.name,
        resolveBrand(user.signupBrand),
      );
    }

    if (user?.email) {
      await this.metaConversionsService.trackPurchase({
        user,
        eventId: externalPaymentId,
        contentId: creditPackage.id,
        contentName: creditPackage.name,
        valueCents: amountCents,
        currency,
        orderId: externalPaymentId,
        provider,
        purchaseType: 'credit_package',
      });
    }
  }

  /**
   * Ativa assinatura PIX Auto que estava em TRIALING (chamado por webhook
   * AUTHORIZATION_ACTIVATED + fallback do polling). Reseta créditos pro plano
   * vigente, define novo período mensal e cria ledger. Idempotente: se já
   * está ACTIVE, não faz nada.
   */
  async activatePixAutoSubscription(subscriptionId: string): Promise<void> {
    const subscription = await this.prisma.subscription.findUnique({
      where: { id: subscriptionId },
      include: { plan: true },
    });

    if (!subscription) {
      this.logger.warn(`activatePixAutoSubscription: ${subscriptionId} não encontrada`);
      return;
    }

    if (subscription.status === 'ACTIVE') {
      this.logger.log(
        `activatePixAutoSubscription: ${subscriptionId} já está ACTIVE — skip`,
      );
      return;
    }

    // Se já existe uma assinatura ACTIVE pro mesmo user com OUTRO id, significa
    // cenário de upgrade — essa antiga foi preservada pra não perder acesso caso
    // o user abandonasse o QR. Como autorizou a nova, agora cancelamos a antiga.
    // Pode ser PIX Auto (cancelamos via ASAAS) ou Stripe (cancelamos via Stripe).
    const oldActiveSub = await this.prisma.subscription.findFirst({
      where: {
        userId: subscription.userId,
        status: 'ACTIVE',
        id: { not: subscriptionId },
      },
    });

    if (oldActiveSub) {
      if (oldActiveSub.paymentMethod === 'pix_auto_asaas' && oldActiveSub.asaasAuthorizationId) {
        await this.asaasSubscriptionsService
          .cancelAuthorization(oldActiveSub.asaasAuthorizationId)
          .catch((err) => {
            this.logger.warn(
              `Falha ao cancelar autorização PIX antiga ${oldActiveSub.asaasAuthorizationId} em upgrade: ${err instanceof Error ? err.message : err}`,
            );
          });
      } else if (oldActiveSub.externalSubscriptionId) {
        // Stripe — cancela imediatamente pra acabar com a cobrança no cartão.
        await this.stripeService
          .cancelSubscriptionImmediately(oldActiveSub.externalSubscriptionId)
          .catch((err) => {
            this.logger.warn(
              `Falha ao cancelar Stripe sub ${oldActiveSub.externalSubscriptionId} em migração card→PIX: ${err instanceof Error ? err.message : err}`,
            );
          });
      }
    }

    const now = new Date();
    const periodEnd = new Date(now);
    periodEnd.setMonth(periodEnd.getMonth() + 1);

    await this.prisma.$transaction(async (tx) => {
      // Cancela a antiga (se for upgrade)
      if (oldActiveSub) {
        await tx.subscription.update({
          where: { id: oldActiveSub.id },
          data: {
            status: 'CANCELED',
            asaasAuthorizationStatus: 'CANCELED',
          },
        });
      }

      // Ativa a nova
      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          status: 'ACTIVE',
          asaasAuthorizationStatus: 'ACTIVE',
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          paymentRetryCount: 0,
        },
      });

      await tx.creditBalance.upsert({
        where: { userId: subscription.userId },
        create: {
          userId: subscription.userId,
          planCreditsRemaining: subscription.plan.creditsPerMonth,
          bonusCreditsRemaining: 0,
          planCreditsUsed: 0,
          periodStart: now,
          periodEnd,
        },
        update: {
          planCreditsRemaining: subscription.plan.creditsPerMonth,
          planCreditsUsed: 0,
          periodStart: now,
          periodEnd,
        },
      });

      await tx.creditTransaction.create({
        data: {
          userId: subscription.userId,
          type: 'SUBSCRIPTION_RENEWAL',
          amount: subscription.plan.creditsPerMonth,
          source: 'plan',
          description: oldActiveSub
            ? `Upgrade para ${subscription.plan.name} (PIX Automático)`
            : `Ativação ${subscription.plan.name} (PIX Automático)`,
        },
      });
    });

    this.logger.log(
      oldActiveSub
        ? `Subscription ${subscription.id} ATIVADA (upgrade) — antiga ${oldActiveSub.id} cancelada. Plano ${subscription.plan.slug}, ${subscription.plan.creditsPerMonth} créditos.`
        : `Subscription ${subscription.id} ATIVADA — plano ${subscription.plan.slug}, ${subscription.plan.creditsPerMonth} créditos.`,
    );
  }

  /**
   * Processa renovação de assinatura (invoice.payment_succeeded).
   * Renova período e reseta créditos.
   */
  async handleSubscriptionRenewal(
    stripeSubscriptionId: string,
    periodStart: Date,
    periodEnd: Date,
    amountCents: number,
    externalPaymentId: string,
    currency: string,
  ): Promise<void> {
    const subscription = await this.prisma.subscription.findFirst({
      where: { externalSubscriptionId: stripeSubscriptionId },
      include: { plan: true },
    });

    if (!subscription) {
      this.logger.warn(
        `Subscription not found for Stripe ID ${stripeSubscriptionId}`,
      );
      return;
    }

    // Idempotência: verificar se este pagamento já foi processado
    const existingPayment = await this.prisma.payment.findFirst({
      where: { externalPaymentId },
    });
    if (existingPayment) {
      this.logger.log(
        `Renewal payment ${externalPaymentId} already exists, skipping`,
      );
      return;
    }

    // Se tem downgrade agendado, aplicar o novo plano
    const hasScheduledPlan = !!subscription.scheduledPlanId;
    let activePlan = subscription.plan;

    if (hasScheduledPlan) {
      const scheduled = await this.prisma.plan.findUnique({
        where: { id: subscription.scheduledPlanId! },
      });
      if (scheduled) {
        activePlan = scheduled;
      } else {
        this.logger.error(
          `Scheduled plan ${subscription.scheduledPlanId} not found for subscription ${subscription.id}. ` +
          `Keeping current plan ${subscription.plan.slug} to avoid charging wrong tier.`,
        );
        // Limpar o scheduledPlanId inválido para não repetir o erro
        await this.prisma.subscription.update({
          where: { id: subscription.id },
          data: { scheduledPlanId: null },
        });
      }
    }

    await this.prisma.$transaction(async (tx) => {
      // Atualizar período da subscription (e aplicar plano agendado se houver)
      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          status: 'ACTIVE',
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          paymentRetryCount: 0,
          ...(hasScheduledPlan && {
            planId: activePlan.id,
            scheduledPlanId: null,
          }),
        },
      });

      // Resetar créditos do plano (usa o plano ativo, que pode ser o novo após downgrade)
      await tx.creditBalance.upsert({
        where: { userId: subscription.userId },
        create: {
          userId: subscription.userId,
          planCreditsRemaining: activePlan.creditsPerMonth,
          bonusCreditsRemaining: 0,
          planCreditsUsed: 0,
          periodStart,
          periodEnd,
        },
        update: {
          planCreditsRemaining: activePlan.creditsPerMonth,
          planCreditsUsed: 0,
          periodStart,
          periodEnd,
        },
      });

      const payment = await tx.payment.create({
        data: {
          userId: subscription.userId,
          type: 'SUBSCRIPTION',
          amountCents,
          currency: currency.toUpperCase(),
          status: 'COMPLETED',
          provider: 'stripe',
          externalPaymentId,
          subscriptionId: subscription.id,
        },
      });

      await tx.creditTransaction.create({
        data: {
          userId: subscription.userId,
          type: 'SUBSCRIPTION_RENEWAL',
          amount: activePlan.creditsPerMonth,
          source: 'plan',
          description: hasScheduledPlan
            ? `Downgrade aplicado — plano ${activePlan.name}`
            : `Renovação mensal — plano ${activePlan.name}`,
          paymentId: payment.id,
        },
      });

      // Registrar comissão do afiliado nas renovações
      const user = await tx.user.findUnique({
        where: { id: subscription.userId },
        select: { referredByCode: true },
      });
      if (user?.referredByCode) {
        await this.recordAffiliateEarning(tx, subscription.userId, payment, amountCents, user.referredByCode);
      }
    });

    this.logger.log(
      `Processed subscription renewal for user ${subscription.userId}${hasScheduledPlan ? ` (downgrade to ${activePlan.slug})` : ''}`,
    );

    // Se essa renovação fechou uma campanha de recuperação de churn,
    // conceder bônus de retorno (se ainda dentro da janela de elegibilidade).
    await this.closeRecoveryCampaignIfAny(subscription.id, subscription.userId);
  }

  /**
   * Fecha uma campanha de recuperação aberta após pagamento bem-sucedido.
   * Se a campanha está dentro da janela do bônus (configurável via env,
   * default 7 dias após o Email 1), credita N créditos bonus (default 2.000)
   * e marca bonusGrantedAt. Idempotente — não credita 2x.
   */
  private async closeRecoveryCampaignIfAny(
    subscriptionId: string,
    userId: string,
  ): Promise<void> {
    const campaign = await this.prisma.paymentRecoveryCampaign.findUnique({
      where: { subscriptionId },
    });

    if (!campaign || campaign.recoveredAt || campaign.abandonedAt) {
      return; // sem campanha aberta, nada a fazer
    }

    const bonusCredits = parseInt(process.env.RECOVERY_BONUS_CREDITS ?? '2000', 10);
    const bonusWindowDays = parseInt(process.env.RECOVERY_BONUS_WINDOW_DAYS ?? '7', 10);
    const windowMs = bonusWindowDays * 24 * 60 * 60 * 1000;

    const isWithinBonusWindow =
      campaign.email1SentAt &&
      Date.now() - campaign.email1SentAt.getTime() <= windowMs &&
      !campaign.bonusGrantedAt;

    if (isWithinBonusWindow && bonusCredits > 0) {
      try {
        await this.prisma.$transaction(async (tx) => {
          // Idempotência: claim atomico antes de creditar
          const claimed = await tx.paymentRecoveryCampaign.updateMany({
            where: { id: campaign.id, bonusGrantedAt: null },
            data: {
              bonusGrantedAt: new Date(),
              bonusCredits,
              recoveredAt: new Date(),
            },
          });

          if (claimed.count === 0) {
            return; // outro processo já creditou
          }

          await tx.creditBalance.upsert({
            where: { userId },
            create: {
              userId,
              bonusCreditsRemaining: bonusCredits,
              planCreditsRemaining: 0,
              planCreditsUsed: 0,
            },
            update: {
              bonusCreditsRemaining: { increment: bonusCredits },
            },
          });

          await tx.creditTransaction.create({
            data: {
              userId,
              type: 'REFERRAL_BONUS',
              amount: bonusCredits,
              source: 'bonus',
              description: `Bônus de retorno: +${bonusCredits} créditos (campanha de recuperação)`,
            },
          });
        });

        this.logger.log(
          `Granted +${bonusCredits} recovery bonus credits to user ${userId} (campaign ${campaign.id})`,
        );
      } catch (err: any) {
        this.logger.error(
          `Failed to grant recovery bonus for campaign ${campaign.id}: ${err.message}`,
        );
        // Não relança — pagamento já foi processado; bonus pode ser concedido manualmente
      }
    } else {
      // Recuperou mas fora da janela do bônus — só marca como recovered
      await this.prisma.paymentRecoveryCampaign.update({
        where: { id: campaign.id },
        data: { recoveredAt: new Date() },
      });
      this.logger.log(
        `Recovery campaign ${campaign.id} closed (recovered, but outside bonus window)`,
      );
    }
  }

  /**
   * Processa falha de pagamento (invoice.payment_failed).
   * Marca subscription como PAST_DUE.
   */
  async handlePaymentFailed(
    stripeSubscriptionId: string,
    amountCents: number,
    externalPaymentId: string,
    currency: string,
  ): Promise<void> {
    const subscription = await this.prisma.subscription.findFirst({
      where: { externalSubscriptionId: stripeSubscriptionId },
      include: { plan: true, user: true },
    });

    if (!subscription) {
      this.logger.warn(
        `Subscription not found for Stripe ID ${stripeSubscriptionId}`,
      );
      return;
    }

    const newRetryCount = subscription.paymentRetryCount + 1;
    const maxRetries = 3;
    const isCanceled = newRetryCount >= maxRetries;

    await this.prisma.$transaction(async (tx) => {
      if (isCanceled) {
        // Downgrade automatico apos 3 falhas: cancelar subscription
        await tx.subscription.update({
          where: { id: subscription.id },
          data: {
            status: 'CANCELED',
            paymentRetryCount: newRetryCount,
            cancelAtPeriodEnd: false,
          },
        });

        // Zerar creditos do plano
        await tx.creditBalance.updateMany({
          where: { userId: subscription.userId },
          data: { planCreditsRemaining: 0, planCreditsUsed: 0 },
        });
      } else {
        await tx.subscription.update({
          where: { id: subscription.id },
          data: {
            status: 'PAST_DUE',
            paymentRetryCount: newRetryCount,
          },
        });
      }

      await tx.payment.create({
        data: {
          userId: subscription.userId,
          type: 'SUBSCRIPTION',
          amountCents,
          currency: currency.toUpperCase(),
          status: 'FAILED',
          provider: 'stripe',
          externalPaymentId,
          subscriptionId: subscription.id,
        },
      });
    });

    if (isCanceled) {
      this.logger.warn(
        `Subscription ${subscription.id} canceled after ${maxRetries} failed payment attempts`,
      );
    } else {
      this.logger.warn(
        `Payment failed for subscription ${subscription.id}, retry count: ${newRetryCount}`,
      );
    }

    if (subscription.user?.email) {
      await this.emailService.sendPaymentFailedEmail(
        subscription.user.email,
        subscription.user.name,
        subscription.plan.name,
        newRetryCount,
        maxRetries,
        isCanceled,
        resolveBrand(subscription.user.signupBrand),
      );
    }
  }

  /**
   * Processa reembolso de pagamento (charge.refunded).
   * - Subscription: cancela e zera créditos do plano.
   * - Credit purchase: remove os créditos bônus que foram adicionados.
   */
  async handleRefund(paymentIntentId: string | null, invoiceId: string | null, amountRefundedCents: number): Promise<void> {
    const lookup = [paymentIntentId, invoiceId].filter(Boolean) as string[];

    const payment = await this.prisma.payment.findFirst({
      where: { externalPaymentId: { in: lookup } },
      include: { creditPackage: true, subscription: { include: { plan: true } } },
    });

    if (!payment) {
      this.logger.warn(`Payment not found for refund: paymentIntentId=${paymentIntentId}, invoiceId=${invoiceId}`);
      return;
    }

    if (payment.status === 'REFUNDED') {
      this.logger.log(`Payment ${payment.id} already refunded, skipping`);
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: 'REFUNDED' },
      });

      if (payment.type === 'SUBSCRIPTION' && payment.subscriptionId) {
        const freePlan = await tx.plan.findUnique({ where: { slug: 'free' } });

        await tx.subscription.update({
          where: { id: payment.subscriptionId },
          data: {
            status: 'CANCELED',
            cancelAtPeriodEnd: false,
            ...(freePlan && { planId: freePlan.id }),
          },
        });

        await tx.creditBalance.updateMany({
          where: { userId: payment.userId },
          data: { planCreditsRemaining: 0, planCreditsUsed: 0 },
        });

        await tx.creditTransaction.create({
          data: {
            userId: payment.userId,
            type: 'ADMIN_ADJUSTMENT',
            amount: -(payment.subscription?.plan?.creditsPerMonth ?? 0),
            source: 'plan',
            description: `Reembolso de assinatura — R$ ${(amountRefundedCents / 100).toFixed(2)}`,
            paymentId: payment.id,
          },
        });
      } else if (payment.type === 'CREDIT_PURCHASE' && payment.creditPackage) {
        const creditsToRemove = payment.creditPackage.credits;

        const balance = await tx.creditBalance.findUnique({ where: { userId: payment.userId } });
        const safeDeduction = Math.min(creditsToRemove, balance?.bonusCreditsRemaining ?? 0);

        await tx.creditBalance.updateMany({
          where: { userId: payment.userId },
          data: { bonusCreditsRemaining: { decrement: safeDeduction } },
        });

        await tx.creditTransaction.create({
          data: {
            userId: payment.userId,
            type: 'ADMIN_ADJUSTMENT',
            amount: -safeDeduction,
            source: 'bonus',
            description: `Reembolso de créditos — ${creditsToRemove} créditos — R$ ${(amountRefundedCents / 100).toFixed(2)}`,
            paymentId: payment.id,
          },
        });
      }

      // Cancelar comissão do afiliado vinculada a esse pagamento
      await tx.affiliateEarning.deleteMany({
        where: { paymentId: payment.id, status: 'PENDING' },
      });
    });

    this.logger.log(`Refund processed for payment ${payment.id}, user ${payment.userId}`);
  }

  /**
   * Sincroniza estado da subscription com o Stripe (customer.subscription.updated).
   * Cobre cancelamentos e reativações feitos pelo Customer Portal.
   */
  async handleSubscriptionUpdated(
    stripeSubscriptionId: string,
    cancelAtPeriodEnd: boolean,
    stripeStatus: string,
  ): Promise<void> {
    const subscription = await this.prisma.subscription.findFirst({
      where: { externalSubscriptionId: stripeSubscriptionId },
    });

    if (!subscription) {
      this.logger.warn(
        `Subscription not found for Stripe ID ${stripeSubscriptionId} (updated event)`,
      );
      return;
    }

    // Mapear status do Stripe para o status local (enum do Prisma)
    const statusMap: Record<string, 'ACTIVE' | 'PAST_DUE' | 'CANCELED' | 'TRIALING'> = {
      active: 'ACTIVE',
      past_due: 'PAST_DUE',
      canceled: 'CANCELED',
      trialing: 'TRIALING',
    };
    const localStatus = statusMap[stripeStatus] ?? undefined;

    await this.prisma.subscription.update({
      where: { id: subscription.id },
      data: {
        cancelAtPeriodEnd,
        ...(localStatus ? { status: localStatus } : {}),
      },
    });

    this.logger.log(
      `Synced subscription ${subscription.id}: cancelAtPeriodEnd=${cancelAtPeriodEnd}, status=${stripeStatus}`,
    );
  }

  /**
   * Processa cancelamento definitivo de subscription (customer.subscription.deleted).
   * Marca como CANCELED e zera créditos do plano.
   */
  async handleSubscriptionDeleted(
    stripeSubscriptionId: string,
  ): Promise<void> {
    const subscription = await this.prisma.subscription.findFirst({
      where: { externalSubscriptionId: stripeSubscriptionId },
    });

    if (!subscription) {
      this.logger.warn(
        `Subscription not found for Stripe ID ${stripeSubscriptionId}`,
      );
      return;
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.subscription.update({
        where: { id: subscription.id },
        data: {
          status: 'CANCELED',
          cancelAtPeriodEnd: false,
        },
      });

      // Só zerar créditos se NÃO existir outra subscription ativa mais recente
      // (evita zerar créditos do Pro quando a sub antiga do Starter expira)
      const newerActiveSub = await tx.subscription.findFirst({
        where: {
          userId: subscription.userId,
          status: { in: ['ACTIVE', 'TRIALING'] },
          id: { not: subscription.id },
        },
      });

      if (!newerActiveSub) {
        const balance = await tx.creditBalance.findUnique({
          where: { userId: subscription.userId },
        });

        if (balance) {
          await tx.creditBalance.update({
            where: { userId: subscription.userId },
            data: {
              planCreditsRemaining: 0,
              planCreditsUsed: 0,
            },
          });
        }
      }
    });

    this.logger.log(
      `Subscription ${subscription.id} deleted for user ${subscription.userId}`,
    );
  }

  /**
   * Renovação de assinatura (Perfect Pay/Cakto) paga comissão ao afiliado?
   * Desligado por padrão; a janela vem de AFFILIATE_RECURRING_MONTHS e conta do
   * primeiro pagamento concluído do cliente (a comissão some no reembolso; o pagamento
   * seguinte não pode reabrir a janela).
   */
  private async renewalEarnsAffiliateCommission(
    tx: Prisma.TransactionClient,
    userId: string,
    referredByCode: string | undefined,
    now: Date,
  ): Promise<boolean> {
    if (!referredByCode) return false;

    const window = resolveAffiliateRecurringWindow(process.env.AFFILIATE_RECURRING_MONTHS);
    if (window.mode === 'first-only') return false;
    if (window.mode === 'lifetime') return true;

    const firstCompletedPayment = await tx.payment.findFirst({
      where: { userId, status: 'COMPLETED' },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    });
    return renewalEarnsCommission(window, firstCompletedPayment?.createdAt ?? null, now);
  }

  /**
   * candy-vitrine: linha de cobrança do e-mail de boas-vindas. No 1º mês de entrada busca o preço do mensal
   * irmão (basePlanSlug) na moeda da venda para escrever a renovação cheia; falha de leitura = texto sem o preço.
   */
  private async candyBillingNote(
    plan: { slug: string; billingInterval: string; creditsPerMonth: number; basePlanSlug?: string | null },
    grantedPlanCredits: number,
    amountCents: number,
    currency: string,
  ): Promise<string | null> {
    let renewalPriceCents: number | null = null;
    if (isFirstMonthOfferSlug(plan.slug) && plan.basePlanSlug) {
      try {
        const renewal = await this.prisma.planPrice.findFirst({
          where: { currency: currency.toUpperCase(), isActive: true, plan: { slug: plan.basePlanSlug } },
          select: { priceCents: true },
        });
        renewalPriceCents = renewal?.priceCents ?? null;
      } catch (error) {
        this.logger.warn(`candy-vitrine: preço da renovação de ${plan.slug} não lido (${(error as Error).message})`);
      }
    }
    return subscriptionBillingNote(plan, { firstMonthCredits: grantedPlanCredits, amountCents, currency, renewalPriceCents });
  }

  /**
   * Registra comissão do afiliado para um pagamento.
   * Busca o afiliado pelo código, calcula a comissão e cria o registro.
   * A base é o valor líquido da venda: taxa do gateway vinda de AFFILIATE_GATEWAY_FEE_PERCENT
   * ou, para gateway que a env não cita, a fórmula de sempre (Stripe). Ver affiliate-net.ts.
   */
  private async recordAffiliateEarning(
    tx: Parameters<Parameters<typeof this.prisma.$transaction>[0]>[0],
    userId: string,
    payment: { id: string; type?: string | null; provider?: string | null; currency?: string | null },
    amountCents: number,
    referredByCode?: string,
    /** Teto da % do afiliado (candy-vitrine); ausente/null = a % cadastrada no afiliado. */
    maxCommissionPercent?: number | null,
  ): Promise<void> {
    if (!referredByCode || amountCents <= 0) return;

    const affiliate = await tx.affiliate.findUnique({
      where: { code: referredByCode },
      select: { id: true, userId: true, isActive: true, commissionPercent: true, parentAffiliateId: true, createdAt: true },
    });

    if (!affiliate?.isActive) return;
    // Autoindicação: quem paga com o próprio código não recebe comissão da própria compra.
    if (affiliate.userId && affiliate.userId === userId) return;

    const provider = payment.provider?.trim().toLowerCase() || null;
    const currency = payment.currency?.trim().toUpperCase() || null;
    warnDiscardedAffiliateGatewayFees(process.env.AFFILIATE_GATEWAY_FEE_PERCENT, (message) =>
      this.logger.warn(message),
    );
    const { netCents: gatewayNetCents, feeCents, rule } = computeAffiliateNetCents(
      amountCents,
      provider,
      process.env.AFFILIATE_GATEWAY_FEE_PERCENT,
    );
    // Com AFFILIATE_PAYOUT_CAPS=on, grava o que o fechamento vai pagar (teto e base da casa); ver affiliate-payout-policy.ts.
    const payoutRule = affiliatePayoutCapsEnabled() ? affiliatePayoutRule(payment.type, amountCents, currency) : null;
    const netAmountCents = payoutRule ? Math.min(gatewayNetCents, payoutRule.baseCents) : gatewayNetCents;

    // Comissão por produto (AFFILIATE_PERCENT_BY_PLAN, L05 candy 24/11): vazia = o percentual do afiliado, como sempre
    // (nem consulta o pagamento). Com a env, o produto citado usa o da lista, limitado ao teto de prejuízo zero.
    const percentTable = parseAffiliatePercentByPlan(process.env.AFFILIATE_PERCENT_BY_PLAN);
    let commissionPercent = affiliate.commissionPercent;
    if (percentTable.size > 0) {
      const sold = await tx.payment.findUnique({
        where: { id: payment.id },
        select: {
          type: true,
          creditPackage: { select: { credits: true } },
          creditTransactions: { where: { amount: { gt: 0 } }, select: { amount: true } },
          subscription: { select: { plan: { select: { slug: true, basePlanSlug: true, billingInterval: true } } } },
        },
      });
      const soldPlan = sold?.subscription?.plan;
      // 2º nível pago por cima da direta: o teto do produto vale para a soma das duas
      const secondLevelPercent = affiliate.parentAffiliateId
        ? resolveSecondLevelPercent(process.env.AFFILIATE_SECOND_LEVEL_PERCENT)
        : 0;
      // Teto do pack venda a venda: 40% só fecha no pack de 2.000 créditos; os pacotes grandes têm menos margem
      let packCapPercent: number | null = null;
      if (sold?.type === 'CREDIT_PURCHASE') {
        const grantedCredits = (sold.creditTransactions ?? []).reduce((sum, row) => sum + row.amount, 0);
        const credits = Math.max(grantedCredits, sold.creditPackage?.credits ?? 0);
        const fxUsdBrl = currency === 'BRL' ? await this.readFxUsdBrl(tx) : null;
        packCapPercent =
          credits > 0
            ? packZeroLossCapPercent({ amountCents, netCents: netAmountCents, credits, currency, fxUsdBrl })
            : null;
      }
      commissionPercent = resolveEffectiveAffiliatePercent(affiliate.commissionPercent, percentTable, {
        paymentType: sold?.type ?? null,
        planSlug: soldPlan?.slug ?? null,
        basePlanSlug: soldPlan?.basePlanSlug ?? null,
        billingInterval: soldPlan?.billingInterval ?? null,
        packCapPercent,
        secondLevelPercent,
      }).percent;
    }

    // C25 (29/11): afiliado criado a partir de AFFILIATE_CAP_NEW_SINCE tem teto que já desconta os brindes da indicada
    // (presente 400 + semanal do mês + boas-vindas = US$ 1,73). Quem já era afiliado antes da data não muda.
    const newAffiliateSince = parseAffiliateCapNewSince(process.env.AFFILIATE_CAP_NEW_SINCE);
    if (commissionPercent > 0 && isNewAffiliateForCap(affiliate.createdAt, newAffiliateSince)) {
      const soldForCap = await tx.payment.findUnique({
        where: { id: payment.id },
        select: {
          type: true,
          subscription: {
            select: { plan: { select: { slug: true, basePlanSlug: true, billingInterval: true, creditsPerMonth: true } } },
          },
        },
      });
      const capPlan = soldForCap?.subscription?.plan;
      const capKey =
        soldForCap?.type === 'SUBSCRIPTION' && capPlan
          ? affiliateProductKey({
              paymentType: 'SUBSCRIPTION',
              planSlug: capPlan.slug,
              basePlanSlug: capPlan.basePlanSlug,
              billingInterval: capPlan.billingInterval,
            })
          : null;
      const fxForCap = capKey && currency === 'BRL' ? await this.readFxUsdBrl(tx) : null;
      const newCap = capPlan
        ? newAffiliatePlanCapPercent(capKey, {
            amountCents,
            netCents: netAmountCents,
            planCredits: capPlan.creditsPerMonth,
            currency,
            fxUsdBrl: fxForCap,
          })
        : null;
      if (newCap !== null) {
        const level2ForCap = affiliate.parentAffiliateId
          ? resolveSecondLevelPercent(process.env.AFFILIATE_SECOND_LEVEL_PERCENT)
          : 0;
        commissionPercent = Math.min(commissionPercent, directCapWithSecondLevel(newCap, level2ForCap));
      }
    }

    // candy-vitrine: teto de prejuízo zero do plano novo (CANDY_AFFILIATE_MAX_PCT) vale por cima da tabela por produto
    if (maxCommissionPercent != null) commissionPercent = Math.min(commissionPercent, maxCommissionPercent);

    const uncappedCommissionCents = Math.round((netAmountCents * commissionPercent) / 100);
    if (uncappedCommissionCents <= 0) return;

    // Produto com teto 0 (Advanced, anual...) fica gravado com comissão 0: o cliente continua contando no painel e
    // o presente de quem entrou pelo link, que sai da 1ª comissão, continua valendo.
    if (payoutRule) commissionPercent = Math.min(commissionPercent, payoutRule.capPercent);
    const commissionCents = Math.round((netAmountCents * commissionPercent) / 100);

    const directEarning = await tx.affiliateEarning.create({
      data: {
        affiliateId: affiliate.id,
        paymentId: payment.id,
        userId,
        amountCents: netAmountCents,
        commissionCents,
        currency,
        provider,
        status: 'PENDING',
        level: AFFILIATE_EARNING_LEVEL_DIRECT,
      },
    });

    this.logger.log(
      `Affiliate earning recorded: ${commissionCents} centavos${currency ? ` ${currency}` : ''} for affiliate ${affiliate.id} (${commissionPercent}% of net ${netAmountCents}, original ${amountCents}, ${rule === 'gateway-percent' ? `${provider} fee` : 'stripe fee'} ${feeCents})`,
    );

    await this.recordSecondLevelEarning(tx, {
      buyerUserId: userId,
      paymentId: payment.id,
      parentAffiliateId: affiliate.parentAffiliateId,
      directEarningId: directEarning?.id ?? null,
      directCommissionCents: commissionCents,
      netAmountCents,
      currency,
      provider,
    });
  }

  /** Câmbio USD→BRL de app_settings.fx_usd_brl (o mesmo do admin); ausente/inválido → 5,40. */
  private async readFxUsdBrl(tx: Prisma.TransactionClient): Promise<number> {
    const row = await tx.appSetting.findUnique({ where: { key: 'fx_usd_brl' }, select: { value: true } });
    const fx = row ? Number.parseFloat(row.value.replace(',', '.')) : Number.NaN;
    return Number.isFinite(fx) && fx > 0 ? fx : DEFAULT_FX_USD_BRL;
  }

  /**
   * Segundo nível: o afiliado que trouxe o afiliado desta venda recebe uma fatia da
   * comissão direta, paga pela casa. Só um nível acima; desligado sem a env
   * AFFILIATE_SECOND_LEVEL_PERCENT. Ver affiliate-second-level.ts.
   */
  private async recordSecondLevelEarning(
    tx: Parameters<Parameters<typeof this.prisma.$transaction>[0]>[0],
    input: {
      buyerUserId: string;
      paymentId: string;
      parentAffiliateId: string | null;
      directEarningId: string | null;
      directCommissionCents: number;
      netAmountCents: number;
      currency: string | null;
      provider: string | null;
    },
  ): Promise<void> {
    const percent = resolveSecondLevelPercent(process.env.AFFILIATE_SECOND_LEVEL_PERCENT);
    if (percent <= 0 || !input.parentAffiliateId) return;

    const parent = await tx.affiliate.findUnique({
      where: { id: input.parentAffiliateId },
      select: { id: true, userId: true, isActive: true },
    });
    if (!parent?.isActive) return;
    // O pai que é o próprio comprador não ganha pela própria compra.
    if (parent.userId && parent.userId === input.buyerUserId) return;

    const secondLevelCents = computeSecondLevelCommissionCents(input.directCommissionCents, percent);
    if (secondLevelCents <= 0) return;

    await tx.affiliateEarning.create({
      data: {
        affiliateId: parent.id,
        paymentId: input.paymentId,
        userId: input.buyerUserId,
        amountCents: input.netAmountCents,
        commissionCents: secondLevelCents,
        currency: input.currency,
        provider: input.provider,
        status: 'PENDING',
        level: AFFILIATE_EARNING_LEVEL_PARENT,
        sourceEarningId: input.directEarningId,
      },
    });

    this.logger.log(
      `Affiliate second-level earning recorded: ${secondLevelCents} centavos${input.currency ? ` ${input.currency}` : ''} for parent affiliate ${parent.id} (${percent}% of direct commission ${input.directCommissionCents})`,
    );
  }
}
