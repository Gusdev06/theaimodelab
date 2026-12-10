import { Injectable, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  claimPerfectpaySaleForManualGrant,
  recordManualSaleGrant,
  isPpBundleSaleDedupeEnabled,
  type ManualSaleClaim,
} from '../pending-grants/pending-grants.service';
import { PrismaService } from '../prisma/prisma.service';
import { ADMIN_AUDIT_EVENT } from '../analytics/reserved-events';
import {
  CreditTransactionType,
  FreeGenerationType,
  GenerationStatus,
  Prisma,
  SubscriptionStatus,
} from '@prisma/client';
import { PaginationDto } from '../common/dto/pagination.dto';
import { PaginatedResponseDto } from '../common/dto/paginated-response.dto';
import { ListUsersQueryDto } from './dto/list-users-query.dto';
import { ListGenerationsQueryDto } from './dto/list-generations-query.dto';
import { ListUserTransactionsQueryDto } from './dto/list-user-transactions-query.dto';
import { ListUserPaymentsQueryDto } from './dto/list-user-payments-query.dto';
import { buildCreatedAtRange } from './admin-date-filter';
import { ListPromptTemplatesQueryDto } from './dto/list-prompt-templates-query.dto';
import {
  AdminStatsResponseDto,
  FinancialStatsResponseDto,
  UserStatsResponseDto,
} from './dto/admin-stats-response.dto';
import { CreatePromptSectionDto } from './dto/create-prompt-section.dto';
import { UpdatePromptSectionDto } from './dto/update-prompt-section.dto';
import { CreatePromptCategoryDto } from './dto/create-prompt-category.dto';
import { UpdatePromptCategoryDto } from './dto/update-prompt-category.dto';
import { CreatePromptTemplateDto } from './dto/create-prompt-template.dto';
import { UpdatePromptTemplateDto } from './dto/update-prompt-template.dto';
import { ModelsService } from '../models/models.service';
import { UploadsService } from '../uploads/uploads.service';
import { normalizeUtmSource, REFERRAL_MEDIUM, referrerFallbackFields } from '../common/utils/referrer-source';
import { Logger } from '@nestjs/common';
import {
  holdAccountEmail,
  legalHoldDeletionConflict,
  loadLegalHold,
  readHoldAccount,
  scanReportsCitingAccount,
} from '../users/account-erasure.service';

