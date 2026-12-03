import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'node:crypto';
import { EmailService } from '../email/email.service';
import { WebhookLogsService } from '../webhook-logs/webhook-logs.service';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { CheckoutCodesService, SalePackage } from '../checkout-codes/checkout-codes.service';
import {
  PendingGrantsService,
  perfectpayCourseBundle,
  ppProductGetsBundle,
} from './pending-grants.service';
import {
  BuyerLocale,
  DEFAULT_PERFECTPAY_PRODUCT_LOCALES,
  parseProductLocales,
  resolvePerfectpayBuyerLocale,
} from './buyer-locale';
import { NoAccountPurchasesService } from './no-account-purchases.service';
import { DeclineFallbackService } from './decline-fallback.service';
import { bumpPackageNameForCodes, candyPlanSlugForCodes, PLAN_BUMP_SALE_SUFFIX } from '../plans/candy-vitrine';
import { MiaChatterService } from '../mia-chatter/mia-chatter.service';
import { RenewalDeclineRecoveryService } from './renewal-decline-recovery.service';
import { paymentMetadataWithOrigin } from '../common/utils/gateway-origin';
import type { Prisma } from '@prisma/client';

/** De onde veio a venda: webhook ao vivo (com log) ou reprocesso de venda guardada sem conta (B-01). */
interface SaleContext {
  webhookLogId: string | null;
  replay: boolean;
}

/**
 * Webhook do Perfect Pay (https://www.perfectpay.com.br).
 *
 * Dois fluxos, separados pelo `product.code`:
 *  1. Pacote de crédito: o produto é único; cada pacote é um "plano" cujo código
 *     aparece no link de checkout. Se o plan.code casar com um credit_packages
 *     (perfectpay_plan_code), credita o pacote na conta do email comprador via
 *     PaymentsService.processCreditPurchase (saldo bônus). Exige conta.
 *  2. Curso (demais produtos): mesmo modelo de Hotmart/Hubla/Greenn — libera o
 *     bundle de gerações grátis (PERFECTPAY_COURSE_BUNDLE) por email, consumido no
 *     signup quando o usuário se cadastra com esse email.
 *
 * Payload típico (v2.1):
 *
 *   {
 *     token: '<PERFECTPAY_WEBHOOK_TOKEN>',
 *     code: 'PPCPMTB123ABC',
 *     sale_amount: 99.90,
 *     currency_enum: 1,
 *     sale_status_enum: 2,           // 1=pending, 2=approved, 4=completed, 6=refunded ...
 *     sale_status_detail: 'approved',
 *     customer: {
 *       email: 'buyer@x.com',
 *       full_name: 'Buyer Name',
 *       identification_number: '...'
 *     },
 *     product: { code: 'PROD123', name: '...' }
 *   }
 *
 * Status aceitos (libera o bundle):
 *   - 2 (approved)
 *   - 4 (completed)
 *
 * Autenticação: comparação timing-safe entre `payload.token` (ou header
 * `x-perfectpay-token`) e os tokens aceitos — PERFECTPAY_WEBHOOK_TOKEN e
 * PERFECTPAY_WEBHOOK_EXTRA_TOKENS (contas de afiliados), ambos aceitando
 * lista separada por vírgula. Se nenhuma env estiver configurada, a checagem
 * é pulada (com warning), mantendo paridade com os outros providers desse módulo.
 */
@Injectable()
export class PerfectpayWebhookService {
  private readonly logger = new Logger(PerfectpayWebhookService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly pendingGrantsService: PendingGrantsService,
    private readonly webhookLogs: WebhookLogsService,
    private readonly emailService: EmailService,
    private readonly prisma: PrismaService,
    private readonly paymentsService: PaymentsService,
    private readonly checkoutCodes: CheckoutCodesService,
    @Optional() private readonly noAccountPurchases?: NoAccountPurchasesService,
    @Optional() private readonly declineFallback?: DeclineFallbackService,
    @Optional() private readonly miaChatter?: MiaChatterService,
    @Optional() private readonly renewalRecovery?: RenewalDeclineRecoveryService,
  ) {}

  async handle(
    payload: any,
    headers?: Record<string, string>,
    queryToken?: string,
  ): Promise<{ processed: boolean; reason?: string }> {
    try {
      this.verifyToken(payload, headers, queryToken);
    } catch (error) {
      await this.recordRejectedToken(payload, error);
      throw error;
    }

    const log = await this.webhookLogs.create(
      'perfectpay',
      this.extractEventType(payload) ?? 'unknown',
      this.extractEventId(payload),
      payload,
    );

    return this.process(payload, { webhookLogId: log?.id ?? null, replay: false });
  }

  /**
   * Reaplica uma venda aprovada que chegou antes da conta existir (B-01). O payload vem do nosso banco
   * (já passou pelo token quando chegou), então não confere token, não grava log novo nem manda e-mail de
   * "crie sua conta". A idempotência é a de sempre: código da venda = Payment.externalPaymentId.
   */
  async replayPaidSale(payload: any): Promise<{ processed: boolean; reason?: string }> {
    if (this.classifyEvent(payload) !== 'paid') {
      return { processed: false, reason: 'replay: not a paid event' };
    }
    return this.process(payload, { webhookLogId: null, replay: true });
  }

