import {
  BadRequestException,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { timingSafeEqual } from 'node:crypto';
import { WebhookLogsService } from '../webhook-logs/webhook-logs.service';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from '../payments/payments.service';
import { CheckoutCodesService, SalePackage } from '../checkout-codes/checkout-codes.service';
import { NoAccountPurchasesService } from './no-account-purchases.service';
import { RenewalDeclineRecoveryService } from './renewal-decline-recovery.service';
import { resolveBuyerLocale } from './buyer-locale';
import { candyPlanSlugForCodes } from '../plans/candy-vitrine';
import { paymentMetadataWithOrigin } from '../common/utils/gateway-origin';
import type { Prisma } from '@prisma/client';
import { PendingGrantsService, perfectpayCourseBundle } from './pending-grants.service';
import { EmailService } from '../email/email.service';
import { CaktoApiService } from '../payments/cakto-api.service';
import {
  CAKTO_ISCA_GRANT_SOURCE,
  caktoMembersAreaId,
  isCaktoIscaOffer,
  type EnvLike,
} from './cakto-isca';

/** De onde veio a venda: webhook ao vivo (com log) ou reprocesso de venda guardada sem conta (B-01). */
interface SaleContext {
  webhookLogId: string | null;
  replay: boolean;
}

/**
 * Webhook da Cakto (https://cakto.com.br) — gateway BRL do Brasil, coexiste com o
 * Perfect Pay (USD, /en e /es). Ver memória cakto-integration.
 *
 * Todos os planos são OFERTAS de um único produto "THE AI MODEL LAB". O que
 * distingue o plano é o `offer` (short-code, ex.: `3a7idye` = Studio), que também
 * é o segmento do link `pay.cakto.com.br/<offer>`. Casamos a venda com o plano por
 * `Plan.caktoOfferCode`. Se nenhum offer casar, o evento é de OUTRO produto da
 * mesma conta Cakto (a conta vende vários) → ignorado.
 *
 * Envelope típico entregue pela Cakto:
 *
 *   {
 *     secret: '<CAKTO_WEBHOOK_SECRET>',
 *     event: 'purchase_approved' | 'subscription_created' | 'subscription_renewed'
 *          | 'subscription_canceled' | 'subscription_renewal_refused'
 *          | 'refund' | 'chargeback' | ...,
 *     data: {                       // objeto order/subscription
 *       id, refId, status, amount, currency,
 *       offer: { id: '3a7idye', name: 'Studio' } | '3a7idye',
 *       product: { id, name },
 *       customer: { email, name },
 *       subscription: { id } | null,
 *       checkoutUrl: 'https://pay.cakto.com.br/3a7idye_123456',
 *     }
 *   }
 *
 * O formato exato do envelope NÃO é documentado publicamente — extraímos de forma
 * defensiva (event/data podem vir aninhados ou na raiz). Validar com evento de
 * teste da Cakto após deploy e ajustar os helpers se necessário.
 *
 * Autenticação: compara timing-safe o `secret` do payload (ou header/query) com
 * CAKTO_WEBHOOK_SECRET e os de CAKTO_WEBHOOK_EXTRA_SECRETS (outras contas). Sem env configurada, pula a checagem (com warning), em
 * paridade com os outros providers do módulo.
 */
@Injectable()
export class CaktoWebhookService {
  private readonly logger = new Logger(CaktoWebhookService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly webhookLogs: WebhookLogsService,
    private readonly prisma: PrismaService,
    private readonly paymentsService: PaymentsService,
    private readonly checkoutCodes: CheckoutCodesService,
    @Optional() private readonly noAccountPurchases?: NoAccountPurchasesService,
    @Optional() private readonly renewalRecovery?: RenewalDeclineRecoveryService,
    // Isca na Cakto + matrícula na área de membros (14/12/2026). Opcionais: sem eles o webhook segue igual.
    @Optional() private readonly pendingGrants?: PendingGrantsService,
    @Optional() private readonly emailService?: EmailService,
    @Optional() private readonly caktoApi?: CaktoApiService,
  ) {}

  /** Envs que a isca e a matrícula leem (o teste injeta pelo ConfigService). */
  private iscaEnv(): EnvLike {
    return {
      CAKTO_ISCA_OFFER_CODES: this.configService.get<string>('CAKTO_ISCA_OFFER_CODES'),
      CAKTO_MEMBERS_AREA_ID: this.configService.get<string>('CAKTO_MEMBERS_AREA_ID'),
      PP_BUNDLE_LIVE_TYPES: this.configService.get<string>('PP_BUNDLE_LIVE_TYPES'),
    };
  }

  async handle(
    payload: any,
    headers?: Record<string, string>,
    querySecret?: string,
  ): Promise<{ processed: boolean; reason?: string }> {
    this.verifySecret(payload, headers, querySecret);

    const envelope = this.extractData(payload);
    const log = await this.webhookLogs.create(
      'cakto',
      this.extractEventType(payload, envelope) ?? 'unknown',
      this.extractEventId(payload, envelope),
      payload,
    );

    return this.process(payload, { webhookLogId: log?.id ?? null, replay: false });
  }

  /**
   * Reaplica uma venda aprovada que chegou antes da conta existir (B-01). O payload vem do nosso banco (já
   * passou pelo segredo), então não confere segredo, não grava log nem manda e-mail. Idempotente pelo id da venda.
   */
  async replayPaidSale(payload: any): Promise<{ processed: boolean; reason?: string }> {
    const data = this.extractData(payload);
    if (this.classifyEvent(payload, data) !== 'paid') {
      return { processed: false, reason: 'replay: not a paid event' };
    }
    return this.process(payload, { webhookLogId: null, replay: true });
  }

  private async process(
    payload: any,
    ctx: SaleContext,
  ): Promise<{ processed: boolean; reason?: string }> {
    const data = this.extractData(payload);
    const eventType = this.extractEventType(payload, data);
    const email = this.extractEmail(data);

    // Casa o plano pelo offer code da Cakto. Se nada casar, tentamos casar um
    // PACOTE de crédito avulso (produto de pagamento único). Se nada casar, o
    // evento é de outro produto da conta (não é nosso) → ignora sem erro.
    const offerCandidates = this.extractOfferCandidates(data);
    let plan: { id: string; slug: string; name: string } | null = offerCandidates.length
      ? await this.prisma.plan.findFirst({
          where: { caktoOfferCode: { in: offerCandidates } },
          select: { id: true, slug: true, name: true },
        })
      : null;

    // Código extra (checkout_codes): oferta de outra marca (Funvmake) ou de outra conta
    // da Cakto (troca de titular), inclusive a oferta antiga de quem renova.
    let extraPackage: SalePackage | null = null;
    if (!plan) {
      const extra = await this.checkoutCodes.findSaleTarget('cakto', offerCandidates, {
        activePlanOnly: false,
      });
      if (extra?.kind === 'plan') plan = extra.plan;
      else if (extra?.kind === 'package') extraPackage = extra.creditPackage;
    }

    // candy-vitrine: oferta nova (1º mês, trimestral, 28 dias) mapeada só na env CANDY_PLAN_CODES.
    if (!plan && !extraPackage) {
      const candySlug = candyPlanSlugForCodes(offerCandidates);
      if (candySlug) {
        plan = await this.prisma.plan.findUnique({
          where: { slug: candySlug },
          select: { id: true, slug: true, name: true },
        });
      }
    }

    const kind = this.classifyEvent(payload, data);

    // Venda guardada sem conta (B-01) que voltou: o cadastro futuro não pode ativá-la.
    if ((kind === 'refund' || kind === 'chargeback') && !ctx.replay && this.noAccountPurchases) {
      await this.noAccountPurchases.cancelBeforeAccount('cakto', this.extractSaleCode(data), kind);
    }

    if (!plan) {
      // Pacote de crédito avulso (one-off, BRL via Cakto). Concede créditos bônus
      // reutilizando o mesmo caminho do fluxo Perfect Pay de pacotes.
      const creditPackage =
        extraPackage ??
        (offerCandidates.length
          ? await this.prisma.creditPackage.findFirst({
              where: { caktoOfferCode: { in: offerCandidates } },
              select: { id: true, name: true, credits: true },
            })
          : null);

      if (creditPackage) {
        // Reembolso/chargeback de pacote: retira o bônus que ainda sobra, marca o
        // pagamento REFUNDED e cancela a comissão (antes era ignorado — TKT-099).
        // Nunca revoga assinatura.
        if (kind === 'refund' || kind === 'chargeback') {
          const saleCode = this.extractSaleCode(data);
          if (!saleCode) {
            return { processed: false, reason: `${kind} of credit package without sale code` };
          }
          const refund = await this.paymentsService.refundExternalPayment(saleCode, kind);
          if (!refund.found) {
            return {
              processed: false,
              reason: `refund of credit package "${creditPackage.name}" with no recorded payment`,
            };
          }
          return refund.alreadyRefunded
            ? { processed: false, reason: 'credit purchase already refunded' }
            : {
                processed: true,
                reason: `credit purchase refunded: ${refund.creditsRevoked} credits revoked, ${refund.creditsShortfall} already used`,
              };
        }
        if (kind !== 'paid') {
          return {
            processed: false,
            reason: `ignored ${kind} event for credit package "${creditPackage.name}"`,
          };
        }
        if (!email) {
          throw new BadRequestException(
            'Email do comprador não encontrado no payload',
          );
        }
        this.enrollInMembersArea(email, ctx);
        return this.handleCreditPurchase(payload, data, email, creditPackage, ctx);
      }

      // Isca (Pack 300+) na Cakto: não é plano nem pacote; ganha o bundle do Pack por e-mail (CAKTO_ISCA_OFFER_CODES).
      if (isCaktoIscaOffer(offerCandidates, this.iscaEnv())) {
        return this.handleIscaSale(payload, data, kind, email, ctx);
      }

      return {
        processed: false,
        reason: `no plan/package matched cakto offer candidates=[${offerCandidates.join(', ')}]`,
      };
    }

    // Reembolso / chargeback → revoga na hora. Cancelamento → acesso até fim do período.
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
      if (immediate) {
        // Pagamento da assinatura vira REFUNDED e perde a comissão PENDING (TKT-110).
        const saleCode = this.extractSaleCode(data);
        if (saleCode) {
          await this.paymentsService
            .refundExternalPayment(saleCode, kind)
            .catch((error: unknown) =>
              this.logger.error(
                `Cakto: não consegui marcar a venda ${saleCode} como reembolsada: ${error instanceof Error ? error.message : String(error)}`,
              ),
            );
        }
      }
      return this.paymentsService.revokePerfectpaySubscription(user.id, {
        immediate,
        reason: kind,
        subscriptionCode: this.extractSubscriptionCode(data) ?? undefined,
        provider: 'cakto',
      });
    }

    if (kind !== 'paid') {
      // candy-retencao L04: renovação recusada na Cakto (régua D0/D3/D7). RECOVERY_PP_ENABLED=on liga; nunca lança.
      if (!ctx.replay && this.renewalRecovery && eventType === 'subscription_renewal_refused') {
        await this.renewalRecovery.onRenewalDeclined({
          provider: 'cakto',
          declined: true,
          email,
          subscriptionCode: this.extractSubscriptionCode(data),
        });
      }
      return {
        processed: false,
        reason: `ignored event: ${eventType ?? 'n/a'} (status=${data?.status ?? 'n/a'})`,
      };
    }

    if (!email) {
      throw new BadRequestException('Email do comprador não encontrado no payload');
    }

    this.enrollInMembersArea(email, ctx);
    return this.handlePlanSubscription(payload, data, email, plan, ctx);
  }

  /**
   * Venda da isca na Cakto (14/12/2026). Paga: grava o bundle do Pack (o mesmo da Perfect Pay, 38 gerações) para o
   * e-mail da compra, manda o e-mail de acesso uma vez e matricula na área de membros. Reembolso ou chargeback: tira o
   * que sobra do bundle (revokeForRefund, o mesmo caminho da Perfect Pay). O resto é ignorado.
   */
  private async handleIscaSale(
    payload: any,
    data: any,
    kind: 'paid' | 'refund' | 'chargeback' | 'canceled' | 'ignore',
    email: string | null,
    ctx: SaleContext,
  ): Promise<{ processed: boolean; reason?: string }> {
    if (!this.pendingGrants) {
      this.logger.error('Cakto isca: PendingGrantsService ausente, venda não entregue');
      return { processed: false, reason: 'isca: pending grants service unavailable' };
    }
    const saleCode = this.extractSaleCode(data);

    if (kind === 'refund' || kind === 'chargeback') {
      if (!saleCode) return { processed: false, reason: `isca ${kind} without sale code` };
      const revoked = await this.pendingGrants.revokeForRefund(saleCode, `cakto ${kind}`);
      return { processed: true, reason: `isca ${kind}: ${revoked.grants} grant(s) revoked` };
    }
    if (kind !== 'paid') {
      return { processed: false, reason: `isca: ignored ${kind} event` };
    }
    if (!email) {
      throw new BadRequestException('Email do comprador não encontrado no payload');
    }
    if (!saleCode) {
      throw new BadRequestException('Id da venda (data.id) não encontrado no payload');
    }

    const { created } = await this.pendingGrants.createPending({
      email,
      bundle: perfectpayCourseBundle(this.iscaEnv()),
      source: CAKTO_ISCA_GRANT_SOURCE,
      externalEventId: saleCode,
    });
    this.logger.log(`Cakto isca ${saleCode} para ${email}: bundle do Pack ${created ? 'gravado' : 'já existia'}`);

    if (created && !ctx.replay && this.emailService) {
      const locale = resolveBuyerLocale(
        {
          countries: [data?.customer?.country, data?.customer?.address?.country],
          currencies: [this.extractCurrency(data)],
        },
        'pt',
      );
      const firstName = String(data?.customer?.name ?? '').trim().split(/\s+/)[0] || null;
      await this.emailService
        .sendPendingGrantsEmail(email, firstName, locale)
        .catch((error: unknown) =>
          this.logger.error(
            `Cakto isca: e-mail de acesso para ${email} falhou: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
    }

    this.enrollInMembersArea(email, ctx);
    return { processed: true, reason: created ? 'isca: pack bundle granted' : 'isca: pack bundle already granted' };
  }

  /**
   * Matrícula automática na área de membros da Cakto (CAKTO_MEMBERS_AREA_ID) de toda compradora paga em R$: isca,
   * plano ou pacote. Não espera nem quebra o webhook: erro vira log. No reprocesso (B-01) não chama: a venda ao vivo
   * já matriculou.
   */
  private enrollInMembersArea(email: string, ctx: SaleContext): void {
    const areaId = caktoMembersAreaId(this.iscaEnv());
    if (!areaId || ctx.replay || !this.caktoApi?.isConfigured()) return;
    void this.caktoApi
      .enrollInMembersArea(areaId, [email])
      .then((summary) =>
        this.logger.log(`Cakto Members: ${email} na área ${areaId} ${summary ? JSON.stringify(summary) : ''}`.trim()),
      )
      .catch((error: unknown) =>
        this.logger.error(
          `Cakto Members: matrícula de ${email} falhou: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
  }

  /**
   * Ativa/renova a assinatura mensal BRL do plano comprado via Cakto.
   * Exige conta com o email da compra (idempotente pelo id da venda).
   */
  private async handlePlanSubscription(
    payload: any,
    data: any,
    email: string,
    plan: { id: string; slug: string; name: string },
    ctx: SaleContext,
  ): Promise<{ processed: boolean; reason?: string }> {
    const saleCode = this.extractSaleCode(data);
    if (!saleCode) {
      throw new BadRequestException('Id da venda (data.id) não encontrado no payload');
    }

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, referredByCode: true },
    });

    if (!user) {
      this.logger.warn(
        `Cakto: assinatura do plano "${plan.name}" (venda ${saleCode}) mas nenhuma conta tem o email ${email}. Guardada até a conta existir.`,
      );
      await this.keepForFutureAccount(payload, data, email, saleCode, plan.name, ctx);
      return { processed: false, reason: `no account for email ${email}` };
    }

    return this.paymentsService.activateOrRenewPerfectpaySubscription({
      userId: user.id,
      planId: plan.id,
      saleCode,
      subscriptionCode: this.extractSubscriptionCode(data) ?? undefined,
      amountCents: this.extractAmountCents(data),
      currency: this.extractCurrency(data),
      referredByCode: user.referredByCode ?? undefined,
      provider: 'cakto',
      ...this.originMetadataParam(payload),
    });
  }

  /** R06: `{ metadata: { origin } }` com PAYMENT_ORIGIN_CAPTURE=on e origem no payload; senão vazio (chamada igual à de antes). */
  private originMetadataParam(payload: any): { metadata?: Prisma.InputJsonValue } {
    const metadata = paymentMetadataWithOrigin('cakto', payload, {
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
   * Credita um PACOTE de crédito avulso (one-off) comprado via Cakto.
   *
   * Espelha o fluxo Perfect Pay de pacotes: o comprador precisa ter conta (casada
   * pelo email); sem conta, NÃO credita (apenas loga). Reutiliza
   * `PaymentsService.processCreditPurchase`, que credita em bonus (não expira),
   * registra pagamento/ledger, comissão de afiliado, email de confirmação e
   * evento de compra. Idempotência: `saleCode` (id da order) vira o
   * `externalPaymentId` — a 2ª entrega da mesma venda é ignorada lá dentro.
   */
  private async handleCreditPurchase(
    payload: any,
    data: any,
    email: string,
    creditPackage: { id: string; name: string; credits: number },
    ctx: SaleContext,
  ): Promise<{ processed: boolean; reason?: string }> {
    const saleCode = this.extractSaleCode(data);
    if (!saleCode) {
      throw new BadRequestException(
        'Id da venda (data.id) não encontrado no payload',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { email },
      select: { id: true, referredByCode: true },
    });

    if (!user) {
      this.logger.warn(
        `Cakto: compra do pacote "${creditPackage.name}" (venda ${saleCode}) mas nenhuma conta tem o email ${email}. Guardada até a conta existir.`,
      );
      await this.keepForFutureAccount(payload, data, email, saleCode, creditPackage.name, ctx);
      return { processed: false, reason: `no account for email ${email}` };
    }

    await this.paymentsService.processCreditPurchase(
      user.id,
      creditPackage.id,
      this.extractAmountCents(data),
      saleCode,
      this.extractCurrency(data),
      user.referredByCode ?? undefined,
      'cakto',
      ...this.originMetadataArgs(payload),
    );

    this.logger.log(
      `Cakto credit purchase: +${creditPackage.credits} créditos (${creditPackage.name}) → user ${user.id} (${email})`,
    );

    return { processed: true };
  }

  /**
   * Venda paga sem conta (B-01): guarda para aplicar no cadastro/login com este e-mail e avisa a compradora.
   * Sem país/moeda que decida, o e-mail sai em português na venda em R$ e em inglês na venda internacional (US$).
   */
  private async keepForFutureAccount(
    payload: any,
    data: any,
    email: string,
    saleCode: string,
    productName: string,
    ctx: SaleContext,
  ): Promise<void> {
    if (ctx.replay || !this.noAccountPurchases) return;
    await this.noAccountPurchases.record({
      gateway: 'cakto',
      email,
      saleCode,
      payload,
      webhookLogId: ctx.webhookLogId,
      locale: resolveBuyerLocale(
        {
          countries: [
            data?.customer?.country,
            data?.customer?.address?.country,
            data?.customer?.address?.country_code,
            data?.address?.country,
          ],
          currencies: [data?.currency, data?.baseCurrency],
        },
        this.extractCurrency(data) === 'BRL' ? 'pt' : 'en',
      ),
      productName,
      codeCandidates: this.extractOfferCandidates(data),
    });
  }

  // ────────────────────────────────────────────────────────────
  // Helpers
  // ────────────────────────────────────────────────────────────

  private verifySecret(
    payload: any,
    headers?: Record<string, string>,
    querySecret?: string,
  ): void {
    // Segredo da conta principal + os de outras contas da Cakto (troca de titular, outra
    // marca), separados por vírgula em CAKTO_WEBHOOK_EXTRA_SECRETS. O principal fica
    // inteiro, sem dividir por vírgula, para nunca quebrar o segredo que já está no ar.
    const expectedSecrets = [
      this.configService.get<string>('CAKTO_WEBHOOK_SECRET')?.trim(),
      ...(this.configService.get<string>('CAKTO_WEBHOOK_EXTRA_SECRETS') ?? '').split(',').map((v) => v.trim()),
    ].filter((v): v is string => typeof v === 'string' && v.length > 0);

    if (expectedSecrets.length === 0) {
      // Sem segredo configurado o webhook ficava ABERTO (TKT-101). Falha fechado;
      // só em desenvolvimento, com CAKTO_WEBHOOK_ALLOW_UNAUTHENTICATED=true, passa.
      if (
        this.configService.get<string>('CAKTO_WEBHOOK_ALLOW_UNAUTHENTICATED') ===
        'true'
      ) {
        this.logger.warn(
          'CAKTO_WEBHOOK_SECRET not configured — secret check skipped (CAKTO_WEBHOOK_ALLOW_UNAUTHENTICATED=true)',
        );
        return;
      }
      this.logger.error(
        'CAKTO_WEBHOOK_SECRET não configurado — webhook recusado (configure o segredo da Cakto no servidor)',
      );
      throw new UnauthorizedException('Cakto webhook secret not configured');
    }

    const received =
      (typeof payload?.secret === 'string' ? payload.secret : null) ??
      (typeof payload?.data?.secret === 'string' ? payload.data.secret : null) ??
      querySecret ??
      headers?.['x-cakto-signature'] ??
      headers?.['x-cakto-secret'] ??
      null;

    if (!received) {
      throw new UnauthorizedException('Missing Cakto secret');
    }

    const a = Buffer.from(received);
    const valid = expectedSecrets.some((secret) => {
      const b = Buffer.from(secret);
      return a.length === b.length && timingSafeEqual(a, b);
    });
    if (!valid) {
      throw new UnauthorizedException('Invalid Cakto secret');
    }
  }

  /** Objeto da venda: pode vir em `data` ou na raiz do payload. */
  private extractData(payload: any): any {
    if (payload?.data && typeof payload.data === 'object') return payload.data;
    return payload ?? {};
  }

  private extractEventType(payload: any, data: any): string | null {
    const ev = payload?.event ?? payload?.type ?? payload?.event_type ?? null;
    if (typeof ev === 'string' && ev.trim()) return ev.trim().toLowerCase();
    const status = data?.status;
    if (typeof status === 'string' && status.trim()) {
      return `status.${status.trim().toLowerCase()}`;
    }
    return null;
  }

  /** Idempotência: cada venda+evento vira um id único. */
  private extractEventId(payload: any, data: any): string | null {
    const id = data?.id ?? data?.refId ?? null;
    const ev = payload?.event ?? data?.status ?? 'na';
    if (id) return `cakto-${id}-${ev}`;
    return null;
  }

  /**
   * Candidatos ao offer code da Cakto (casa com Plan.caktoOfferCode). Coleta de
   * `offer.id`/`offer`, campos soltos, e o short-code embutido no checkoutUrl
   * (`pay.cakto.com.br/<offer>` ou `<offer>_<checkoutId>`).
   * Order bump é um pedido próprio aberto no checkout de OUTRA oferta: nele o link não conta, senão um bump
   * de créditos no checkout de um plano ativaria o plano de novo.
   */
  private extractOfferCandidates(data: any): string[] {
    const raw: unknown[] = [
      data?.offer?.id,
      typeof data?.offer === 'string' ? data.offer : null,
      data?.offer_id,
      data?.offerId,
      data?.offer?.short_id,
    ];

    const isOrderBump = String(data?.offer_type ?? '').trim().toLowerCase() === 'orderbump';
    const urlFields: unknown[] = isOrderBump
      ? []
      : [data?.checkoutUrl, data?.checkout_url, data?.url, data?.offer?.checkoutUrl];
    for (const u of urlFields) {
      if (typeof u === 'string' && u.length > 0) {
        const lastSeg = u.split(/[?#]/)[0].replace(/\/+$/, '').split('/').pop();
        if (lastSeg) {
          raw.push(lastSeg);
          // `pay.cakto.com.br/<offer>_<checkoutId>` → o offer é antes do "_".
          const beforeUnderscore = lastSeg.split('_')[0];
          if (beforeUnderscore && beforeUnderscore !== lastSeg) {
            raw.push(beforeUnderscore);
          }
        }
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

  /**
   * Classifica o evento em uma ação:
   *  - 'paid'       → compra aprovada / assinatura criada ou renovada.
   *  - 'refund'     → reembolso: revoga imediatamente.
   *  - 'chargeback' → disputa/chargeback: revoga imediatamente.
   *  - 'canceled'   → assinatura cancelada: acesso até fim do período.
   *  - 'ignore'     → demais (pix/boleto gerado, renovação recusada c/ retry, etc).
   */
  private classifyEvent(
    payload: any,
    data: any,
  ): 'paid' | 'refund' | 'chargeback' | 'canceled' | 'ignore' {
    const event =
      typeof payload?.event === 'string' ? payload.event.toLowerCase() : '';
    const status =
      typeof data?.status === 'string' ? data.status.toLowerCase() : '';

    if (event === 'chargeback' || /charge.?back|dispute/.test(status)) {
      return 'chargeback';
    }
    if (event === 'refund' || /refund|estorn|reembol|devolv/.test(status)) {
      return 'refund';
    }
    if (event === 'subscription_canceled' || status === 'canceled') {
      return 'canceled';
    }
    // Renovação recusada (subscription_renewal_refused): a Cakto ainda tenta
    // (max_retries). NÃO revoga — se todas falharem, o cron expira após a carência.
    if (
      event === 'purchase_approved' ||
      event === 'subscription_created' ||
      event === 'subscription_renewed' ||
      status === 'paid' ||
      status === 'approved'
    ) {
      return 'paid';
    }
    return 'ignore';
  }

  /**
   * Chave de idempotência por CICLO de cobrança. A Cakto dispara mais de um evento
   * para a MESMA cobrança (ex.: `purchase_approved` + `subscription_created` na
   * assinatura inicial; `purchase_approved` + `subscription_renewed` na renovação).
   * Todos compartilham `subscription.id` + `paid_payments_quantity` (contador da
   * cobrança: 1=inicial, 2=1ª renovação, …), então colapsam numa única ativação;
   * cobranças de meses diferentes têm contador diferente e ativam de novo.
   * Fallback (produto sem nó subscription): id da order.
   */
  private extractSaleCode(data: any): string | null {
    const sub = data?.subscription;
    const subId = sub?.id ?? (typeof sub === 'string' ? sub : null);
    const seq = sub?.paid_payments_quantity ?? sub?.current_period;
    if (subId && seq != null) {
      return `cakto-sub-${String(subId).trim()}-n${seq}`;
    }
    const code = data?.id ?? data?.refId ?? null;
    if (!code) return null;
    const s = String(code).trim();
    return s.length > 0 ? `cakto-${s}` : null;
  }

  /**
   * Código ESTÁVEL da assinatura recorrente na Cakto (não muda entre cobranças).
   * Distingue renovação × troca de plano e revoga a assinatura certa.
   */
  private extractSubscriptionCode(data: any): string | null {
    const code =
      data?.subscription?.id ??
      (typeof data?.subscription === 'string' ? data.subscription : null) ??
      data?.subscription_id ??
      data?.subscriptionId ??
      null;
    if (!code) return null;
    const s = String(code).trim();
    return s.length > 0 ? `cakto-sub-${s}` : null;
  }

  /** Valor pago em centavos (data.amount vem como "34.35" ou número). */
  private extractAmountCents(data: any): number {
    const raw = data?.amount ?? data?.baseAmount ?? data?.price ?? 0;
    const num = typeof raw === 'number' ? raw : parseFloat(String(raw));
    if (!Number.isFinite(num) || num <= 0) return 0;
    return Math.round(num * 100);
  }

  /** Moeda da venda. A Cakto opera em BRL. */
  private extractCurrency(data: any): string {
    const key = data?.currency;
    if (typeof key === 'string' && key.trim().length === 3) {
      return key.trim().toUpperCase();
    }
    return 'BRL';
  }

  private extractEmail(data: any): string | null {
    const candidate =
      data?.customer?.email ??
      data?.buyer?.email ??
      data?.email ??
      null;

    if (!candidate || typeof candidate !== 'string') return null;
    return candidate.trim().toLowerCase();
  }
}