const PROMPT_THUMB_WIDTH = 400;
const PROMPT_THUMB_HEIGHT = 500;
/** Capa de prompt que é vídeo (mp4/webm/mov), com ou sem query/fragmento. */
const PROMPT_VIDEO_COVER = /\.(mp4|webm|mov|m4v)(\?|#|$)/i;
/** Pôster de capa em vídeo: largura 400 e altura até 720 (um 9:16 cabe inteiro, sem corte). */
const PROMPT_VIDEO_THUMB_MAX_HEIGHT = 720;

/**
 * Métricas do painel admin — regras em projects/theaimodelab/admin-metricas-CONTRATO.md.
 *
 * - Pagamento real: COMPLETED e provider perfectpay/cakto/stripe (admin/manual nunca é receita).
 *   `cur` normaliza a moeda para 'USD' | 'BRL'.
 * - Assinatura paga: plano ≠ free, payment_provider perfectpay/cakto/stripe e ≥ 1 pagamento
 *   real ligado. "Ativa" adiciona status ACTIVE (feito em cada query).
 */
const DEFAULT_FX_USD_BRL = 5.4;
const FX_USD_BRL_KEY = 'fx_usd_brl';

const REAL_PAYMENTS_CTE = Prisma.sql`real_payments AS (
  SELECT pay.*,
         CASE WHEN UPPER(pay.currency) = 'USD' THEN 'USD' ELSE 'BRL' END AS cur
  FROM payments pay
  WHERE pay.status = 'COMPLETED'
    AND pay.provider IN ('perfectpay', 'cakto', 'stripe')
)`;

/** Pagamentos reais sem as cópias do webhook duplicado (mesmo provider + external_payment_id). */
const DEDUP_PAYMENTS_CTE = Prisma.sql`hp AS (
  SELECT DISTINCT ON (pay.provider, COALESCE(pay.external_payment_id, pay.id))
         pay.id, pay.user_id, pay.type, pay.amount_cents, pay.subscription_id, pay.provider, pay.created_at,
         CASE WHEN UPPER(pay.currency) = 'USD' THEN 'USD' ELSE 'BRL' END AS cur
  FROM payments pay
  WHERE pay.status = 'COMPLETED'
    AND pay.provider IN ('perfectpay', 'cakto', 'stripe')
  ORDER BY pay.provider, COALESCE(pay.external_payment_id, pay.id), pay.created_at
)`;

/** created_at é timestamp sem fuso gravado em UTC; converte para o relógio de São Paulo. */
const SP_TS = Prisma.raw(`((created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo')`);

export interface BusinessHealthPeriod {
  period: string;
  usdCents: number;
  brlCents: number;
  subsUsdCents: number;
  subsBrlCents: number;
  newSubs: number;
  renewals: number;
  creditSales: number;
  payingCustomers: number;
  signups: number;
  activeGenerators: number;
}

export interface BusinessHealthResponse {
  generatedAt: string;
  timezone: string;
  fxUsdBrl: number;
  days: BusinessHealthPeriod[];
  weeks: BusinessHealthPeriod[];
  months: (BusinessHealthPeriod & {
    churnUsdPct: number | null;
    churnBrlPct: number | null;
    conversionPct: number | null;
  })[];
  renewalsNext30d: { provider: string; currency: 'USD' | 'BRL'; subs: number; totalCents: number }[];
  gateways: {
    provider: string;
    lastWebhookAt: string | null;
    lastPaymentAt: string | null;
    webhooks24h: number;
    errors24h: number;
  }[];
  duplicatePayments7d: number;
}

const PAID_SUBS_CTE = Prisma.sql`paid_subs AS (
  SELECT s.id, s.user_id, s.plan_id, s.status, s.updated_at, s.payment_provider
  FROM subscriptions s
  JOIN plans pl ON pl.id = s.plan_id
  WHERE pl.slug <> 'free'
    AND s.payment_provider IN ('perfectpay', 'cakto', 'stripe')
    AND EXISTS (SELECT 1 FROM real_payments rp WHERE rp.subscription_id = s.id)
)`;

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly modelsService: ModelsService,
    private readonly uploadsService: UploadsService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /**
   * Generates an optimized WebP thumbnail for a prompt template image.
   * Returns null on failure; callers should fall back to the original imageUrl.
   */
  private async generatePromptThumbnail(
    imageUrl: string,
    promptId: string,
  ): Promise<string | null> {
    try {
      // capa em vídeo (cenas e moldes 18+): o pôster é o 1º quadro, na proporção do vídeo. Sem ele a galeria
      // mostrava <img> quebrado e os Reels baixavam o vídeo de cada card só para pintar o 1º quadro.
      if (PROMPT_VIDEO_COVER.test(imageUrl)) {
        return await this.uploadsService.generateVideoThumbnail(
          imageUrl,
          `thumbnails/prompts/${promptId}`,
          'thumb.webp',
          PROMPT_THUMB_WIDTH,
          PROMPT_VIDEO_THUMB_MAX_HEIGHT,
        );
      }
      return await this.uploadsService.generateThumbnailDirect(
        imageUrl,
        `thumbnails/prompts/${promptId}`,
        'thumb.webp',
        PROMPT_THUMB_WIDTH,
        PROMPT_THUMB_HEIGHT,
      );
    } catch (err) {
      this.logger.warn(
        `Failed to generate prompt thumbnail for ${promptId}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /** Models that use the AI Model Lab provider (Google Gemini / Veo) */
  private static readonly THEAIMODELAB_MODEL_PREFIXES = ['gemini-', 'veo-'];

  /** API cost per generation in centavos BRL, keyed by model:resolution */
  private static readonly API_COST_MAP: Record<string, number> = {
    'nano-banana-2:RES_1K': 23,
    'nano-banana-2:RES_2K': 34,
    'nano-banana-2:RES_4K': 51,
    'nano-banana-pro:RES_1K': 51,
    'nano-banana-pro:RES_2K': 51,
    'nano-banana-pro:RES_4K': 68,
    'kling-2.6/motion-control:RES_720P': 17,
    'kling-2.6/motion-control:RES_1080P': 26,
    'gemini-3.1-flash-image-preview:RES_1K': 23,
    'gemini-3.1-flash-image-preview:RES_2K': 34,
    'gemini-3.1-flash-image-preview:RES_4K': 51,
    'gemini-3-pro-image-preview:RES_1K': 51,
    'gemini-3-pro-image-preview:RES_2K': 51,
    'gemini-3-pro-image-preview:RES_4K': 68,
    'veo-3.1-fast-generate-001:RES_720P': 13,
    'veo-3.1-fast-generate-001:RES_1080P': 13,
    'veo-3.1-fast-generate-001:RES_4K': 40,
    'veo-3.1-generate-001:RES_720P': 27,
    'veo-3.1-generate-001:RES_1080P': 27,
    'veo-3.1-generate-001:RES_4K': 53,
  };

  private isTheaimodelabModel(modelUsed: string | null): boolean {
    if (!modelUsed) return false;
    return AdminService.THEAIMODELAB_MODEL_PREFIXES.some((prefix) =>
      modelUsed.startsWith(prefix),
    );
  }

  /** Câmbio USD→BRL de app_settings.fx_usd_brl; ausente/inválido → 5.40. */
  private async getFxUsdBrl(): Promise<number> {
    const row = await this.prisma.appSetting.findUnique({ where: { key: FX_USD_BRL_KEY } });
    const fx = row ? parseFloat(row.value.replace(',', '.')) : NaN;
    return Number.isFinite(fx) && fx > 0 ? fx : DEFAULT_FX_USD_BRL;
  }

  private consolidateBrl(usdCents: number, brlCents: number, fx: number): number {
    return brlCents + Math.round(usdCents * fx);
  }

  /** Soma de pagamentos reais por moeda (desde `since`, ou histórico se null). */
  private async getRealRevenue(since: Date | null): Promise<{ usdCents: number; brlCents: number }> {
    const sinceFilter = since ? Prisma.sql`WHERE created_at >= ${since}` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<{ cur: string; total: bigint }[]>`
      WITH ${REAL_PAYMENTS_CTE}
      SELECT cur, COALESCE(SUM(amount_cents), 0)::bigint AS total
      FROM real_payments
      ${sinceFilter}
      GROUP BY cur
    `;
    let usdCents = 0;
    let brlCents = 0;
    for (const r of rows) {
      if (r.cur === 'USD') usdCents += Number(r.total);
      else brlCents += Number(r.total);
    }
    return { usdCents, brlCents };
  }

  async getStats(): Promise<AdminStatsResponseDto> {
    const [
      totalUsers,
      subsBreakdownRows,
      revenueSplit,
      fxUsdBrl,
      payingCustomersRows,
      totalGenerations,
      pendingCount,
      processingCount,
      completedCount,
      failedCount,
      modelGroups,
    ] = await Promise.all([
      this.prisma.user.count(),
      // Assinaturas ACTIVE por balde: pagas por provider, cortesia (admin) e free.
      this.prisma.$queryRaw<{ bucket: string; count: bigint }[]>`
        WITH ${REAL_PAYMENTS_CTE}, ${PAID_SUBS_CTE}
        SELECT ps.payment_provider AS bucket, COUNT(*)::bigint AS count
        FROM paid_subs ps
        WHERE ps.status = 'ACTIVE'
        GROUP BY ps.payment_provider
        UNION ALL
        SELECT 'courtesy' AS bucket, COUNT(*)::bigint AS count
        FROM subscriptions s
        JOIN plans pl ON pl.id = s.plan_id
        WHERE s.status = 'ACTIVE' AND pl.slug <> 'free' AND s.payment_provider = 'admin'
        UNION ALL
        SELECT 'free' AS bucket, COUNT(*)::bigint AS count
        FROM subscriptions s
        JOIN plans pl ON pl.id = s.plan_id
        WHERE s.status = 'ACTIVE' AND pl.slug = 'free'
      `,
      this.getRealRevenue(null),
      this.getFxUsdBrl(),
      this.prisma.$queryRaw<[{ count: bigint }]>`
        WITH ${REAL_PAYMENTS_CTE}
        SELECT COUNT(DISTINCT user_id)::bigint AS count FROM real_payments
      `,
      this.prisma.generation.count(),
      this.prisma.generation.count({ where: { status: GenerationStatus.PENDING } }),
      this.prisma.generation.count({ where: { status: GenerationStatus.PROCESSING } }),
      this.prisma.generation.count({ where: { status: GenerationStatus.COMPLETED } }),
      this.prisma.generation.count({ where: { status: GenerationStatus.FAILED } }),
      this.prisma.generation.groupBy({
        by: ['modelUsed'],
        _count: { _all: true },
      }),
    ]);

    const subscriptionsBreakdown = { perfectpay: 0, cakto: 0, stripe: 0, courtesy: 0, free: 0 };
    for (const r of subsBreakdownRows) {
      if (r.bucket in subscriptionsBreakdown) {
        subscriptionsBreakdown[r.bucket as keyof typeof subscriptionsBreakdown] += Number(r.count);
      }
    }
    const activeSubscriptions =
      subscriptionsBreakdown.perfectpay + subscriptionsBreakdown.cakto + subscriptionsBreakdown.stripe;
    const revenue = {
      usdCents: revenueSplit.usdCents,
      brlCents: revenueSplit.brlCents,
      consolidatedBrlCents: this.consolidateBrl(revenueSplit.usdCents, revenueSplit.brlCents, fxUsdBrl),
      fxUsdBrl,
    };

    let theaimodelabCount = 0;
    let kieCount = 0;
    let nanoBanana2Count = 0;
    let nanoBananaProCount = 0;
    let klingCount = 0;

    for (const group of modelGroups) {
      const model = group.modelUsed;
      const count = group._count._all;

      if (this.isTheaimodelabModel(model)) {
        theaimodelabCount += count;
      } else {
        kieCount += count;
        if (model === 'nano-banana-2') {
          nanoBanana2Count += count;
        } else if (model === 'nano-banana-pro') {
          nanoBananaProCount += count;
        } else if (model?.startsWith('kling')) {
          klingCount += count;
        }
      }
    }

    return {
      totalUsers,
      activeSubscriptions,
      subscriptionsBreakdown,
      totalRevenueCents: revenue.consolidatedBrlCents,
      revenue,
      payingCustomers: Number(payingCustomersRows[0]?.count ?? 0),
      totalGenerations,
      generationsByStatus: {
        pending: pendingCount,
        processing: processingCount,
        completed: completedCount,
        failed: failedCount,
      },
      generationsByProvider: {
        theaimodelab: theaimodelabCount,
        kie: kieCount,
        kieBreakdown: {
          nanoBanana2: nanoBanana2Count,
          nanoBananaPro: nanoBananaProCount,
          kling: klingCount,
        },
      },
    };
  }

  async getUsers(query: ListUsersQueryDto) {
    const search = query.search?.trim();
    const where = search
      ? {
          OR: [
            { name: { contains: search, mode: 'insensitive' as const } },
            { email: { contains: search, mode: 'insensitive' as const } },
          ],
        }
      : undefined;

    const [users, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: query.skip,
        take: query.limit,
        include: {
          subscriptions: {
            where: { status: SubscriptionStatus.ACTIVE },
            include: { plan: true },
            take: 1,
          },
          creditBalance: true,
        },
      }),
      this.prisma.user.count({ where }),
    ]);

    const data = users.map((user) => ({
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      isActive: user.isActive,
      // Descadastro de marketing (TKT-138): o cockpit tira essa conta dos envios próprios dele.
      marketingOptOut: user.marketingOptOut,
      createdAt: user.createdAt,
      subscription: user.subscriptions[0]
        ? {
            planSlug: user.subscriptions[0].plan.slug,
            planName: user.subscriptions[0].plan.name,
            status: user.subscriptions[0].status,
            // Gateway e fim do período: o cockpit só oferece troca de plano por checkout a quem paga na Perfect Pay
            // (a troca cancela a recorrência antiga sozinha) e só quando os créditos acabam antes da renovação.
            paymentProvider: user.subscriptions[0].paymentProvider ?? null,
            currentPeriodEnd: user.subscriptions[0].currentPeriodEnd,
            cancelAtPeriodEnd: user.subscriptions[0].cancelAtPeriodEnd,
          }
        : null,
      credits: user.creditBalance
        ? {
            planCreditsRemaining: user.creditBalance.planCreditsRemaining,
            bonusCreditsRemaining: user.creditBalance.bonusCreditsRemaining,
          }
        : null,
    }));

    return new PaginatedResponseDto(data, total, query.page, query.limit);
  }

  async getUserById(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: {
        subscriptions: {
          include: { plan: true },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        creditBalance: true,
        freeGenerations: true,
        generations: {
          orderBy: { createdAt: 'desc' },
          take: 10,
          include: {
            outputs: { orderBy: { order: 'asc' as const } },
          },
        },
      },
    });

    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }

    const freeGenerations = Object.values(FreeGenerationType).reduce(
      (acc, t) => ({ ...acc, [t]: 0 }),
      {} as Record<FreeGenerationType, number>,
    );
    for (const fg of user.freeGenerations) {
      freeGenerations[fg.type] = fg.remaining;
    }

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      avatarUrl: user.avatarUrl,
      role: user.role,
      isActive: user.isActive,
      emailVerified: user.emailVerified,
      marketingOptOut: user.marketingOptOut,
      oauthProvider: user.oauthProvider,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      subscription: user.subscriptions[0]
        ? {
            id: user.subscriptions[0].id,
            planSlug: user.subscriptions[0].plan.slug,
            planName: user.subscriptions[0].plan.name,
            status: user.subscriptions[0].status,
            currentPeriodStart: user.subscriptions[0].currentPeriodStart,
            currentPeriodEnd: user.subscriptions[0].currentPeriodEnd,
            cancelAtPeriodEnd: user.subscriptions[0].cancelAtPeriodEnd,
            paymentProvider: user.subscriptions[0].paymentProvider ?? null,
          }
        : null,
      credits: user.creditBalance
        ? {
            planCreditsRemaining: user.creditBalance.planCreditsRemaining,
            bonusCreditsRemaining: user.creditBalance.bonusCreditsRemaining,
            planCreditsUsed: user.creditBalance.planCreditsUsed,
            freeGenerations,
            periodStart: user.creditBalance.periodStart,
            periodEnd: user.creditBalance.periodEnd,
          }
        : null,
      recentGenerations: user.generations.map((gen) => ({
        id: gen.id,
        type: gen.type,
        status: gen.status,
        prompt: gen.prompt,
        resolution: gen.resolution,
        creditsConsumed: gen.creditsConsumed,
        outputs: gen.outputs?.map((o) => ({
          url: o.url,
          thumbnailUrl: o.thumbnailUrl,
          mimeType: o.mimeType,
        })) ?? [],
        createdAt: gen.createdAt,
        completedAt: gen.completedAt,
      })),
    };
  }

  async adjustCredits(
    userId: string,
    amount: number,
    description: string,
    adminId?: string,
  ): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }

    const applied = await this.prisma.$transaction(async (tx) => {
      const balance = await tx.creditBalance.findUnique({
        where: { userId },
      });

      // Delta EFETIVO: remover mais do que o bônus tem zera o bônus, e o extrato
      // registra o que saiu de verdade, não o pedido (TKT-106).
      let delta = amount;
      if (!balance) {
        delta = Math.max(0, amount);
        await tx.creditBalance.create({
          data: {
            userId,
            bonusCreditsRemaining: delta,
            planCreditsRemaining: 0,
            planCreditsUsed: 0,
          },
        });
      } else if (amount > 0) {
        await tx.creditBalance.update({
          where: { userId },
          data: { bonusCreditsRemaining: { increment: amount } },
        });
      } else {
        delta = -Math.min(-amount, balance.bonusCreditsRemaining);
        if (delta < 0) {
          const updated = await tx.creditBalance.updateMany({
            where: { userId, bonusCreditsRemaining: { gte: -delta } },
            data: { bonusCreditsRemaining: { decrement: -delta } },
          });
          if (updated.count === 0) {
            throw new BadRequestException(
              'O saldo mudou durante o ajuste. Tente de novo.',
            );
          }
        }
      }

      if (delta !== 0) {
        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.ADMIN_ADJUSTMENT,
            amount: delta,
            source: 'bonus',
            description,
            metadata: { adminId: adminId ?? null, requested: amount, applied: delta },
          },
        });
      }
      return delta;
    });

    this.logger.log(
      `Admin ${adminId ?? 'desconhecido'} ajustou ${applied} créditos (pedido ${amount}) do usuário ${userId}: ${description}`,
    );
  }

  async adjustFreeGenerations(
    userId: string,
    type: FreeGenerationType,
    amount: number,
    saleCode?: string,
    productCode?: string,
  ): Promise<ManualSaleClaim> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }

    // C3: reforço da isca com o código da venda = dedupe por venda com o webhook (PP_BUNDLE_SALE_DEDUPE=on)
    const dedupe = isPpBundleSaleDedupeEnabled({
      PP_BUNDLE_SALE_DEDUPE: this.config?.get<string>('PP_BUNDLE_SALE_DEDUPE'),
    });
    if (saleCode && dedupe) {
      const claim = await claimPerfectpaySaleForManualGrant(this.prisma, {
        userId,
        email: user.email,
        saleCode,
        productCode: productCode ?? null,
      });
      if (claim !== 'apply') return claim;
      // o PATCH é absoluto: só a diferença entra na marca da venda (é o que o reembolso retira)
      const before = await this.prisma.userFreeGeneration.findUnique({
        where: { userId_type: { userId, type } },
        select: { remaining: true },
      });
      await this.prisma.userFreeGeneration.upsert({
        where: { userId_type: { userId, type } },
        create: { userId, type, remaining: amount },
        update: { remaining: amount },
      });
      await recordManualSaleGrant(this.prisma, {
        userId,
        saleCode,
        type,
        added: Math.max(0, amount - (before?.remaining ?? 0)),
      });
      return 'apply';
    }

    await this.prisma.userFreeGeneration.upsert({
      where: { userId_type: { userId, type } },
      create: { userId, type, remaining: amount },
      update: { remaining: amount },
    });
    return 'apply';
  }

  async changeUserPlan(userId: string, planSlug: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }

    const plan = await this.prisma.plan.findUnique({ where: { slug: planSlug } });
    if (!plan) {
      throw new NotFoundException(`Plano "${planSlug}" não encontrado`);
    }
    if (!plan.isActive) {
      throw new BadRequestException(`Plano "${planSlug}" não está ativo`);
    }

    const now = new Date();
    const periodEnd = new Date(now);
    periodEnd.setMonth(periodEnd.getMonth() + 1);

    await this.prisma.$transaction(async (tx) => {
      // Cancel existing active subscription
      await tx.subscription.updateMany({
        where: {
          userId,
          status: { in: [SubscriptionStatus.ACTIVE, SubscriptionStatus.PAST_DUE, SubscriptionStatus.TRIALING] },
        },
        data: { status: SubscriptionStatus.CANCELED },
      });

      // Create new subscription
      await tx.subscription.create({
        data: {
          userId,
          planId: plan.id,
          status: SubscriptionStatus.ACTIVE,
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          paymentProvider: 'admin',
        },
      });

      // Reset credits to new plan's allocation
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

      // Log the transaction
      await tx.creditTransaction.create({
        data: {
          userId,
          type: CreditTransactionType.ADMIN_ADJUSTMENT,
          amount: plan.creditsPerMonth,
          source: 'plan',
          description: `Admin: plano alterado para ${plan.name}`,
        },
      });
    });
  }

  async getGenerations(query: ListGenerationsQueryDto) {
    const where: Prisma.GenerationWhereInput = {};
    if (query.type) where.type = query.type;
    if (query.status) where.status = query.status;
    if (query.model) where.modelUsed = query.model;
    if (query.errorCode) where.errorCode = query.errorCode;
    const createdAt = buildCreatedAtRange(query.from, query.to);
    if (createdAt) where.createdAt = createdAt;
    const search = query.search?.trim();
    if (search) {
      where.user = {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
        ],
      };
    }

    const [generations, total] = await Promise.all([
      this.prisma.generation.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: query.skip,
        take: query.limit,
        include: {
          user: { select: { id: true, email: true, name: true } },
          outputs: { orderBy: { order: 'asc' as const } },
        },
      }),
      this.prisma.generation.count({ where }),
    ]);

    const data = generations.map((gen) => ({
      id: gen.id,
      user: gen.user,
      type: gen.type,
      status: gen.status,
      prompt: gen.prompt,
      resolution: gen.resolution,
      durationSeconds: gen.durationSeconds,
      hasAudio: gen.hasAudio,
      modelUsed: gen.modelUsed,
      creditsConsumed: gen.creditsConsumed,
      outputUrls: gen.outputs?.map((o) => o.url) ?? [],
      errorMessage: gen.errorMessage,
      errorCode: gen.errorCode,
      processingTimeMs: gen.processingTimeMs,
      createdAt: gen.createdAt,
      completedAt: gen.completedAt,
    }));

    return new PaginatedResponseDto(data, total, query.page, query.limit);
  }

  /**
   * Extrato de créditos de um usuário (mais novo primeiro), com filtro de tipo e período e o resumo do
   * período filtrado inteiro (não só da página): `spent` = soma das saídas, `received` = soma das entradas.
   */
  async getUserTransactions(userId: string, query: ListUserTransactionsQueryDto) {
    await this.assertUserExists(userId);

    const where: Prisma.CreditTransactionWhereInput = { userId };
    if (query.type) where.type = query.type;
    const createdAt = buildCreatedAtRange(query.startDate, query.endDate);
    if (createdAt) where.createdAt = createdAt;

    const [transactions, total, debits, credits] = await Promise.all([
      this.prisma.creditTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: query.skip,
        take: query.limit,
        select: {
          id: true,
          type: true,
          amount: true,
          source: true,
          description: true,
          generationId: true,
          paymentId: true,
          metadata: true,
          createdAt: true,
        },
      }),
      this.prisma.creditTransaction.count({ where }),
      this.prisma.creditTransaction.aggregate({
        where: { AND: [where, { amount: { lt: 0 } }] },
        _sum: { amount: true },
      }),
      this.prisma.creditTransaction.aggregate({
        where: { AND: [where, { amount: { gt: 0 } }] },
        _sum: { amount: true },
      }),
    ]);

    const spent = Math.abs(debits._sum.amount ?? 0);
    const received = credits._sum.amount ?? 0;
    const page = new PaginatedResponseDto(transactions, total, query.page, query.limit);
    return { ...page, summary: { spent, received, net: received - spent } };
  }

  /** Pagamentos de um usuário (mais novo primeiro), com o pacote/assinatura ligados quando houver. */
  async getUserPayments(userId: string, query: ListUserPaymentsQueryDto) {
    await this.assertUserExists(userId);

    const where: Prisma.PaymentWhereInput = { userId };
    if (query.status) where.status = query.status;

    const [payments, total] = await Promise.all([
      this.prisma.payment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: query.skip,
        take: query.limit,
        select: {
          id: true,
          type: true,
          provider: true,
          status: true,
          amountCents: true,
          currency: true,
          externalPaymentId: true,
          externalInvoiceId: true,
          subscriptionId: true,
          creditPackageId: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.payment.count({ where }),
    ]);

    return new PaginatedResponseDto(payments, total, query.page, query.limit);
  }

  /** Câmbio USD→BRL em uso pelas estatísticas (`source: 'default'` quando ainda não foi salvo). */
  async getFxSetting(): Promise<{ fxUsdBrl: number; source: 'app_settings' | 'default'; updatedAt: Date | null }> {
    const row = await this.prisma.appSetting.findUnique({ where: { key: FX_USD_BRL_KEY } });
    const stored = row ? parseFloat(row.value.replace(',', '.')) : NaN;
    if (row && Number.isFinite(stored) && stored > 0) {
      return { fxUsdBrl: stored, source: 'app_settings', updatedAt: row.updatedAt };
    }
    return { fxUsdBrl: DEFAULT_FX_USD_BRL, source: 'default', updatedAt: null };
  }

  /**
   * Grava o câmbio USD→BRL. As estatísticas leem `app_settings` a cada chamada (não há cache dessa chave),
   * então o valor novo vale a partir da próxima requisição.
   */
  async updateFxSetting(fxUsdBrl: number) {
    if (!Number.isFinite(fxUsdBrl) || fxUsdBrl <= 0 || fxUsdBrl >= 100) {
      throw new BadRequestException('Câmbio deve ser maior que 0 e menor que 100');
    }
    const value = String(fxUsdBrl);
    const row = await this.prisma.appSetting.upsert({
      where: { key: FX_USD_BRL_KEY },
      create: { key: FX_USD_BRL_KEY, value },
      update: { value },
    });
    return { fxUsdBrl, source: 'app_settings' as const, updatedAt: row.updatedAt };
  }

  private async assertUserExists(userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }
  }

  /** Lista os modelos distintos já usados em gerações (para filtros do admin). */
  async getGenerationModels(): Promise<string[]> {
    const rows = await this.prisma.generation.findMany({
      distinct: ['modelUsed'],
      select: { modelUsed: true },
      orderBy: { modelUsed: 'asc' },
    });
    return rows
      .map((r) => r.modelUsed)
      .filter((m): m is string => !!m && m.trim().length > 0);
  }

  /**
   * Descadastro de marketing pedido pela própria pessoa no suporte (cockpit): mesmo efeito do link do rodapé
   * (EmailPreferencesService.unsubscribe), sem o token HMAC, porque quem chama é o admin. Idempotente; e-mail
   * sem conta devolve count 0 (o cockpit guarda a supressão do lado dele).
   */
  async setMarketingOptOut(email: string, optOut: boolean): Promise<{ count: number }> {
    const normalized = email.trim().toLowerCase();
    const res = await this.prisma.user.updateMany({
      where: { email: { equals: normalized, mode: 'insensitive' } },
      data: { marketingOptOut: optOut },
    });
    this.logger.log(`Marketing opt-out=${optOut} pelo admin: ${res.count} conta(s)`);
    return { count: res.count };
  }

  async toggleUserStatus(userId: string, isActive: boolean): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: { isActive },
      });

      // Revoke all refresh tokens when deactivating
      if (!isActive) {
        await tx.refreshToken.updateMany({
          where: { userId, revoked: false },
          data: { revoked: true },
        });
      }
    });
  }

  /**
   * A exclusão definitiva leva pagamentos e saldo em cascata: antes dela fica na trilha do admin o resumo (quantidade e
   * total por moeda, saldo de créditos), sem dado pessoal (TKT-051). Falha aqui só vai para o log.
   */
  private async recordFinancialSnapshot(userId: string): Promise<void> {
    try {
      const [payments, credits] = await Promise.all([
        this.prisma.payment.groupBy({
          by: ['currency', 'status'],
          where: { userId },
          _count: { _all: true },
          _sum: { amountCents: true },
        }),
        this.prisma.creditBalance.findUnique({
          where: { userId },
          select: { planCreditsRemaining: true, bonusCreditsRemaining: true },
        }),
      ]);
      await this.prisma.analyticsEvent.create({
        data: {
          eventName: ADMIN_AUDIT_EVENT,
          action: 'user_delete_snapshot',
          payload: {
            targetId: userId,
            payments: payments.map((group) => ({
              currency: group.currency,
              status: group.status,
              count: group._count._all,
              totalCents: group._sum.amountCents ?? 0,
            })),
            planCredits: credits?.planCreditsRemaining ?? 0,
            bonusCredits: credits?.bonusCreditsRemaining ?? 0,
          },
        },
      });
    } catch (error) {
      this.logger.error(
        `deleteUser: resumo financeiro da conta ${userId} não gravado: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async deleteUser(userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }
    if (user.role === 'ADMIN') {
      throw new BadRequestException('Não é possível excluir um administrador');
    }

    // A exclusão definitiva apaga em cascata gerações, posts, avatares e entradas: com guarda legal (denúncia ou
    // bloqueio por menor) isso destruiria a evidência. Mesma regra da exclusão LGPD: denúncias lidas fora da
    // transação e conferidas de novo dentro dela, junto com o delete (ninguém denuncia no meio sem ser visto).
    const email = holdAccountEmail(user);
    const reportScan = await scanReportsCitingAccount(
      this.prisma,
      await readHoldAccount(this.prisma, user.id, email),
    );
    await this.recordFinancialSnapshot(user.id);
    await this.prisma.$transaction(
      async (tx) => {
        const hold = await loadLegalHold(tx, {
          account: await readHoldAccount(tx, user.id, email),
          scan: reportScan,
          now: new Date(),
          ignoreSafetyEvents: false,
        });
        if (hold.active) {
          this.logger.warn(
            `deleteUser: exclusão definitiva da conta ${user.id} recusada (guarda legal: ${hold.kinds.join(', ')}; ` +
              `denúncias: ${hold.reportIds.join(', ') || 'nenhuma'})`,
          );
          throw legalHoldDeletionConflict(hold);
        }
        await tx.user.delete({ where: { id: userId } });
      },
      { maxWait: 10_000, timeout: 30_000 },
    );
  }

  async getProviderStats() {
    const [totalByProvider, completedByProvider, failedByProvider] = await Promise.all([
      this.prisma.generation.groupBy({
        by: ['modelUsed'],
        _count: { _all: true },
        _sum: { creditsConsumed: true },
      }),
      this.prisma.generation.groupBy({
        by: ['modelUsed'],
        where: { status: GenerationStatus.COMPLETED },
        _count: { _all: true },
      }),
      this.prisma.generation.groupBy({
        by: ['modelUsed'],
        where: { status: GenerationStatus.FAILED },
        _count: { _all: true },
      }),
    ]);

    const completedMap = new Map(
      completedByProvider.map((r) => [r.modelUsed, r._count._all]),
    );
    const failedMap = new Map(
      failedByProvider.map((r) => [r.modelUsed, r._count._all]),
    );

    const providers = totalByProvider.map((r) => ({
      provider: r.modelUsed ?? 'unknown',
      total: r._count._all,
      completed: completedMap.get(r.modelUsed) ?? 0,
      failed: failedMap.get(r.modelUsed) ?? 0,
      creditsConsumed: r._sum.creditsConsumed ?? 0,
    }));

    return { providers };
  }

  async getUserGenerations(userId: string, pagination: PaginationDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }

    const where = { userId };

    const [generations, total] = await Promise.all([
      this.prisma.generation.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
        include: {
          outputs: { orderBy: { order: 'asc' as const } },
        },
      }),
      this.prisma.generation.count({ where }),
    ]);

    const data = generations.map((gen) => ({
      id: gen.id,
      type: gen.type,
      status: gen.status,
      prompt: gen.prompt,
      negativePrompt: gen.negativePrompt,
      resolution: gen.resolution,
      durationSeconds: gen.durationSeconds,
      hasAudio: gen.hasAudio,
      modelUsed: gen.modelUsed,
      creditsConsumed: gen.creditsConsumed,
      outputs: gen.outputs.map((o) => ({
        id: o.id,
        url: o.url,
        thumbnailUrl: o.thumbnailUrl,
        mimeType: o.mimeType,
      })),
      inputImages: [],
      isFavorited: gen.isFavorited,
      isDeleted: gen.isDeleted,
      errorMessage: gen.errorMessage,
      processingTimeMs: gen.processingTimeMs,
      createdAt: gen.createdAt,
      completedAt: gen.completedAt,
    }));

    return new PaginatedResponseDto(data, total, pagination.page, pagination.limit);
  }

  // ============================================
  // DASHBOARD STATS ENDPOINTS
  // ============================================

  /**
   * Atribuição de cadastros: agrega os usuários criados no período pelos UTMs
   * gravados no momento do cadastro (utm_campaign = campanha, utm_content =
   * criativo, no padrão Meta "nome|id") e cruza com quem já pagou (qualquer
   * payment COMPLETED) para dar conversão por origem. Chave vazia = cadastro
   * orgânico/direto (sem UTM capturado).
   *
   * TKT-374: a fonte é a EFETIVA = utm_source normalizado (sem o sufixo "jLj…"
   * da UTMify, minúsculo) ou, sem ele, a rede derivada do referrer gravado
   * (medium "referral"). Vale para o histórico sem UPDATE no banco: o que está
   * gravado continua intacto e o recent devolve o cru e o efetivo lado a lado.
   */
  async getAttributionStats(days: number) {
    const since = new Date();
    since.setDate(since.getDate() - days);

    const users = await this.prisma.user.findMany({
      where: { createdAt: { gte: since } },
      select: {
        id: true,
        email: true,
        name: true,
        createdAt: true,
        utmSource: true,
        utmMedium: true,
        utmCampaign: true,
        utmContent: true,
        utmTerm: true,
        referrer: true,
        fbclid: true,
        gclid: true,
        landingPage: true,
        payments: {
          where: { status: 'COMPLETED' },
          select: { id: true },
          take: 1,
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const rows = users.map((u) => {
      const utmSource = normalizeUtmSource(u.utmSource);
      // Mesma regra do cadastro: click id (fbclid/gclid) ou src/utm na landing seguram a derivação.
      const referrerSource =
        referrerFallbackFields({
          utmSource,
          utmMedium: u.utmMedium,
          fbclid: u.fbclid,
          gclid: u.gclid,
          referrer: u.referrer,
          landingPage: u.landingPage,
        }).utmSource ?? null;
      return {
        id: u.id,
        email: u.email,
        name: u.name,
        createdAt: u.createdAt,
        utmSource: u.utmSource,
        utmMedium: u.utmMedium,
        utmCampaign: u.utmCampaign,
        utmContent: u.utmContent,
        utmTerm: u.utmTerm,
        paid: u.payments.length > 0,
        effectiveSource: utmSource ?? referrerSource,
        effectiveMedium: u.utmMedium || (referrerSource ? REFERRAL_MEDIUM : null),
        sourceFromReferrer: referrerSource !== null,
      };
    });

    const aggregate = (pick: (r: (typeof rows)[number]) => string | null) => {
      const map = new Map<string, { key: string; signups: number; paid: number }>();
      for (const r of rows) {
        const key = pick(r) ?? '';
        const bucket = map.get(key) ?? { key, signups: 0, paid: 0 };
        bucket.signups += 1;
        if (r.paid) bucket.paid += 1;
        map.set(key, bucket);
      }
      return [...map.values()].sort((a, b) => b.signups - a.signups);
    };

    return {
      days,
      totalSignups: rows.length,
      withAttribution: rows.filter((r) => r.effectiveSource || r.utmCampaign).length,
      withReferrerSource: rows.filter((r) => r.sourceFromReferrer).length,
      paidTotal: rows.filter((r) => r.paid).length,
      byCampaign: aggregate((r) => r.utmCampaign),
      byContent: aggregate((r) => r.utmContent),
      bySource: aggregate((r) => r.effectiveSource),
      byMedium: aggregate((r) => r.effectiveMedium),
      // TKT-374: só os cadastros com medium efetivo "referral" (origem tirada do referrer). O cockpit usa para tirar o
      // orgânico de facebook.com/google.com do canal pago (CAC). Linhas sem referral ficam de fora, nada de bucket vazio.
      bySourceReferral: aggregate((r) => r.effectiveMedium === REFERRAL_MEDIUM ? r.effectiveSource : null).filter((b) => b.key !== ''),
      recent: rows.slice(0, 100),
    };
  }

  async getFinancialStats(days: number): Promise<FinancialStatsResponseDto> {
    const since = new Date();
    since.setDate(since.getDate() - days);

    const [
      fxUsdBrl,
      mrrRows,
      dailyRevenue,
      revenueByPlan,
      boostSales,
      revenueSplit,
      payingPeriodRows,
      apiCostRows,
    ] = await Promise.all([
      this.getFxUsdBrl(),

      // MRR: último pagamento real de cada assinatura paga ativa, por moeda.
      // Anual (billing_interval='year') entra ÷ 12, trimestral ÷ 3, 28 dias × 13/12 (13 cobranças/ano). Recorrente = só quem tem ≥ 2 pagamentos reais.
      this.prisma.$queryRaw<
        { cur: string; subs: bigint; mrr: bigint; subs_rec: bigint; mrr_rec: bigint }[]
      >`
        WITH ${REAL_PAYMENTS_CTE}, ${PAID_SUBS_CTE},
        active_mrr AS (
          SELECT ps.id,
                 last.cur,
                 CASE WHEN pl.billing_interval = 'year'
                      THEN last.amount_cents::numeric / 12
                      WHEN pl.billing_interval = 'quarter'
                      THEN last.amount_cents::numeric / 3
                      WHEN pl.billing_interval = '28d'
                      THEN last.amount_cents::numeric * 13 / 12
                      ELSE last.amount_cents::numeric END AS monthly_cents,
                 (SELECT COUNT(*) FROM real_payments rp WHERE rp.subscription_id = ps.id) AS pay_count
          FROM paid_subs ps
          JOIN plans pl ON pl.id = ps.plan_id
          JOIN LATERAL (
            SELECT rp.amount_cents, rp.cur
            FROM real_payments rp
            WHERE rp.subscription_id = ps.id
            ORDER BY rp.created_at DESC, rp.id DESC
            LIMIT 1
          ) last ON TRUE
          WHERE ps.status = 'ACTIVE'
        )
        SELECT cur,
               COUNT(*)::bigint AS subs,
               ROUND(COALESCE(SUM(monthly_cents), 0))::bigint AS mrr,
               COUNT(*) FILTER (WHERE pay_count >= 2)::bigint AS subs_rec,
               ROUND(COALESCE(SUM(monthly_cents) FILTER (WHERE pay_count >= 2), 0))::bigint AS mrr_rec
        FROM active_mrr
        GROUP BY cur
      `,

      // Receita diária real no período, por moeda
      this.prisma.$queryRaw<{ date: Date; usd_cents: bigint; brl_cents: bigint }[]>`
        WITH ${REAL_PAYMENTS_CTE}
        SELECT DATE_TRUNC('day', created_at)::date AS date,
               COALESCE(SUM(amount_cents) FILTER (WHERE cur = 'USD'), 0)::bigint AS usd_cents,
               COALESCE(SUM(amount_cents) FILTER (WHERE cur = 'BRL'), 0)::bigint AS brl_cents
        FROM real_payments
        WHERE created_at >= ${since}
        GROUP BY DATE_TRUNC('day', created_at)::date
        ORDER BY date ASC
      `,

      // Receita por plano e moeda (pagamentos reais de assinatura)
      this.prisma.$queryRaw<
        { plan_name: string; plan_slug: string; cur: string; revenue_cents: bigint; payment_count: bigint }[]
      >`
        WITH ${REAL_PAYMENTS_CTE}
        SELECT pl.name AS plan_name,
               pl.slug AS plan_slug,
               rp.cur,
               COALESCE(SUM(rp.amount_cents), 0)::bigint AS revenue_cents,
               COUNT(rp.id)::bigint AS payment_count
        FROM real_payments rp
        JOIN subscriptions sub ON sub.id = rp.subscription_id
        JOIN plans pl ON pl.id = sub.plan_id
        WHERE rp.type = 'SUBSCRIPTION'
          AND rp.created_at >= ${since}
        GROUP BY pl.slug, pl.name, rp.cur
        ORDER BY revenue_cents DESC
      `,

      // Boosts (pacotes de crédito) por moeda; priceCents = ticket médio pago
      this.prisma.$queryRaw<
        { name: string; credits: number; cur: string; sold_count: bigint; total_revenue_cents: bigint }[]
      >`
        WITH ${REAL_PAYMENTS_CTE}
        SELECT cp.name,
               cp.credits,
               rp.cur,
               COUNT(rp.id)::bigint AS sold_count,
               COALESCE(SUM(rp.amount_cents), 0)::bigint AS total_revenue_cents
        FROM real_payments rp
        JOIN credit_packages cp ON cp.id = rp.credit_package_id
        WHERE rp.type = 'CREDIT_PURCHASE'
          AND rp.created_at >= ${since}
        GROUP BY cp.id, cp.name, cp.credits, rp.cur
        ORDER BY total_revenue_cents DESC
      `,

      // Receita real no período, por moeda
      this.getRealRevenue(since),

      // Clientes que pagaram no período (base do ARPPU)
      this.prisma.$queryRaw<[{ count: bigint }]>`
        WITH ${REAL_PAYMENTS_CTE}
        SELECT COUNT(DISTINCT user_id)::bigint AS count
        FROM real_payments
        WHERE created_at >= ${since}
      `,

      // API cost estimation: group completed generations by model+resolution
      this.prisma.$queryRaw<
        { model_used: string; resolution: string; gen_count: number }[]
      >`
        SELECT model_used,
               resolution::text AS resolution,
               COUNT(*)::int AS gen_count
        FROM generations
        WHERE status = 'COMPLETED'
          AND created_at >= ${since}
        GROUP BY model_used, resolution
      `,
    ]);

    const toCurrency = (cur: string): 'USD' | 'BRL' => (cur === 'USD' ? 'USD' : 'BRL');

    const contracted = { usdCents: 0, brlCents: 0, consolidatedBrlCents: 0, subsUsd: 0, subsBrl: 0 };
    const recurring = { usdCents: 0, brlCents: 0, consolidatedBrlCents: 0, subsUsd: 0, subsBrl: 0 };
    for (const r of mrrRows) {
      if (r.cur === 'USD') {
        contracted.usdCents += Number(r.mrr);
        contracted.subsUsd += Number(r.subs);
        recurring.usdCents += Number(r.mrr_rec);
        recurring.subsUsd += Number(r.subs_rec);
      } else {
        contracted.brlCents += Number(r.mrr);
        contracted.subsBrl += Number(r.subs);
        recurring.brlCents += Number(r.mrr_rec);
        recurring.subsBrl += Number(r.subs_rec);
      }
    }
    contracted.consolidatedBrlCents = this.consolidateBrl(contracted.usdCents, contracted.brlCents, fxUsdBrl);
    recurring.consolidatedBrlCents = this.consolidateBrl(recurring.usdCents, recurring.brlCents, fxUsdBrl);

    const revenue = {
      usdCents: revenueSplit.usdCents,
      brlCents: revenueSplit.brlCents,
      consolidatedBrlCents: this.consolidateBrl(revenueSplit.usdCents, revenueSplit.brlCents, fxUsdBrl),
    };
    const totalRevenueCents = revenue.consolidatedBrlCents;
    const payingCustomersPeriod = Number(payingPeriodRows[0]?.count ?? 0);

    // Calculate total API cost from the cost map
    let totalApiCostCents = 0;
    for (const row of apiCostRows) {
      const key = `${row.model_used}:${row.resolution}`;
      const unitCost = AdminService.API_COST_MAP[key] ?? 0;
      totalApiCostCents += unitCost * row.gen_count;
    }

    const arpuCents =
      payingCustomersPeriod > 0 ? Math.round(totalRevenueCents / payingCustomersPeriod) : 0;
    const marginPercent =
      totalRevenueCents > 0
        ? Math.round(((totalRevenueCents - totalApiCostCents) / totalRevenueCents) * 10000) / 100
        : 0;

    return {
      fxUsdBrl,
      mrrCents: contracted.consolidatedBrlCents,
      mrr: { contracted, recurring },
      totalRevenueCents,
      revenue,
      dailyRevenue: dailyRevenue.map((r) => {
        const usdCents = Number(r.usd_cents);
        const brlCents = Number(r.brl_cents);
        return {
          date: String(r.date),
          usdCents,
          brlCents,
          revenueCents: this.consolidateBrl(usdCents, brlCents, fxUsdBrl),
        };
      }),
      revenueByPlan: revenueByPlan.map((r) => ({
        planName: r.plan_name,
        planSlug: r.plan_slug,
        currency: toCurrency(r.cur),
        revenueCents: Number(r.revenue_cents),
        paymentCount: Number(r.payment_count),
      })),
      boostSales: boostSales.map((r) => {
        const soldCount = Number(r.sold_count);
        const totalRevenue = Number(r.total_revenue_cents);
        return {
          name: r.name,
          credits: r.credits,
          currency: toCurrency(r.cur),
          priceCents: soldCount > 0 ? Math.round(totalRevenue / soldCount) : 0,
          soldCount,
          totalRevenueCents: totalRevenue,
        };
      }),
      arpuCents,
      payingCustomersPeriod,
      totalApiCostCents,
      marginPercent,
    };
  }

  async getUserStats(days: number): Promise<UserStatsResponseDto> {
    const since = new Date();
    since.setDate(since.getDate() - days);

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStart = new Date(todayStart);
    weekStart.setDate(weekStart.getDate() - 7);
    const monthStart = new Date(todayStart);
    monthStart.setMonth(monthStart.getMonth() - 1);

    const [
      newUsersToday,
      newUsersWeek,
      newUsersMonth,
      dailyNewUsers,
      planDistribution,
      paidSubsRows,
      payingCustomersRows,
      topConsumers,
      inactiveResult,
      totalUsers,
    ] = await Promise.all([
      // New users today
      this.prisma.user.count({ where: { createdAt: { gte: todayStart } } }),

      // New users this week
      this.prisma.user.count({ where: { createdAt: { gte: weekStart } } }),

      // New users this month
      this.prisma.user.count({ where: { createdAt: { gte: monthStart } } }),

      // Daily new users in period
      this.prisma.$queryRaw<{ date: string; count: number }[]>`
        SELECT DATE_TRUNC('day', created_at)::date AS date,
               COUNT(*)::int AS count
        FROM users
        WHERE created_at >= ${since}
        GROUP BY DATE_TRUNC('day', created_at)::date
        ORDER BY date ASC
      `,

      // Distribuição por usuário: plano da assinatura paga ativa (mais recente);
      // senão cortesia ativa (provider admin, plano ≠ free) → "Cortesia"; senão "Free".
      this.prisma.$queryRaw<{ plan_name: string; plan_slug: string; user_count: bigint }[]>`
        WITH ${REAL_PAYMENTS_CTE}, ${PAID_SUBS_CTE},
        user_paid_plan AS (
          SELECT DISTINCT ON (ps.user_id) ps.user_id, pl.name, pl.slug
          FROM paid_subs ps
          JOIN plans pl ON pl.id = ps.plan_id
          WHERE ps.status = 'ACTIVE'
          ORDER BY ps.user_id, ps.updated_at DESC
        ),
        courtesy_users AS (
          SELECT DISTINCT s.user_id
          FROM subscriptions s
          JOIN plans pl ON pl.id = s.plan_id
          WHERE s.status = 'ACTIVE' AND pl.slug <> 'free' AND s.payment_provider = 'admin'
        ),
        classified AS (
          SELECT u.id,
                 CASE WHEN upp.user_id IS NOT NULL THEN upp.name
                      WHEN cu.user_id IS NOT NULL THEN 'Cortesia'
                      ELSE 'Free' END AS plan_name,
                 CASE WHEN upp.user_id IS NOT NULL THEN upp.slug
                      WHEN cu.user_id IS NOT NULL THEN 'courtesy'
                      ELSE 'free' END AS plan_slug
          FROM users u
          LEFT JOIN user_paid_plan upp ON upp.user_id = u.id
          LEFT JOIN courtesy_users cu ON cu.user_id = u.id
        )
        SELECT plan_name, plan_slug, COUNT(*)::bigint AS user_count
        FROM classified
        GROUP BY plan_name, plan_slug
        ORDER BY user_count DESC
      `,

      // Assinaturas pagas: ativas (subs e usuários) e canceladas no período
      this.prisma.$queryRaw<[{ active_subs: bigint; paid_users: bigint; canceled: bigint }]>`
        WITH ${REAL_PAYMENTS_CTE}, ${PAID_SUBS_CTE}
        SELECT COUNT(*) FILTER (WHERE status = 'ACTIVE')::bigint AS active_subs,
               COUNT(DISTINCT user_id) FILTER (WHERE status = 'ACTIVE')::bigint AS paid_users,
               -- Churn = CLIENTE que perdeu a assinatura paga no período e não tem outra ativa.
               -- Troca de plano cancela a antiga e cria nova: não é churn.
               COUNT(DISTINCT user_id) FILTER (
                 WHERE status = 'CANCELED' AND updated_at >= ${since}
                   AND NOT EXISTS (SELECT 1 FROM paid_subs a WHERE a.user_id = paid_subs.user_id AND a.status = 'ACTIVE')
               )::bigint AS canceled
        FROM paid_subs
      `,

      // Clientes pagantes (≥ 1 pagamento real, histórico)
      this.prisma.$queryRaw<[{ count: bigint }]>`
        WITH ${REAL_PAYMENTS_CTE}
        SELECT COUNT(DISTINCT user_id)::bigint AS count FROM real_payments
      `,

      // Top 10 consumers by credits
      this.prisma.$queryRaw<
        { user_id: string; email: string; name: string; total_credits: number }[]
      >`
        SELECT g.user_id,
               u.email,
               u.name,
               COALESCE(SUM(g.credits_consumed), 0)::int AS total_credits
        FROM generations g
        JOIN users u ON u.id = g.user_id
        WHERE g.created_at >= ${since}
        GROUP BY g.user_id, u.email, u.name
        ORDER BY total_credits DESC
        LIMIT 10
      `,

      // Inactive users (no generations in period)
      this.prisma.$queryRaw<[{ count: number }]>`
        SELECT COUNT(*)::int AS count
        FROM users u
        WHERE NOT EXISTS (
          SELECT 1 FROM generations g
          WHERE g.user_id = u.id
            AND g.created_at >= ${since}
        )
      `,

      // Total users
      this.prisma.user.count(),
    ]);

    const paidCount = Number(paidSubsRows[0]?.paid_users ?? 0);
    const canceledRecently = Number(paidSubsRows[0]?.canceled ?? 0);
    const payingCustomers = Number(payingCustomersRows[0]?.count ?? 0);
    const inactiveCount = inactiveResult[0]?.count ?? 0;
    const conversionRate =
      totalUsers > 0 ? Math.round((payingCustomers / totalUsers) * 10000) / 100 : 0;
    const churnBase = paidCount + canceledRecently;
    const churnRate =
      churnBase > 0 ? Math.round((canceledRecently / churnBase) * 10000) / 100 : 0;

    return {
      newUsersToday,
      newUsersWeek,
      newUsersMonth,
      dailyNewUsers: dailyNewUsers.map((r) => ({
        date: String(r.date),
        count: r.count,
      })),
      planDistribution: planDistribution.map((r) => ({
        planName: r.plan_name,
        planSlug: r.plan_slug,
        userCount: Number(r.user_count),
      })),
      paidUsers: paidCount,
      canceledRecently,
      topConsumers: topConsumers.map((r) => ({
        userId: r.user_id,
        email: r.email,
        name: r.name,
        totalCredits: r.total_credits,
      })),
      inactiveUsers: inactiveCount,
      totalUsers,
      conversionRate,
      churnRate,
      payingCustomers,
    };
  }

  async getUsageStats(days: number) {
    const since = new Date();
    since.setDate(since.getDate() - days);

    const tenMinutesAgo = new Date();
    tenMinutesAgo.setMinutes(tenMinutesAgo.getMinutes() - 10);

    const [
      dailyGenerations,
      byType,
      avgProcessingByModel,
      errorRateByModel,
      peakHours,
      stuckGenerations,
    ] = await Promise.all([
      // Daily generations
      this.prisma.$queryRaw<{ date: string; count: number }[]>`
        SELECT DATE_TRUNC('day', created_at)::date AS date,
               COUNT(*)::int AS count
        FROM generations
        WHERE created_at >= ${since}
        GROUP BY DATE_TRUNC('day', created_at)::date
        ORDER BY date ASC
      `,

      // By type
      this.prisma.generation.groupBy({
        by: ['type'],
        where: { createdAt: { gte: since } },
        _count: { _all: true },
      }),

      // Avg processing time + P95 by model
      this.prisma.$queryRaw<
        { model_used: string; avg_ms: number; p95_ms: number; count: number }[]
      >`
        SELECT model_used,
               COALESCE(AVG(processing_time_ms), 0)::int AS avg_ms,
               COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY processing_time_ms), 0)::int AS p95_ms,
               COUNT(*)::int AS count
        FROM generations
        WHERE status = 'COMPLETED'
          AND processing_time_ms IS NOT NULL
          AND created_at >= ${since}
        GROUP BY model_used
        ORDER BY count DESC
      `,

      // Falha PERCEBIDA por modelo PEDIDO (20/11): o desvio que entregou conta no modelo que a cliente escolheu
      // (fallbackFrom; resgate do Unlocked pelo contexto `processX:modelo`), o rótulo da falha do Nano Banana
      // (gemini-*) junta com o do sucesso (nano-banana-*), e a recusa por menor (o provedor barrando o que a lei
      // barra) sai de `failed` e vai a `minor_refusals`. Antes, gpt-image-2-5 aparecia com 50% de falha em 7 dias
      // porque os 368 resgates entravam como sem-censura-fallback; a falha real era 2,6%.
      this.prisma.$queryRaw<
        {
          model_used: string;
          total: number;
          failed: number;
          minor_refusals: number;
          error_rate: number;
        }[]
      >`
        WITH requested AS (
          SELECT status, error_code,
                 CASE
                   WHEN parameters ? 'fallbackFrom' THEN parameters->>'fallbackFrom'
                   WHEN model_used = 'sem-censura-fallback'
                        AND position(':' IN COALESCE(parameters->>'seedreamFallbackFrom', '')) > 0
                     THEN split_part(parameters->>'seedreamFallbackFrom', ':', 2)
                   ELSE model_used
                 END AS model
          FROM generations
          WHERE created_at >= ${since}
        ), normalized AS (
          SELECT status, error_code,
                 CASE model
                   WHEN 'gemini-3.1-flash-image-preview' THEN 'nano-banana-2'
                   WHEN 'gemini-3-pro-image-preview' THEN 'nano-banana-pro'
                   WHEN 'nano-banana' THEN 'nano-banana-2'
                   ELSE model
                 END AS model
          FROM requested
        )
        SELECT model AS model_used,
               COUNT(*)::int AS total,
               COUNT(*) FILTER (WHERE status = 'FAILED' AND COALESCE(error_code, '') <> 'CONTENT_POLICY_MINOR')::int AS failed,
               COUNT(*) FILTER (WHERE status = 'FAILED' AND error_code = 'CONTENT_POLICY_MINOR')::int AS minor_refusals,
               CASE WHEN COUNT(*) > 0
                 THEN ROUND(COUNT(*) FILTER (WHERE status = 'FAILED' AND COALESCE(error_code, '') <> 'CONTENT_POLICY_MINOR')::numeric / COUNT(*)::numeric * 100, 2)::float
                 ELSE 0
               END AS error_rate
        FROM normalized
        GROUP BY model
        ORDER BY total DESC
      `,

      // Peak hours
      this.prisma.$queryRaw<{ hour: number; count: number }[]>`
        SELECT EXTRACT(HOUR FROM created_at)::int AS hour,
               COUNT(*)::int AS count
        FROM generations
        WHERE created_at >= ${since}
        GROUP BY EXTRACT(HOUR FROM created_at)
        ORDER BY hour ASC
      `,

      // Stuck generations (PROCESSING for more than 10 minutes)
      this.prisma.generation.findMany({
        where: {
          status: GenerationStatus.PROCESSING,
          createdAt: { lt: tenMinutesAgo },
        },
        select: {
          id: true,
          userId: true,
          type: true,
          modelUsed: true,
          createdAt: true,
          processingStartedAt: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    return {
      dailyGenerations: dailyGenerations.map((r) => ({
        date: String(r.date),
        count: r.count,
      })),
      byType: byType.map((r) => ({
        type: r.type,
        count: r._count._all,
      })),
      avgProcessingByModel: avgProcessingByModel.map((r) => ({
        modelUsed: r.model_used,
        avgMs: r.avg_ms,
        p95Ms: r.p95_ms,
        count: r.count,
      })),
      errorRateByModel: errorRateByModel.map((r) => ({
        modelUsed: r.model_used,
        total: r.total,
        failed: r.failed,
        minorRefusals: r.minor_refusals,
        errorRate: r.error_rate,
      })),
      peakHours: peakHours.map((r) => ({
        hour: r.hour,
        count: r.count,
      })),
      stuckGenerations: stuckGenerations.map((g) => ({
        id: g.id,
        userId: g.userId,
        type: g.type,
        modelUsed: g.modelUsed,
        createdAt: g.createdAt,
        processingStartedAt: g.processingStartedAt,
      })),
    };
  }

  async getCreditStats(days: number) {
    const since = new Date();
    since.setDate(since.getDate() - days);

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const weekStart = new Date(todayStart);
    weekStart.setDate(weekStart.getDate() - 7);
    const monthStart = new Date(todayStart);
    monthStart.setMonth(monthStart.getMonth() - 1);

    const [
      consumedToday,
      consumedWeek,
      consumedMonth,
      dailyConsumption,
      allocationVsUsage,
      nearLimitUsers,
      refunds,
    ] = await Promise.all([
      // Credits consumed today
      this.prisma.creditTransaction.aggregate({
        _sum: { amount: true },
        where: {
          type: CreditTransactionType.GENERATION_DEBIT,
          createdAt: { gte: todayStart },
        },
      }),

      // Credits consumed this week
      this.prisma.creditTransaction.aggregate({
        _sum: { amount: true },
        where: {
          type: CreditTransactionType.GENERATION_DEBIT,
          createdAt: { gte: weekStart },
        },
      }),

      // Credits consumed this month
      this.prisma.creditTransaction.aggregate({
        _sum: { amount: true },
        where: {
          type: CreditTransactionType.GENERATION_DEBIT,
          createdAt: { gte: monthStart },
        },
      }),

      // Daily consumption
      this.prisma.$queryRaw<{ date: string; consumed: number }[]>`
        SELECT DATE_TRUNC('day', created_at)::date AS date,
               COALESCE(SUM(ABS(amount)), 0)::int AS consumed
        FROM credit_transactions
        WHERE type = 'GENERATION_DEBIT'
          AND created_at >= ${since}
        GROUP BY DATE_TRUNC('day', created_at)::date
        ORDER BY date ASC
      `,

      // Allocation vs usage: total plan_credits_used vs total credits_per_month
      this.prisma.$queryRaw<[{ total_used: number; total_allocated: number }]>`
        SELECT COALESCE(SUM(cb.plan_credits_used), 0)::int AS total_used,
               COALESCE(SUM(p.credits_per_month), 0)::int AS total_allocated
        FROM credit_balances cb
        JOIN users u ON u.id = cb.user_id
        JOIN subscriptions s ON s.user_id = u.id AND s.status = 'ACTIVE'
        JOIN plans p ON p.id = s.plan_id
      `,

      // Near limit users (less than 10% remaining)
      this.prisma.$queryRaw<
        { user_id: string; email: string; name: string; plan_credits_remaining: number; credits_per_month: number; usage_percent: number }[]
      >`
        SELECT cb.user_id,
               u.email,
               u.name,
               cb.plan_credits_remaining,
               p.credits_per_month,
               CASE WHEN p.credits_per_month > 0
                 THEN ROUND((1 - cb.plan_credits_remaining::numeric / p.credits_per_month::numeric) * 100, 1)::float
                 ELSE 0
               END AS usage_percent
        FROM credit_balances cb
        JOIN users u ON u.id = cb.user_id
        JOIN subscriptions s ON s.user_id = u.id AND s.status = 'ACTIVE'
        JOIN plans p ON p.id = s.plan_id
        WHERE p.credits_per_month > 0
          AND cb.plan_credits_remaining::numeric / p.credits_per_month::numeric < 0.1
        ORDER BY usage_percent DESC
      `,

      // Refunds in period
      this.prisma.creditTransaction.aggregate({
        _sum: { amount: true },
        _count: { _all: true },
        where: {
          type: CreditTransactionType.GENERATION_REFUND,
          createdAt: { gte: since },
        },
      }),
    ]);

    const allocUsage = allocationVsUsage[0] ?? { total_used: 0, total_allocated: 0 };

    return {
      consumedToday: Math.abs(consumedToday._sum.amount ?? 0),
      consumedWeek: Math.abs(consumedWeek._sum.amount ?? 0),
      consumedMonth: Math.abs(consumedMonth._sum.amount ?? 0),
      dailyConsumption: dailyConsumption.map((r) => ({
        date: String(r.date),
        consumed: r.consumed,
      })),
      allocationVsUsage: {
        totalAllocated: allocUsage.total_allocated,
        totalUsed: allocUsage.total_used,
        usagePercent:
          allocUsage.total_allocated > 0
            ? Math.round((allocUsage.total_used / allocUsage.total_allocated) * 10000) / 100
            : 0,
      },
      nearLimitUsers: nearLimitUsers.map((r) => ({
        userId: r.user_id,
        email: r.email,
        name: r.name,
        planCreditsRemaining: r.plan_credits_remaining,
        creditsPerMonth: r.credits_per_month,
        usagePercent: r.usage_percent,
      })),
      refunds: {
        totalAmount: refunds._sum.amount ?? 0,
        count: refunds._count._all,
      },
    };
  }

  async getHealthStats() {
    const tenMinutesAgo = new Date();
    tenMinutesAgo.setMinutes(tenMinutesAgo.getMinutes() - 10);

    const oneHourAgo = new Date();
    oneHourAgo.setHours(oneHourAgo.getHours() - 1);

    const twentyFourHoursAgo = new Date();
    twentyFourHoursAgo.setHours(twentyFourHoursAgo.getHours() - 24);

    const [
      processingCount,
      pendingCount,
      stuckCount,
      recentFailuresByModel,
      failingPayments,
      recentErrors,
      recentSafetyFallbacks,
    ] = await Promise.all([
      // Queue: processing count
      this.prisma.generation.count({
        where: { status: GenerationStatus.PROCESSING },
      }),

      // Queue: pending count
      this.prisma.generation.count({
        where: { status: GenerationStatus.PENDING },
      }),

      // Stuck: processing older than 10 minutes
      this.prisma.generation.count({
        where: {
          status: GenerationStatus.PROCESSING,
          createdAt: { lt: tenMinutesAgo },
        },
      }),

      // Recent failures by model (last hour)
      this.prisma.$queryRaw<
        { model_used: string; failed_count: number; error_codes: string[] }[]
      >`
        SELECT model_used,
               COUNT(*)::int AS failed_count,
               ARRAY_AGG(DISTINCT error_code) FILTER (WHERE error_code IS NOT NULL) AS error_codes
        FROM generations
        WHERE status = 'FAILED'
          AND created_at >= ${oneHourAgo}
        GROUP BY model_used
        ORDER BY failed_count DESC
      `,

      // Failing payments (last 24h)
      this.prisma.payment.count({
        where: {
          status: 'FAILED',
          createdAt: { gte: twentyFourHoursAgo },
        },
      }),

      // Recent errors (last 10)
      this.prisma.generation.findMany({
        where: { status: GenerationStatus.FAILED },
        select: {
          id: true,
          userId: true,
          type: true,
          modelUsed: true,
          errorMessage: true,
          errorCode: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),

      // Recent Seedream safety fallbacks (last 10)
      this.prisma.generation.findMany({
        where: {
          status: GenerationStatus.COMPLETED,
          parameters: {
            path: ['seedreamSafetyFallback'],
            equals: true,
          },
        },
        select: {
          id: true,
          userId: true,
          type: true,
          modelUsed: true,
          parameters: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      }),
    ]);

    // Build alerts based on thresholds
    const alerts: { level: 'warning' | 'critical'; message: string }[] = [];

    if (stuckCount > 0) {
      alerts.push({
        level: stuckCount >= 5 ? 'critical' : 'warning',
        message: `${stuckCount} generation(s) stuck in PROCESSING for more than 10 minutes`,
      });
    }

    if (pendingCount > 50) {
      alerts.push({
        level: pendingCount >= 100 ? 'critical' : 'warning',
        message: `${pendingCount} generation(s) pending in queue`,
      });
    }

    if (failingPayments > 5) {
      alerts.push({
        level: failingPayments >= 20 ? 'critical' : 'warning',
        message: `${failingPayments} failed payment(s) in the last 24 hours`,
      });
    }

    for (const failure of recentFailuresByModel) {
      if (failure.failed_count >= 10) {
        alerts.push({
          level: failure.failed_count >= 30 ? 'critical' : 'warning',
          message: `${failure.failed_count} failure(s) for model "${failure.model_used}" in the last hour`,
        });
      }
    }

    return {
      queue: {
        processing: processingCount,
        pending: pendingCount,
      },
      stuckCount,
      recentFailuresByModel: recentFailuresByModel.map((r) => ({
        modelUsed: r.model_used,
        failedCount: r.failed_count,
        errorCodes: r.error_codes ?? [],
      })),
      failingPayments,
      recentErrors: [
        ...recentErrors.map((e) => ({
          id: e.id,
          userId: e.userId,
          type: e.type,
          modelUsed: e.modelUsed,
          errorMessage: e.errorMessage,
          errorCode: e.errorCode,
          createdAt: e.createdAt,
          safetyFallback: false,
        })),
        ...recentSafetyFallbacks.map((e) => {
          const params =
            e.parameters && typeof e.parameters === 'object'
              ? (e.parameters as Record<string, unknown>)
              : {};
          const from =
            typeof params.seedreamFallbackFrom === 'string'
              ? params.seedreamFallbackFrom
              : 'unknown';
          return {
            id: e.id,
            userId: e.userId,
            type: e.type,
            modelUsed: e.modelUsed,
            errorMessage: `Bloqueio de diretriz — fallback Seedream acionado (origem: ${from})`,
            errorCode: 'SAFETY_FALLBACK',
            createdAt: e.createdAt,
            safetyFallback: true,
          };
        }),
      ]
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, 10),
      alerts,
    };
  }

  // ============================================
  // SAÚDE DO NEGÓCIO (hoje / dias / semanas / meses)
  // ============================================

  /**
   * Receita, vendas novas x renovações, cadastros e uso agrupados por dia, semana e mês
   * (fuso America/Sao_Paulo). Pagamentos deduplicados por (provider, external_payment_id):
   * o webhook já gravou o mesmo pagamento 2x, e a leitura não pode depender da limpeza.
   */
  async getBusinessHealth(): Promise<BusinessHealthResponse> {
    const [fxUsdBrl, days, weeks, months, churn, conversion, renewals, gateways, duplicates] =
      await Promise.all([
        this.getFxUsdBrl(),
        this.getHealthPeriods('day', 13),
        this.getHealthPeriods('week', 11),
        this.getHealthPeriods('month', null),
        this.prisma.$queryRaw<{ mes: string; cur: string; base: bigint; retidos: bigint }[]>`
          WITH ${DEDUP_PAYMENTS_CTE},
          m AS (
            SELECT DISTINCT user_id, cur, date_trunc('month', ${SP_TS}) AS mes
            FROM hp WHERE type = 'SUBSCRIPTION'
          )
          SELECT to_char(a.mes + interval '1 month', 'YYYY-MM') AS mes, a.cur,
                 COUNT(*)::bigint AS base, COUNT(b.user_id)::bigint AS retidos
          FROM m a
          LEFT JOIN m b ON b.user_id = a.user_id AND b.cur = a.cur AND b.mes = a.mes + interval '1 month'
          GROUP BY 1, 2
        `,
        this.prisma.$queryRaw<{ mes: string; cadastros: bigint; pagantes: bigint }[]>`
          WITH ${DEDUP_PAYMENTS_CTE}, paid AS (SELECT DISTINCT user_id FROM hp)
          SELECT to_char(date_trunc('month', (u.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'America/Sao_Paulo'), 'YYYY-MM') AS mes,
                 COUNT(*)::bigint AS cadastros, COUNT(paid.user_id)::bigint AS pagantes
          FROM users u LEFT JOIN paid ON paid.user_id = u.id
          GROUP BY 1
        `,
        this.prisma.$queryRaw<{ provider: string; cur: string; subs: bigint; total: bigint }[]>`
          WITH ${DEDUP_PAYMENTS_CTE},
          lastpay AS (
            SELECT DISTINCT ON (subscription_id) subscription_id, amount_cents, cur
            FROM hp WHERE type = 'SUBSCRIPTION' AND subscription_id IS NOT NULL
            ORDER BY subscription_id, created_at DESC
          )
          SELECT s.payment_provider AS provider, lp.cur, COUNT(*)::bigint AS subs,
                 COALESCE(SUM(lp.amount_cents), 0)::bigint AS total
          FROM subscriptions s JOIN lastpay lp ON lp.subscription_id = s.id
          WHERE s.status = 'ACTIVE' AND NOT s.cancel_at_period_end
            AND s.current_period_end BETWEEN now() AND now() + interval '30 days'
          GROUP BY 1, 2 ORDER BY 1
        `,
        this.prisma.$queryRaw<
          { provider: string; last_webhook: Date | null; webhooks_24h: bigint; errors_24h: bigint }[]
        >`
          SELECT provider, MAX(created_at) AS last_webhook,
                 COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours')::bigint AS webhooks_24h,
                 COUNT(*) FILTER (WHERE created_at >= now() - interval '24 hours' AND error IS NOT NULL)::bigint AS errors_24h
          FROM webhook_logs
          WHERE created_at >= now() - interval '30 days'
          GROUP BY 1 ORDER BY 1
        `,
        this.prisma.$queryRaw<{ n: bigint }[]>`
          SELECT COUNT(*)::bigint AS n FROM (
            SELECT provider, external_payment_id FROM payments
            WHERE external_payment_id IS NOT NULL AND status = 'COMPLETED'
              AND created_at >= now() - interval '7 days'
            GROUP BY 1, 2 HAVING COUNT(*) > 1
          ) d
        `,
      ]);

    const lastPayments = await this.prisma.$queryRaw<{ provider: string; last_payment: Date }[]>`
      SELECT provider, MAX(created_at) AS last_payment FROM payments
      WHERE status = 'COMPLETED' AND provider IN ('perfectpay', 'cakto', 'stripe')
      GROUP BY 1
    `;

    const churnPct = (mes: string, cur: string) => {
      const r = churn.find((c) => c.mes === mes && c.cur === cur);
      if (!r || Number(r.base) === 0) return null;
      return Math.round(1000 * (1 - Number(r.retidos) / Number(r.base))) / 10;
    };

    return {
      generatedAt: new Date().toISOString(),
      timezone: 'America/Sao_Paulo',
      fxUsdBrl,
      days,
      weeks,
      months: months.map((m) => {
        const conv = conversion.find((c) => c.mes === m.period);
        const signups = conv ? Number(conv.cadastros) : 0;
        return {
          ...m,
          churnUsdPct: churnPct(m.period, 'USD'),
          churnBrlPct: churnPct(m.period, 'BRL'),
          conversionPct: signups > 0 ? Math.round((10000 * Number(conv!.pagantes)) / signups) / 100 : null,
        };
      }),
      renewalsNext30d: renewals.map((r) => ({
        provider: r.provider,
        currency: r.cur as 'USD' | 'BRL',
        subs: Number(r.subs),
        totalCents: Number(r.total),
      })),
      gateways: gateways.map((g) => ({
        provider: g.provider,
        lastWebhookAt: g.last_webhook?.toISOString() ?? null,
        lastPaymentAt: lastPayments.find((p) => p.provider === g.provider)?.last_payment.toISOString() ?? null,
        webhooks24h: Number(g.webhooks_24h),
        errors24h: Number(g.errors_24h),
      })),
      duplicatePayments7d: Number(duplicates[0]?.n ?? 0),
    };
  }

  /** Uma linha por dia/semana/mês desde `back` unidades atrás (null = desde o 1º pagamento). */
  private async getHealthPeriods(
    unit: 'day' | 'week' | 'month',
    back: number | null,
  ): Promise<BusinessHealthPeriod[]> {
    const u = Prisma.raw(`'${unit}'`);
    const step = Prisma.raw(`interval '1 ${unit}'`);
    const start = back === null
      ? Prisma.sql`(SELECT date_trunc(${u}, MIN(${SP_TS})) FROM hp)`
      : Prisma.sql`date_trunc(${u}, now() AT TIME ZONE 'America/Sao_Paulo') - ${Prisma.raw(`interval '${back} ${unit}'`)}`;
    const fmt = Prisma.raw(unit === 'month' ? `'YYYY-MM'` : `'YYYY-MM-DD'`);
    const since = Prisma.sql`((SELECT b FROM bounds) AT TIME ZONE 'America/Sao_Paulo') AT TIME ZONE 'UTC'`;

    const rows = await this.prisma.$queryRaw<
      {
        period: string; usd: bigint; brl: bigint; subs_usd: bigint; subs_brl: bigint;
        new_subs: bigint; renewals: bigint; credit_sales: bigint; paying: bigint;
        signups: bigint; generators: bigint;
      }[]
    >`
      WITH ${DEDUP_PAYMENTS_CTE},
      bounds AS (SELECT ${start} AS b),
      -- Renovação conta pela MESMA recorrência no gateway (usuária + provider + código PPSUB/Cakto), não pela
      -- linha local: a cobrança que a Perfect Pay/Cakto recupera depois da carência do cron já caiu numa
      -- assinatura recriada e aparecia como "assinatura nova" (23/11: 7 de 12 de 20 a 23/11).
      r AS (
        SELECT hp.*,
               CASE WHEN hp.type = 'SUBSCRIPTION' AND hp.subscription_id IS NOT NULL
                    THEN row_number() OVER (
                      PARTITION BY COALESCE(hp.user_id || ':' || hp.provider || ':' || s.external_subscription_id, hp.subscription_id)
                      ORDER BY hp.created_at
                    ) END AS rn
        FROM hp
        LEFT JOIN subscriptions s ON s.id = hp.subscription_id
      ),
      pay AS (
        SELECT date_trunc(${u}, ${SP_TS}) AS b,
               COALESCE(SUM(amount_cents) FILTER (WHERE cur = 'USD'), 0)::bigint AS usd,
               COALESCE(SUM(amount_cents) FILTER (WHERE cur = 'BRL'), 0)::bigint AS brl,
               COALESCE(SUM(amount_cents) FILTER (WHERE cur = 'USD' AND type = 'SUBSCRIPTION'), 0)::bigint AS subs_usd,
               COALESCE(SUM(amount_cents) FILTER (WHERE cur = 'BRL' AND type = 'SUBSCRIPTION'), 0)::bigint AS subs_brl,
               COUNT(*) FILTER (WHERE rn = 1)::bigint AS new_subs,
               COUNT(*) FILTER (WHERE rn > 1)::bigint AS renewals,
               COUNT(*) FILTER (WHERE type = 'CREDIT_PURCHASE')::bigint AS credit_sales,
               COUNT(DISTINCT user_id)::bigint AS paying
        FROM r WHERE created_at >= ${since}
        GROUP BY 1
      ),
      su AS (
        SELECT date_trunc(${u}, ${SP_TS}) AS b, COUNT(*)::bigint AS n
        FROM users WHERE created_at >= ${since} GROUP BY 1
      ),
      ge AS (
        SELECT date_trunc(${u}, ${SP_TS}) AS b, COUNT(DISTINCT user_id)::bigint AS n
        FROM generations WHERE status = 'COMPLETED' AND created_at >= ${since} GROUP BY 1
      ),
      series AS (
        SELECT generate_series((SELECT b FROM bounds), date_trunc(${u}, now() AT TIME ZONE 'America/Sao_Paulo'), ${step}) AS b
      )
      SELECT to_char(series.b, ${fmt}) AS period,
             COALESCE(pay.usd, 0)::bigint AS usd, COALESCE(pay.brl, 0)::bigint AS brl,
             COALESCE(pay.subs_usd, 0)::bigint AS subs_usd, COALESCE(pay.subs_brl, 0)::bigint AS subs_brl,
             COALESCE(pay.new_subs, 0)::bigint AS new_subs, COALESCE(pay.renewals, 0)::bigint AS renewals,
             COALESCE(pay.credit_sales, 0)::bigint AS credit_sales, COALESCE(pay.paying, 0)::bigint AS paying,
             COALESCE(su.n, 0)::bigint AS signups, COALESCE(ge.n, 0)::bigint AS generators
      FROM series
      LEFT JOIN pay ON pay.b = series.b
      LEFT JOIN su ON su.b = series.b
      LEFT JOIN ge ON ge.b = series.b
      ORDER BY series.b
    `;

    return rows.map((r) => ({
      period: r.period,
      usdCents: Number(r.usd),
      brlCents: Number(r.brl),
      subsUsdCents: Number(r.subs_usd),
      subsBrlCents: Number(r.subs_brl),
      newSubs: Number(r.new_subs),
      renewals: Number(r.renewals),
      creditSales: Number(r.credit_sales),
      payingCustomers: Number(r.paying),
      signups: Number(r.signups),
      activeGenerators: Number(r.generators),
    }));
  }

  // ============================================
  // PROMPT MANAGEMENT
  // ============================================

  async getPromptSections() {
    return this.prisma.promptSection.findMany({
      orderBy: { sortOrder: 'asc' },
      include: {
        categories: {
          orderBy: { sortOrder: 'asc' },
          include: {
            prompts: {
              orderBy: { sortOrder: 'asc' },
            },
          },
        },
      },
    });
  }

  /** Seções + categorias com contagem de prompts (sem carregar os prompts).
   * Leve, para popular a árvore de gerenciamento e os filtros. */
  async getPromptSectionsLight() {
    const sections = await this.prisma.promptSection.findMany({
      orderBy: { sortOrder: 'asc' },
      include: {
        categories: {
          orderBy: { sortOrder: 'asc' },
          include: { _count: { select: { prompts: true } } },
        },
      },
    });
    return sections.map((s) => ({
      id: s.id,
      slug: s.slug,
      title: s.title,
      description: s.description,
      icon: s.icon,
      sortOrder: s.sortOrder,
      isActive: s.isActive,
      categories: s.categories.map((c) => ({
        id: c.id,
        sectionId: c.sectionId,
        title: c.title,
        sortOrder: c.sortOrder,
        promptCount: c._count.prompts,
      })),
    }));
  }

  /** Lista paginada de prompt templates com filtros (tipo, seção, categoria, busca). */
  async getPromptTemplates(query: ListPromptTemplatesQueryDto) {
    const where: Prisma.PromptTemplateWhereInput = {};
    if (query.type) where.type = query.type;
    if (query.categoryId) where.categoryId = query.categoryId;
    if (query.sectionId) where.category = { sectionId: query.sectionId };
    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { prompt: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.promptTemplate.findMany({
        where,
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
        skip: query.skip,
        take: query.limit,
        include: {
          category: {
            select: {
              id: true,
              title: true,
              section: { select: { id: true, title: true } },
            },
          },
        },
      }),
      this.prisma.promptTemplate.count({ where }),
    ]);

    const data = items.map((t) => ({
      id: t.id,
      categoryId: t.categoryId,
      title: t.title,
      type: t.type,
      prompt: t.prompt,
      imageUrl: t.imageUrl,
      thumbnailUrl: t.thumbnailUrl,
      aiModel: t.aiModel,
      sortOrder: t.sortOrder,
      isActive: t.isActive,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      category: {
        id: t.category.id,
        title: t.category.title,
        section: { id: t.category.section.id, title: t.category.section.title },
      },
    }));

    return new PaginatedResponseDto(data, total, query.page, query.limit);
  }

  async createPromptSection(dto: CreatePromptSectionDto) {
    return this.prisma.promptSection.create({
      data: {
        slug: dto.slug,
        title: dto.title,
        description: dto.description,
        icon: dto.icon,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
  }

  async updatePromptSection(id: string, dto: UpdatePromptSectionDto) {
    const section = await this.prisma.promptSection.findUnique({ where: { id } });
    if (!section) {
      throw new NotFoundException('Seção de prompts não encontrada');
    }
    return this.prisma.promptSection.update({
      where: { id },
      data: {
        ...(dto.slug !== undefined && { slug: dto.slug }),
        ...(dto.title !== undefined && { title: dto.title }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.icon !== undefined && { icon: dto.icon }),
        ...(dto.sortOrder !== undefined && { sortOrder: dto.sortOrder }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      },
    });
  }

  async deletePromptSection(id: string) {
    const section = await this.prisma.promptSection.findUnique({ where: { id } });
    if (!section) {
      throw new NotFoundException('Seção de prompts não encontrada');
    }

    await this.prisma.promptSection.delete({ where: { id } });
    return { success: true, message: 'Seção removida com sucesso' };
  }

  async createPromptCategory(dto: CreatePromptCategoryDto) {
    const section = await this.prisma.promptSection.findUnique({ where: { id: dto.sectionId } });
    if (!section) {
      throw new NotFoundException('Seção de prompts não encontrada');
    }
    return this.prisma.promptCategory.create({
      data: {
        sectionId: dto.sectionId,
        title: dto.title,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
  }

  async updatePromptCategory(id: string, dto: UpdatePromptCategoryDto) {
    const category = await this.prisma.promptCategory.findUnique({ where: { id } });
    if (!category) {
      throw new NotFoundException('Categoria de prompts não encontrada');
    }
    if (dto.sectionId) {
      const section = await this.prisma.promptSection.findUnique({ where: { id: dto.sectionId } });
      if (!section) {
        throw new NotFoundException('Seção de prompts não encontrada');
      }
    }
    return this.prisma.promptCategory.update({
      where: { id },
      data: {
        ...(dto.sectionId !== undefined && { sectionId: dto.sectionId }),
        ...(dto.title !== undefined && { title: dto.title }),
        ...(dto.sortOrder !== undefined && { sortOrder: dto.sortOrder }),
      },
    });
  }

  async deletePromptCategory(id: string) {
    const category = await this.prisma.promptCategory.findUnique({ where: { id } });
    if (!category) {
      throw new NotFoundException('Categoria de prompts não encontrada');
    }
    await this.prisma.promptCategory.delete({ where: { id } });
    return { success: true, message: 'Categoria removida com sucesso' };
  }

  async createPromptTemplate(dto: CreatePromptTemplateDto) {
    const category = await this.prisma.promptCategory.findUnique({
      where: { id: dto.categoryId },
    });
    if (!category) {
      throw new NotFoundException('Categoria de prompts não encontrada');
    }

    const created = await this.prisma.promptTemplate.create({
      data: {
        categoryId: dto.categoryId,
        title: dto.title,
        type: dto.type,
        prompt: dto.prompt,
        imageUrl: dto.imageUrl,
        aiModel: dto.aiModel,
        sortOrder: dto.sortOrder ?? 0,
      },
    });

    if (dto.imageUrl) {
      const thumbnailUrl = await this.generatePromptThumbnail(dto.imageUrl, created.id);
      if (thumbnailUrl) {
        return this.prisma.promptTemplate.update({
          where: { id: created.id },
          data: { thumbnailUrl },
        });
      }
    }

    return created;
  }

  async updatePromptTemplate(id: string, dto: UpdatePromptTemplateDto) {
    const template = await this.prisma.promptTemplate.findUnique({ where: { id } });
    if (!template) {
      throw new NotFoundException('Prompt template não encontrado');
    }

    if (dto.categoryId) {
      const category = await this.prisma.promptCategory.findUnique({
        where: { id: dto.categoryId },
      });
      if (!category) {
        throw new NotFoundException('Categoria de prompts não encontrada');
      }
    }

    // Regenerate thumbnail only if imageUrl actually changes
    let thumbnailPatch: { thumbnailUrl: string | null } | undefined;
    // capa em vídeo sem pôster: mandar o mesmo imageUrl gera o pôster que faltava (preenche as capas antigas)
    const missingVideoPoster = !!dto.imageUrl && !template.thumbnailUrl && PROMPT_VIDEO_COVER.test(dto.imageUrl);
    if (dto.imageUrl !== undefined && (dto.imageUrl !== template.imageUrl || missingVideoPoster)) {
      if (dto.imageUrl) {
        const thumbnailUrl = await this.generatePromptThumbnail(dto.imageUrl, id);
        thumbnailPatch = { thumbnailUrl: thumbnailUrl ?? null };
      } else {
        thumbnailPatch = { thumbnailUrl: null };
      }
    }

    return this.prisma.promptTemplate.update({
      where: { id },
      data: {
        ...(dto.categoryId !== undefined && { categoryId: dto.categoryId }),
        ...(dto.title !== undefined && { title: dto.title }),
        ...(dto.type !== undefined && { type: dto.type }),
        ...(dto.prompt !== undefined && { prompt: dto.prompt }),
        ...(dto.imageUrl !== undefined && { imageUrl: dto.imageUrl }),
        ...(dto.aiModel !== undefined && { aiModel: dto.aiModel }),
        ...(dto.sortOrder !== undefined && { sortOrder: dto.sortOrder }),
        ...(thumbnailPatch ?? {}),
      },
    });
  }

  async deletePromptTemplate(id: string) {
    const template = await this.prisma.promptTemplate.findUnique({ where: { id } });
    if (!template) {
      throw new NotFoundException('Prompt template não encontrado');
    }

    await this.prisma.promptTemplate.delete({ where: { id } });
    return { success: true, message: 'Prompt template removido com sucesso' };
  }

  // ===== AI MODELS =====

  async listAllModels() {
    return this.prisma.aiModel.findMany({
      orderBy: [{ type: 'asc' }, { sortOrder: 'asc' }],
    });
  }

  async toggleModelStatus(id: string, isActive: boolean, statusMessage?: string) {
    const model = await this.prisma.aiModel.findUnique({ where: { id } });
    if (!model) {
      throw new NotFoundException('Modelo não encontrado');
    }

    await this.prisma.aiModel.update({
      where: { id },
      data: {
        isActive,
        statusMessage: statusMessage ?? null,
      },
    });

    // Invalida o cache do ModelsService para refletir mudanças imediatamente
    this.modelsService.invalidateCache();
  }
}