  private async process(
    payload: any,
    ctx: SaleContext,
  ): Promise<{ processed: boolean; reason?: string }> {
    const eventType = this.extractEventType(payload);
    const externalEventId = this.extractEventId(payload);
    const email = this.extractEmail(payload);

    const kind = this.classifyEvent(payload);

    // Mia Chatter US$ 39/mês (candy-chatter): só com MIA_CHATTER_ENABLED on e o código em MIA_CHATTER_PP_PLAN_CODES.
    // Fora disso devolve null e o webhook segue exatamente como antes.
    if (this.miaChatter) {
      const chatter = await this.miaChatter.applyPerfectpaySale({
        kind,
        email,
        planCandidates: this.extractPlanCandidates(payload),
        saleCode: this.extractSaleCode(payload),
      });
      if (chatter) {
        // assinatura paga sem conta com o e-mail: guarda como o fluxo padrão (B-01) para o cadastro/login reaplicar
        const saleCode = this.extractSaleCode(payload);
        if (chatter.noAccount && email && saleCode) {
          await this.keepForFutureAccount(payload, email, saleCode, 'Mia Chatter', ctx);
        }
        return { processed: chatter.processed, reason: chatter.reason };
      }
    }

    // Troca de plano (upgrade/downgrade): a PerfectPay cancela a assinatura ANTIGA
    // automaticamente. Não revoga nada aqui — a assinatura nova chega em outro
    // postback 'paid' e a substituição local é feita por lá.
    if (kind === 'superseded') {
      this.logger.log(
        `Perfectpay: assinatura antiga de ${email ?? 'n/a'} auto-cancelada por nova ` +
          `assinatura (troca de plano). Ignorado — a nova é ativada por outro postback.`,
      );
      return {
        processed: false,
        reason: 'old subscription auto-canceled due to plan change — ignored',
      };
    }

    // Reembolso/chargeback de pack ou da isca: resolve aqui e NÃO revoga a
    // assinatura do comprador (antes revogava, e o pack/bundle ficava — TKT-099).
    if (kind === 'refund' || kind === 'chargeback') {
      // Venda guardada sem conta (B-01) que voltou: o cadastro futuro não pode ativá-la.
      if (!ctx.replay && this.noAccountPurchases) {
        await this.noAccountPurchases.cancelBeforeAccount('perfectpay', this.extractSaleCode(payload), kind);
      }
      const handled = await this.handleNonSubscriptionRefund(payload, kind);
      if (handled) return handled;
    }

    // Cancelamento / reembolso / chargeback de assinatura recorrente.
    // refund/chargeback → revoga na hora; cancelamento normal → acesso até fim do período.
    if (kind === 'canceled' || kind === 'refund' || kind === 'chargeback') {
      if (!email) {
        return { processed: false, reason: `${kind} event sem email` };
      }
      const user = await this.prisma.user.findUnique({
        where: { email },
        select: { id: true },
      });
      if (!user) {
        return { processed: false, reason: `no account for email ${email}` };
      }
      const immediate = kind === 'refund' || kind === 'chargeback';
      // Passa o código da assinatura para só revogar se o cancelamento for da
      // assinatura ATUAL do usuário (e não de uma recorrência antiga já substituída).
      return this.paymentsService.revokePerfectpaySubscription(user.id, {
        immediate,
        reason: kind,
        subscriptionCode: this.extractSubscriptionCode(payload) ?? undefined,
      });
    }

    if (kind !== 'paid') {
      // 1ª compra de plano recusada no cartão: aviso no sino + folha no site com o avulso de 30 d do mesmo plano
      // (dono 23/11). O serviço nunca lança; a resposta à PP continua a mesma.
      if (kind === 'ignore' && !ctx.replay && this.declineFallback) {
        await this.declineFallback.notifyIfFirstPlanDecline(payload, email, this.extractPlanCandidates(payload));
      }
      // candy-retencao L04: renovação recusada de quem já pagou (régua D0/D3/D7). RECOVERY_PP_ENABLED=on liga; nunca lança.
      if (kind === 'ignore' && !ctx.replay && this.renewalRecovery) {
        await this.renewalRecovery.onPerfectpayPostback(payload, email, this.extractSubscriptionCode(payload));
      }
      return {
        processed: false,
        reason: `ignored event: status=${payload?.sale_status_enum ?? 'n/a'} (${payload?.sale_status_detail ?? 'n/a'})`,
      };
    }

    if (!email) {
      throw new BadRequestException('Email do comprador não encontrado no payload');
    }

    // Na Perfect Pay o produto é único; o que distingue plano/pacote é o "plano",
    // cujo código aparece no link de checkout (ex: .../pay/PPU38CQDTOF). Coletamos
    // candidatos de vários campos do postback.
    const planCandidates = this.extractPlanCandidates(payload);

    // Venda recorrente (assinatura) é identificada pela presença do nó `subscription`
    // no postback (pacotes/cursos avulsos não têm). Usado para dar rede de segurança
    // e NÃO mascarar falha de mapeamento como se fosse um curso.
    const isSubscriptionSale =
      payload?.subscription != null || payload?.subscription_status != null;

    // 1) Assinatura mensal? casa com plans.perfectpay_plan_code (planos ativos).
    // ATENÇÃO: o webhook manda o código interno do plano em `plan.code` (ex.: PPLQQPTQU),
    // que é DIFERENTE do código do link de checkout (ex.: PPU38CQDTOF). O
    // `perfectpayPlanCode` no banco precisa ser o código do postback.
    let plan: { id: string; slug: string; name: string } | null =
      planCandidates.length
        ? await this.prisma.plan.findFirst({
            where: { perfectpayPlanCode: { in: planCandidates }, isActive: true },
            select: { id: true, slug: true, name: true },
          })
        : null;

    // 1a) Código extra (checkout_codes): produto de outra marca (Funvmake) ou de outra
    // conta da Perfect Pay (CPF → CNPJ), inclusive o código antigo de quem renova.
    let extraPackage: SalePackage | null = null;
    if (!plan) {
      const extra = await this.checkoutCodes.findSaleTarget('perfectpay', planCandidates, {
        activePlanOnly: true,
      });
      if (extra?.kind === 'plan') plan = extra.plan;
      else if (extra?.kind === 'package') extraPackage = extra.creditPackage;
    }

    // 1c) candy-vitrine: plano novo (1º mês, trimestral, 28 dias) cujo código está só na env
    // CANDY_PLAN_CODES ("CODIGO=slug"). Sem env não consulta nada.
    if (!plan && !extraPackage) {
      plan = await this.findCandyPlan(planCandidates);
    }

    // 1d) candy-vitrine L09: bump de créditos no checkout do plano (PERFECTPAY_PLAN_BUMP_CODES
    // "CODIGO=Plus"). Credita o pacote com id próprio ("<venda>-bump"): se a Perfect Pay mandar o bump
    // com o mesmo código de venda do plano, a idempotência não descarta nenhum dos dois.
    if (!plan && !extraPackage) {
      const bumpPackage = await this.findPlanBumpPackage(planCandidates);
      if (bumpPackage) {
        return this.handleCreditPurchase(payload, email, bumpPackage, ctx, PLAN_BUMP_SALE_SUFFIX);
      }
    }

    // 1b) Rede de segurança para assinaturas: se o código não casou (ex.: plano novo
    // sem perfectpayPlanCode cadastrado), tenta casar pelo nome do plano do postback
    // ("Plan Creator" → slug "creator"). Só para vendas recorrentes, para não
    // confundir pacote de crédito avulso com plano.
    if (!plan && !extraPackage && isSubscriptionSale) {
      plan = await this.matchPlanByName(payload);
    }

    if (plan) {
      return this.handlePlanSubscription(payload, email, plan, ctx);
    }

    if (extraPackage) {
      return this.handleCreditPurchase(payload, email, extraPackage, ctx);
    }

    // Se é assinatura recorrente mas nenhum plano casou, NÃO trata como curso:
    // loga alto para investigação e não processa (evita mascarar falha de mapeamento,
    // que antes deixava o comprador sem assinatura silenciosamente).
    if (isSubscriptionSale) {
      this.logger.error(
        `Perfectpay: venda recorrente de ${email} não casou nenhum plano ativo. ` +
          `plan.code=${payload?.plan?.code ?? 'n/a'} plan.name="${payload?.plan?.name ?? 'n/a'}" ` +
          `product=${payload?.product?.code ?? 'n/a'} candidatos=[${planCandidates.join(', ')}]. ` +
          `Cadastre o perfectpayPlanCode desse plano. Assinatura NÃO ativada.`,
      );
      return {
        processed: false,
        reason: 'subscription sale matched no active plan',
      };
    }

    // 2) (Legado) Pacote de crédito avulso — mantido para compras antigas.
    const creditPackage = planCandidates.length
      ? await this.prisma.creditPackage.findFirst({
          where: { perfectpayPlanCode: { in: planCandidates } },
        })
      : null;

    if (creditPackage) {
      return this.handleCreditPurchase(payload, email, creditPackage, ctx);
    }

    // Reprocesso só existe para plano e pacote: se a venda guardada não casa mais nenhum (código removido do
    // plano), não vira isca nem manda e-mail de acesso.
    if (ctx.replay) {
      return { processed: false, reason: 'replay: sale matched no plan or package' };
    }

    // 3a) C2 (29/11): com PP_BUNDLE_PRODUCT_CODES, só o Pack ganha o bundle; bump, upsell e VIP não (nem o e-mail
    // de "suas gerações grátis"). Sem a env, todo produto fora de plano/pacote ganha, como antes.
    const productCode = payload?.product?.code ?? null;
    if (!ppProductGetsBundle(productCode, this.configEnv())) {
      this.logger.log(
        `Perfectpay ${eventType} for ${email}: produto ${productCode ?? 'n/a'} fora de PP_BUNDLE_PRODUCT_CODES, sem gerações grátis`,
      );
      return { processed: false, reason: `product ${productCode ?? 'n/a'} outside PP_BUNDLE_PRODUCT_CODES: no free generations` };
    }

    // 3) Caso contrário: produto de curso → libera gerações grátis por email.
    // Dedupe por VENDA, sem o status: `approved` e `completed` da mesma venda
    // chegavam com ids diferentes e criavam dois bundles (TKT-098).
    const saleEventId = this.extractSaleEventId(payload) ?? externalEventId;
    const { created } = await this.pendingGrantsService.createPending({
      email,
      bundle: perfectpayCourseBundle(this.configEnv()),
      source: 'perfectpay',
      externalEventId: saleEventId,
    });
    // C3: o reforço do cockpit entregou esta venda antes (marca perfectpay:cockpit): o bundle não se repete, mas o e-mail de
    // acesso da isca sai uma vez por aqui (o cockpit só manda boas-vindas dos packs da brain2)
    const accessEmailAfterCockpit =
      !created && (await this.pendingGrantsService.takeCockpitAccessEmail(saleEventId));

    this.logger.log(
      `Perfectpay ${eventType} for ${email} — pending grant ${created ? 'created' : 'already existed'}`,
    );

    if (created || accessEmailAfterCockpit) {
      const buyerName = this.extractName(payload);
      // Idioma pelo produto comprado (pack ES × EN), depois país e moeda (TKT-004).
      const locale = resolvePerfectpayBuyerLocale(payload, this.productLocales());
      this.logger.log(
        `Perfectpay: e-mail de acesso da isca em "${locale}" para ${email} ` +
          `(product=${payload?.product?.code ?? 'n/a'})`,
      );
      await this.emailService.sendPendingGrantsEmail(email, buyerName, locale);
    }

    return { processed: true };
  }

  /**
   * Venda paga sem conta (B-01): guarda para aplicar no cadastro/login com este e-mail e avisa a compradora no
   * idioma dela. No reprocesso não faz nada (a venda já está guardada).
   */
  private async keepForFutureAccount(
    payload: any,
    email: string,
    saleCode: string,
    productName: string,
    ctx: SaleContext,
  ): Promise<void> {
    if (ctx.replay || !this.noAccountPurchases) return;
    await this.noAccountPurchases.record({
      gateway: 'perfectpay',
      email,
      saleCode,
      payload,
      webhookLogId: ctx.webhookLogId,
      locale: resolvePerfectpayBuyerLocale(payload, this.productLocales()),
      productName,
      codeCandidates: this.extractPlanCandidates(payload),
    });
  }

  /**
   * Mapa produto → idioma: o padrão (CPF e CNPJ) mais o que vier em
   * PERFECTPAY_PRODUCT_LOCALES ("PPPBXXXXX:es,PPPBYYYYY:en"), para produto novo
   * entrar sem deploy.
   */
  /** Envs do brinde da isca lidas pelo ConfigService (C2 e C20). */
  private configEnv(): Record<string, string | undefined> {
    return {
      PP_BUNDLE_PRODUCT_CODES: this.configService.get<string>('PP_BUNDLE_PRODUCT_CODES'),
      PP_BUNDLE_LIVE_TYPES: this.configService.get<string>('PP_BUNDLE_LIVE_TYPES'),
    };
  }

  private productLocales(): Record<string, BuyerLocale> {
    return {
      ...DEFAULT_PERFECTPAY_PRODUCT_LOCALES,
      ...parseProductLocales(
        this.configService.get<string>('PERFECTPAY_PRODUCT_LOCALES'),
      ),
    };
  }

  /**
   * Ativa/renova a assinatura mensal do plano comprado via Perfect Pay.
   * Exige conta com o email da compra (idempotente pelo código da venda).
   */
  private async handlePlanSubscription(
    payload: any,
    email: string,
    plan: { id: string; slug: string; name: string },
    ctx: SaleContext,
  ): Promise<{ processed: boolean; reason?: string }> {
    const saleCode = this.extractSaleCode(payload);
    if (!saleCode) {
      throw new BadRequestException('Código da venda (code) não encontrado no payload');
    }

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, referredByCode: true },
    });

    if (!user) {
      this.logger.warn(
        `Perfectpay: assinatura do plano "${plan.name}" (venda ${saleCode}) mas nenhuma conta tem o email ${email}. Guardada até a conta existir.`,
      );
      await this.keepForFutureAccount(payload, email, saleCode, plan.name, ctx);
      return { processed: false, reason: `no account for email ${email}` };
    }

    return this.paymentsService.activateOrRenewPerfectpaySubscription({
      userId: user.id,
      planId: plan.id,
      saleCode,
      subscriptionCode: this.extractSubscriptionCode(payload) ?? undefined,
      amountCents: this.extractAmountCents(payload),
      currency: this.extractCurrency(payload),
      referredByCode: user.referredByCode ?? undefined,
      ...this.originMetadataParam(payload),
    });
  }

  /** R06: `{ metadata: { origin } }` com PAYMENT_ORIGIN_CAPTURE=on e origem no payload; senão vazio (chamada igual à de antes). */
  private originMetadataParam(payload: any): { metadata?: Prisma.InputJsonValue } {
    const metadata = paymentMetadataWithOrigin('perfectpay', payload, {
      PAYMENT_ORIGIN_CAPTURE: this.configService.get<string>('PAYMENT_ORIGIN_CAPTURE'),
    });
    return metadata ? { metadata: metadata as Prisma.InputJsonValue } : {};
  }

  /** O mesmo para o processCreditPurchase (argumento posicional): sem origem, nenhum argumento a mais. */
  private originMetadataArgs(payload: any): [] | [Prisma.InputJsonValue] {
    const { metadata } = this.originMetadataParam(payload);
    return metadata ? [metadata] : [];
  }

  /**
   * Credita um pacote de crédito comprado via Perfect Pay.
   *
   * Regra do negócio: o comprador precisa ter conta antes de comprar. Casamos a
   * venda com a conta pelo email. Se não houver conta com esse email, NÃO
   * creditamos (apenas logamos), pois não temos como saber a quem pertence.
   * Idempotência: o `code` da venda vira o externalPaymentId no processCreditPurchase.
   */
  private async handleCreditPurchase(
    payload: any,
    email: string,
    creditPackage: { id: string; name: string; credits: number },
    ctx: SaleContext,
    /** Sufixo do id externo (bump do plano: '-bump'); vazio = o código da venda, como sempre. */
    saleCodeSuffix = '',
  ): Promise<{ processed: boolean; reason?: string }> {
    const rawSaleCode = this.extractSaleCode(payload);
    if (!rawSaleCode) {
      throw new BadRequestException('Código da venda (code) não encontrado no payload');
    }
    const saleCode = `${rawSaleCode}${saleCodeSuffix}`;

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, referredByCode: true },
    });

    if (!user) {
      this.logger.warn(
        `Perfectpay: compra do pacote "${creditPackage.name}" (venda ${saleCode}) mas nenhuma conta tem o email ${email}. Guardada até a conta existir.`,
      );
      await this.keepForFutureAccount(payload, email, saleCode, creditPackage.name, ctx);
      return { processed: false, reason: `no account for email ${email}` };
    }

    const amountCents = this.extractAmountCents(payload);
    const currency = this.extractCurrency(payload);

    await this.paymentsService.processCreditPurchase(
      user.id,
      creditPackage.id,
      amountCents,
      saleCode,
      currency,
      user.referredByCode ?? undefined,
      'perfectpay',
      ...this.originMetadataArgs(payload),
    );

    this.logger.log(
      `Perfectpay credit purchase: +${creditPackage.credits} créditos (${creditPackage.name}) → user ${user.id} (${email})`,
    );

    return { processed: true };
  }

  /**
   * Reembolso que não é de assinatura. Retorna `null` quando é de assinatura
   * (o chamador segue para a revogação). A venda registrada como Payment é
   * marcada REFUNDED e perde a comissão PENDING em qualquer caso (TKT-110).
   */
  private async handleNonSubscriptionRefund(
    payload: any,
    kind: string,
  ): Promise<{ processed: boolean; reason?: string } | null> {
    const saleCode = this.extractSaleCode(payload);
    // Bump do plano (candy-vitrine L09): estorna só o pacote ("<venda>-bump"), nunca a assinatura.
    if (saleCode && bumpPackageNameForCodes(this.extractPlanCandidates(payload))) {
      const bumpRefund = await this.paymentsService.refundExternalPayment(`${saleCode}${PLAN_BUMP_SALE_SUFFIX}`, kind);
      if (!bumpRefund.found) return { processed: false, reason: 'refund of plan bump with no recorded payment' };
      return bumpRefund.alreadyRefunded
        ? { processed: false, reason: 'plan bump already refunded' }
        : {
            processed: true,
            reason: `plan bump refunded: ${bumpRefund.creditsRevoked} credits revoked, ${bumpRefund.creditsShortfall} already used`,
          };
    }
    if (saleCode) {
      const refund = await this.paymentsService.refundExternalPayment(saleCode, kind);
      if (refund.found && refund.type === 'CREDIT_PURCHASE') {
        return refund.alreadyRefunded
          ? { processed: false, reason: 'credit purchase already refunded' }
          : {
              processed: true,
              reason: `credit purchase refunded: ${refund.creditsRevoked} credits revoked, ${refund.creditsShortfall} already used`,
            };
      }
      if (refund.found) return null; // pagamento de assinatura
    }

    const isSubscriptionSale =
      payload?.subscription != null || payload?.subscription_status != null;
    if (isSubscriptionSale) return null;

    const planCandidates = this.extractPlanCandidates(payload);
    if (planCandidates.length) {
      const plan = await this.prisma.plan.findFirst({
        where: { perfectpayPlanCode: { in: planCandidates } },
        select: { id: true },
      });
      if (plan) return null;
      const creditPackage = await this.prisma.creditPackage.findFirst({
        where: { perfectpayPlanCode: { in: planCandidates } },
        select: { name: true },
      });
      if (creditPackage) {
        return {
          processed: false,
          reason: `refund of credit package "${creditPackage.name}" with no recorded payment — nothing to revoke`,
        };
      }
      // Código extra (outra marca/conta): plano segue para a revogação; pacote não é isca.
      const extra = await this.checkoutCodes.findSaleTarget('perfectpay', planCandidates, {
        activePlanOnly: false,
      });
      if (extra?.kind === 'plan') return null;
      if (extra?.kind === 'package') {
        return {
          processed: false,
          reason: `refund of credit package "${extra.creditPackage.name}" with no recorded payment — nothing to revoke`,
        };
      }
    }

    // Isca (curso): o bundle de gerações grátis da venda deixa de valer.
    const saleEventId = this.extractSaleEventId(payload);
    if (!saleEventId) {
      return { processed: false, reason: `${kind} event without sale code` };
    }
    const revoked = await this.pendingGrantsService.revokeForRefund(saleEventId, kind);
    return {
      processed: revoked.grants > 0,
      reason:
        revoked.grants > 0
          ? `course refund: ${revoked.grants} grant(s) revoked`
          : 'course refund: no grant found for this sale',
    };
  }

  /** Plano do candy-vitrine pelo código do postback (env CANDY_PLAN_CODES); vale com isActive:false. */
  private async findCandyPlan(candidates: string[]): Promise<{ id: string; slug: string; name: string } | null> {
    const slug = candyPlanSlugForCodes(candidates);
    if (!slug) return null;
    return this.prisma.plan.findUnique({ where: { slug }, select: { id: true, slug: true, name: true } });
  }

  /** Pacote do bump do plano (env PERFECTPAY_PLAN_BUMP_CODES "CODIGO=NomeDoPacote"). */
  private async findPlanBumpPackage(candidates: string[]): Promise<{ id: string; name: string; credits: number } | null> {
    const packageName = bumpPackageNameForCodes(candidates);
    if (!packageName) return null;
    const creditPackage = await this.prisma.creditPackage.findFirst({
      where: { name: { equals: packageName, mode: 'insensitive' } },
      select: { id: true, name: true, credits: true },
    });
    if (!creditPackage) {
      this.logger.error(`Perfectpay: bump mapeado para o pacote "${packageName}", que não existe. Bump NÃO creditado.`);
    }
    return creditPackage;
  }

  /**
   * Rede de segurança para casar o plano pelo NOME que vem no postback da assinatura
   * ("Plan Creator" → slug "creator"), quando o código do plano ainda não foi
   * cadastrado em `perfectpayPlanCode`. Casa o plano ativo cujo slug apareça como
   * palavra no nome do postback. Usado só para vendas recorrentes.
   */
  private async matchPlanByName(
    payload: any,
  ): Promise<{ id: string; slug: string; name: string } | null> {
    const planName =
      typeof payload?.plan?.name === 'string'
        ? payload.plan.name.toLowerCase()
        : '';
    if (!planName) return null;

    const activePlans = await this.prisma.plan.findMany({
      where: { isActive: true },
      select: { id: true, slug: true, name: true },
    });

    // Slug mais longo primeiro e hífen ≡ espaço: "Plan Pro Anual" tem que casar
    // "pro-anual", não "pro" (o mensal). Nome com "anual/annual/yearly" nunca cai
    // num plano mensal.
    const normalizedName = planName.replace(/[-_]/g, ' ');
    const looksAnnual = /\b(anual|annual|yearly|ano)\b/.test(normalizedName);
    const match = activePlans
      .slice()
      .sort((a, b) => b.slug.length - a.slug.length)
      .find((p) => {
        const slugWords = p.slug.toLowerCase().replace(/-/g, ' ');
        if (!new RegExp(`\\b${slugWords}\\b`).test(normalizedName)) return false;
        const planIsAnnual = /\b(anual|annual|yearly)\b/.test(slugWords);
        return looksAnnual === planIsAnnual;
      });

    if (match) {
      this.logger.warn(
        `Perfectpay: plano casado por NOME ("${payload?.plan?.name}" → ${match.slug}) ` +
          `porque nenhum perfectpayPlanCode bateu. Cadastre o código plan.code=${payload?.plan?.code ?? 'n/a'} no plano ${match.slug}.`,
      );
    }

    return match ?? null;
  }

  // ────────────────────────────────────────────────────────────
  // Helpers
  // ────────────────────────────────────────────────────────────

  /**
   * Postback recusado pelo token (401) fica registrado em webhook_logs (eventType `rejected_token`), sem dado pessoal
   * nem o token: antes ele só virava linha de log, a Perfect Pay pausava o webhook depois de falhas seguidas e a venda
   * paga ficava sem crédito liberado sem ninguém saber (TKT-177, conta brain2 desde 29/10). Melhor esforço: falha ao
   * gravar não muda a resposta.
   */
  private async recordRejectedToken(payload: any, error: unknown): Promise<void> {
    const reason = error instanceof Error ? error.message : String(error);
    const saleCode = payload?.code ?? payload?.sale_code ?? null;
    const productCode = payload?.product?.code ?? null;
    this.logger.error(
      `[WEBHOOK_TOKEN] Perfect Pay recusado (${reason}): venda ${saleCode ?? 'n/a'}, produto ${productCode ?? 'n/a'}. ` +
        'Confira PERFECTPAY_WEBHOOK_TOKEN / PERFECTPAY_WEBHOOK_EXTRA_TOKENS: a Perfect Pay pausa o webhook depois de falhas seguidas.',
    );
    try {
      const log = await this.webhookLogs.create('perfectpay', 'rejected_token', this.extractEventId(payload), {
        saleCode: typeof saleCode === 'string' || typeof saleCode === 'number' ? String(saleCode) : null,
        productCode: typeof productCode === 'string' ? productCode : null,
        planCode: typeof payload?.plan?.code === 'string' ? payload.plan.code : null,
        saleStatus: payload?.sale_status_enum_key ?? payload?.sale_status_enum ?? null,
      });
      await this.webhookLogs.markFailed(log.id, reason);
    } catch (logError) {
      const message = logError instanceof Error ? logError.message : String(logError);
      this.logger.warn(`[WEBHOOK_TOKEN] não deu para registrar o postback recusado: ${message}`);
    }
  }

  private verifyToken(
    payload: any,
    headers?: Record<string, string>,
    queryToken?: string,
  ): void {
    // Aceita múltiplos tokens (conta principal + contas de afiliados), separados
    // por vírgula em PERFECTPAY_WEBHOOK_TOKEN, com adicionais opcionais em
    // PERFECTPAY_WEBHOOK_EXTRA_TOKENS.
    const expectedTokens = [
      this.configService.get<string>('PERFECTPAY_WEBHOOK_TOKEN'),
      this.configService.get<string>('PERFECTPAY_WEBHOOK_EXTRA_TOKENS'),
    ]
      .filter((v): v is string => typeof v === 'string')
      .flatMap((v) => v.split(','))
      .map((v) => v.trim())
      .filter((v) => v.length > 0);

    if (expectedTokens.length === 0) {
      // Sem token configurado o webhook ficava ABERTO: qualquer POST ativava
      // plano/créditos (TKT-101). Agora falha fechado; só em desenvolvimento,
      // com PERFECTPAY_WEBHOOK_ALLOW_UNAUTHENTICATED=true, passa sem conferir.
      if (
        this.configService.get<string>(
          'PERFECTPAY_WEBHOOK_ALLOW_UNAUTHENTICATED',
        ) === 'true'
      ) {
        this.logger.warn(
          'PERFECTPAY_WEBHOOK_TOKEN not configured — token check skipped (PERFECTPAY_WEBHOOK_ALLOW_UNAUTHENTICATED=true)',
        );
        return;
      }
      this.logger.error(
        'PERFECTPAY_WEBHOOK_TOKEN não configurado — webhook recusado (configure o token da Perfect Pay no servidor)',
      );
      throw new UnauthorizedException('Perfectpay webhook token not configured');
    }

    const received =
      (typeof payload?.token === 'string' ? payload.token : null) ??
      queryToken ??
      headers?.['x-perfectpay-token'] ??
      headers?.['X-Perfectpay-Token'] ??
      null;

    if (!received) {
      throw new UnauthorizedException('Missing Perfectpay token');
    }

    const a = Buffer.from(received);
    const valid = expectedTokens.some((expected) => {
      const b = Buffer.from(expected);
      return a.length === b.length && timingSafeEqual(a, b);
    });
    if (!valid) {
      throw new UnauthorizedException('Invalid Perfectpay token');
    }
  }

  /**
   * Classifica o evento do postback em uma ação. A verdade é `sale_status_enum_key`
   * (validado com 396 postbacks reais em 2026-09-08):
   *   approved / completed → 'paid'
   *   refunded (enum 7)    → 'refund'      revoga imediatamente
   *   charged_back (enum 9)→ 'chargeback'  revoga imediatamente
   *   rejected (5) / cancelled (6) / expired (13) / pending / in_mediation → cobrança
   *     recusada ou pendente. NÃO é reembolso: a Perfect Pay ainda vai tentar de novo.
   *     Só vira 'canceled' (acesso até o fim do período) quando a própria assinatura
   *     foi encerrada: `subscription.status_event` = subscription_expired (retentativas
   *     esgotadas) ou subscription_canceled, ou `subscription.status` cancelled/inactive.
   *
   * Bug antigo: enum 6 era lido como "estornado" e revogava na hora — mas 6 é
   * "cancelled" (cartão recusado). 57 clientes só em setembro/2026 perderam acesso
   * numa recusa que a PP ainda estava retentando.
   */
  private classifyEvent(
    payload: any,
  ): 'paid' | 'refund' | 'chargeback' | 'canceled' | 'superseded' | 'ignore' {
    const status = payload?.sale_status_enum;
    const key =
      typeof payload?.sale_status_enum_key === 'string'
        ? payload.sale_status_enum_key.toLowerCase()
        : '';
    const detail =
      typeof payload?.sale_status_detail === 'string'
        ? payload.sale_status_detail.toLowerCase()
        : '';
    const subStatus =
      typeof payload?.subscription?.status === 'string'
        ? payload.subscription.status.toLowerCase()
        : typeof payload?.subscription_status === 'string'
          ? payload.subscription_status.toLowerCase()
          : '';
    const subEvent =
      typeof payload?.subscription?.status_event === 'string'
        ? payload.subscription.status_event.toLowerCase()
        : '';

    if (key === 'charged_back' || status === 9 || /charge.?back|dispute/.test(detail)) {
      return 'chargeback';
    }
    if (key === 'refunded' || status === 7 || /^(refund|estorn|reembol|devolv)/.test(detail)) {
      return 'refund';
    }
    // Auto-cancelamento nativo da PerfectPay quando o cliente adquire outro plano do
    // mesmo produto ("Cancelada devido a nova assinatura adquirida"). É troca de plano
    // (upgrade/downgrade) — NÃO revoga acesso; a assinatura nova é ativada por outro
    // postback 'paid'. Precede a checagem de 'canceled'.
    if (detail === 'new_subscription_purchased') {
      return 'superseded';
    }
    if (
      subEvent === 'subscription_canceled' ||
      subEvent === 'subscription_expired' ||
      /cancel|inactive|expired/.test(subStatus)
    ) {
      return 'canceled';
    }
    const paid =
      key === 'approved' ||
      key === 'completed' ||
      (!key && (status === 2 || status === 10 || detail === 'approved' || detail === 'completed'));
    if (paid) {
      return 'paid';
    }
    // rejected / cancelled / expired / pending / in_mediation: recusa ou pendência,
    // a PP retenta sozinha; o cron expira a assinatura se todas falharem.
    return 'ignore';
  }

  private extractEventType(payload: any): string | null {
    const detail = payload?.sale_status_detail ?? null;
    const status = payload?.sale_status_enum ?? null;
    if (detail) return `sale.${String(detail).toLowerCase()}`;
    if (status != null) return `sale.status_${status}`;
    return null;
  }

  /** Idempotência: cada venda+status vira um id único. */
  private extractEventId(payload: any): string | null {
    const code = payload?.code ?? payload?.sale_code ?? null;
    const status = payload?.sale_status_enum ?? 'na';
    if (code) return `perfectpay-sale-${code}-${status}`;
    return null;
  }

  /** Id por venda (sem status) — chave de dedupe da isca. */
  private extractSaleEventId(payload: any): string | null {
    const code = payload?.code ?? payload?.sale_code ?? null;
    return code ? `perfectpay-sale-${code}` : null;
  }

  /**
   * Candidatos ao código do "plano" na Perfect Pay. O produto é único p/ todos
   * os pacotes; cada pacote é um plano cujo código aparece no link de checkout
   * (ex: .../pay/PPU38CQDQHP). Como o campo exato do postback pode variar,
   * coletamos de vários lugares: plan.code/name, campos *_code, e o último
   * segmento de qualquer URL de checkout presente. Casa com
   * credit_packages.perfectpay_plan_code via `IN`.
   */
  private extractPlanCandidates(payload: any): string[] {
    const raw: unknown[] = [
      payload?.plan?.code,
      payload?.plan_code,
      payload?.plan?.name,
      payload?.plan?.external_reference,
      payload?.checkout_code,
      payload?.product?.plan?.code,
    ];

    // Extrai o código do final de qualquer URL de checkout no payload.
    const urlFields: unknown[] = [
      payload?.checkout_url,
      payload?.url,
      payload?.plan?.checkout_url,
      payload?.plan?.url,
      payload?.product?.checkout_url,
      payload?.sale_url,
    ];
    for (const u of urlFields) {
      if (typeof u === 'string' && u.length > 0) {
        const seg = u.split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop();
        if (seg) raw.push(seg);
      }
    }

    const seen = new Set<string>();
    for (const v of raw) {
      if (v == null) continue;
      const s = String(v).trim();
      if (s.length > 0) seen.add(s);
    }
    return [...seen];
  }

  /** Identificador estável da venda (idempotência do crédito, por venda). */
  private extractSaleCode(payload: any): string | null {
    const code = payload?.code ?? payload?.sale_code ?? null;
    if (!code) return null;
    const s = String(code).trim();
    return s.length > 0 ? `perfectpay-${s}` : null;
  }

  /**
   * Código ESTÁVEL da assinatura recorrente na PerfectPay (ex.: `PPSUB1O91OH1W`),
   * que não muda entre cobranças (diferente do `code` da venda, que é por cobrança).
   * Usado para distinguir renovação × troca de plano e para revogar a assinatura
   * CERTA — evitando que o auto-cancelamento da assinatura antiga (troca de plano)
   * cancele a nova, ou que uma cobrança da recorrência antiga reverta o plano.
   */
  private extractSubscriptionCode(payload: any): string | null {
    const code = payload?.subscription?.code ?? payload?.subscription_code ?? null;
    if (!code) return null;
    const s = String(code).trim();
    return s.length > 0 ? s : null;
  }

  /** Valor pago em centavos (sale_amount vem na unidade da moeda, ex: 89.90). */
  private extractAmountCents(payload: any): number {
    const raw = payload?.sale_amount ?? payload?.amount ?? 0;
    const num = typeof raw === 'number' ? raw : parseFloat(String(raw));
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.round(num * 100);
  }

  /** Moeda da venda (currency_enum_key: 'BRL' | 'USD' | 'EUR'). Default BRL. */
  private extractCurrency(payload: any): string {
    const key = payload?.currency_enum_key;
    if (typeof key === 'string' && key.trim().length === 3) {
      return key.trim().toUpperCase();
    }
    return 'BRL';
  }

  private extractEmail(payload: any): string | null {
    const candidate =
      payload?.customer?.email ??
      payload?.buyer?.email ??
      payload?.email ??
      null;

    if (!candidate || typeof candidate !== 'string') return null;
    return candidate.trim().toLowerCase();
  }

  private extractName(payload: any): string | null {
    const candidate =
      payload?.customer?.full_name ??
      payload?.customer?.name ??
      payload?.buyer?.name ??
      payload?.name ??
      null;

    if (!candidate || typeof candidate !== 'string') return null;
    const trimmed = candidate.trim();
    return trimmed.length > 0 ? trimmed.split(/\s+/)[0] : null;
  }
}
