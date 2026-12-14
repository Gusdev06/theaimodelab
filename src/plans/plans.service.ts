import { Injectable, NotFoundException } from '@nestjs/common';
import { liftImageResolution } from '../generations/image-min-resolution';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { GenerationType, Resolution } from '@prisma/client';
import { PlanResponseDto } from './dto/plan-response.dto';
import { prepaidPlanWhere } from './prepaid-plan';
import { candyCheckoutUrls, isFirstMonthOfferSlug, resolveFirstMonthCredits, type CandyEnv } from './candy-vitrine';
import { billedReferenceSeconds } from '../generations/reference-video-billing';
import { HEAD_SWAP_MODEL_VARIANT, headSwapCredits, WAN_ANIMATE_MODEL_VARIANT, wanAnimateCredits, WAN3_REFERENCE_MODEL_VARIANT, wan3ReferenceCredits, wan3ReferenceOnKie } from '../generations/motion-control-engine';

/**
 * Maps plan slugs to env var names for Stripe price IDs.
 * Allows dev/test to use different price IDs without touching the database.
 */
const PLAN_PRICE_ENV: Record<string, string> = {
  // v5 plans
  'ultra-basic': 'STRIPE_PRICE_PLAN_ULTRABASIC',
  basic: 'STRIPE_PRICE_PLAN_BASIC',
  advanced: 'STRIPE_PRICE_PLAN_ADVANCED',
  // legacy plans (mantidos para grandfathering)
  starter: 'STRIPE_PRICE_PLAN_STARTER',
  creator: 'STRIPE_PRICE_PLAN_CREATOR',
  pro: 'STRIPE_PRICE_PLAN_PRO',
  studio: 'STRIPE_PRICE_PLAN_STUDIO',
};

const PACKAGE_PRICE_ENV: Record<string, string> = {
  'boost p': 'STRIPE_PRICE_BOOST_P',
  'boost m': 'STRIPE_PRICE_BOOST_M',
  'boost g': 'STRIPE_PRICE_BOOST_G',
  'boost xg': 'STRIPE_PRICE_BOOST_XG',
  'boost xxg': 'STRIPE_PRICE_BOOST_XXG',
};

@Injectable()
export class PlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  /**
   * Override stripePriceId with env var value when available.
   * This allows test mode to use different Stripe prices without touching the DB.
   */
  private overridePriceId<T extends { slug?: string; name?: string; stripePriceId: string | null }>(
    record: T,
    envMap: Record<string, string>,
    key: 'slug' | 'name' = 'slug',
  ): T {
    const lookup = (record[key] ?? '').toLowerCase();
    const envVar = envMap[lookup];
    if (envVar) {
      const envValue = this.configService.get<string>(envVar);
      if (envValue) {
        return { ...record, stripePriceId: envValue };
      }
    }
    return record;
  }

  /**
   * Vitrine USD: planos ativos, públicos e com link de checkout. `isPublic:false`
   * (ex.: Creator desde 2026-09-16) esconde da vitrine sem desativar — assinante
   * antigo segue renovando. Sem checkoutUrl (ex.: Agency antes do link da Perfect
   * Pay existir) o plano também fica de fora, igual à regra da vitrine BRL.
   */
  async findAllPlans() {
    const plans = await this.prisma.plan.findMany({
      where: { isActive: true, isPublic: true, checkoutUrl: { not: null } },
      orderBy: { sortOrder: 'asc' },
    });
    return plans.map((p) => this.overridePriceId(p, PLAN_PRICE_ENV));
  }

  /**
   * Assinante RECORRENTE ativo na Perfect Pay (plano que não é pré-pago). Para ele a
   * vitrine devolve o link de assinatura: o pré-pago criaria uma assinatura nova
   * enquanto a recorrência na Perfect Pay segue cobrando (cobrança em dobro).
   */
  async hasRecurringPerfectpaySubscription(userId: string): Promise<boolean> {
    return this.hasRecurringSubscription(userId, 'perfectpay');
  }

  /**
   * Assinante RECORRENTE ativo na Cakto (BRL). Desde 18/11 a vitrine BRL também é pré-pago
   * (30 dias, pagamento único): para quem já assina na Cakto ela devolve o link da assinatura.
   */
  async hasRecurringCaktoSubscription(userId: string): Promise<boolean> {
    return this.hasRecurringSubscription(userId, 'cakto');
  }

  private async hasRecurringSubscription(userId: string, paymentProvider: 'perfectpay' | 'cakto'): Promise<boolean> {
    const sub = await this.prisma.subscription.findFirst({
      where: {
        userId,
        status: 'ACTIVE',
        paymentProvider,
        NOT: { plan: prepaidPlanWhere() },
      },
      select: { id: true },
    });
    return sub !== null;
  }

  /**
   * Vitrine pública em BRL (Brasil, /pt-br). Diferente do USD, a visibilidade é por
   * MOEDA: expõe todo plano com um PlanPrice BRL ativo e link de checkout Cakto —
   * o que inclui tiers legados (ultra-basic/starter/basic) que ficam isActive:false
   * globalmente mas são vendidos na Cakto. Preço e checkoutUrl vêm da linha BRL.
   * `Plan.isPublic:false` esconde aqui também (vale pras duas moedas).
   */
  async findBrlPublicPlans(): Promise<PlanResponseDto[]> {
    const prices = await this.prisma.planPrice.findMany({
      where: { currency: 'BRL', isActive: true, checkoutUrl: { not: null }, plan: { isPublic: true } },
      include: { plan: true },
    });
    return prices
      .filter((pp) => pp.plan.slug !== 'free')
      .sort((a, b) => a.plan.sortOrder - b.plan.sortOrder)
      .map((pp) => ({
        id: pp.plan.id,
        slug: pp.plan.slug,
        name: pp.plan.name,
        description: pp.plan.description,
        priceCents: pp.priceCents,
        currency: 'BRL',
        creditsPerMonth: pp.plan.creditsPerMonth,
        maxConcurrentGenerations: pp.plan.maxConcurrentGenerations,
        hasWatermark: pp.plan.hasWatermark,
        galleryRetentionDays: pp.plan.galleryRetentionDays,
        hasApiAccess: pp.plan.hasApiAccess,
        sortOrder: pp.plan.sortOrder,
        billingInterval: pp.plan.billingInterval,
        basePlanSlug: pp.plan.basePlanSlug ?? null,
        checkoutUrl: pp.checkoutUrl,
      }));
  }

  /**
   * Planos novos do candy-vitrine (1º mês de entrada, trimestral, 28 dias) com link de checkout
   * por env (CANDY_CHECKOUT_USD/BRL "slug=url"). Sem env: lista vazia e nenhuma consulta ao banco.
   * O plano vale mesmo com isActive:false (fica fora dos fluxos antigos); precisa de isPublic e de
   * preço na moeda pedida. O de entrada só sai com FIRST_MONTH_CREDITS ligado (conta que fecha).
   */
  async findCandyOfferPlans(currency: string, env: CandyEnv = process.env): Promise<PlanResponseDto[]> {
    const links = candyCheckoutUrls(currency, env);
    if (links.size === 0) return [];
    const upper = currency.toUpperCase();
    const firstMonthCredits = resolveFirstMonthCredits(env);
    const plans = await this.prisma.plan.findMany({
      where: { slug: { in: [...links.keys()] }, isPublic: true },
      include: { prices: { where: { currency: upper, isActive: true } } },
      orderBy: { sortOrder: 'asc' },
    });
    // Preço do mensal irmão (base) na mesma moeda: âncora da renovação do 1º mês, do riscado e da economia do
    // trimestral mesmo quando o mensal não está na vitrine (ex.: Creator com isPublic:false).
    const baseSlugs = [...new Set(plans.map((p) => p.basePlanSlug).filter((slug): slug is string => !!slug))];
    const basePrices = baseSlugs.length
      ? await this.prisma.planPrice.findMany({
          where: { currency: upper, isActive: true, plan: { slug: { in: baseSlugs } } },
          select: { priceCents: true, plan: { select: { slug: true } } },
        })
      : [];
    const basePriceBySlug = new Map(basePrices.filter((bp) => bp.priceCents > 0).map((bp) => [bp.plan.slug, bp.priceCents]));
    const offers: PlanResponseDto[] = [];
    for (const plan of plans) {
      const price = plan.prices[0];
      if (!price || price.priceCents <= 0) continue;
      const isFirstMonth = isFirstMonthOfferSlug(plan.slug);
      if (isFirstMonth && firstMonthCredits <= 0) continue;
      offers.push({
        id: plan.id,
        slug: plan.slug,
        name: plan.name,
        description: plan.description,
        priceCents: price.priceCents,
        currency: upper,
        creditsPerMonth: plan.creditsPerMonth,
        maxConcurrentGenerations: plan.maxConcurrentGenerations,
        hasWatermark: plan.hasWatermark,
        galleryRetentionDays: plan.galleryRetentionDays,
        hasApiAccess: plan.hasApiAccess,
        sortOrder: plan.sortOrder,
        billingInterval: plan.billingInterval,
        basePlanSlug: plan.basePlanSlug ?? null,
        checkoutUrl: links.get(plan.slug.toLowerCase()) ?? null,
        basePriceCents: (plan.basePlanSlug && basePriceBySlug.get(plan.basePlanSlug)) || null,
        ...(isFirstMonth ? { firstMonthCredits: Math.min(firstMonthCredits, plan.creditsPerMonth) } : {}),
      });
    }
    return offers;
  }

  /** Já pagou alguma assinatura (o 1º mês de entrada é só para quem nunca pagou plano). */
  async hasPaidPlanBefore(userId: string): Promise<boolean> {
    const paid = await this.prisma.payment.findFirst({
      where: { userId, type: 'SUBSCRIPTION', status: 'COMPLETED', amountCents: { gt: 0 } },
      select: { id: true },
    });
    return paid !== null;
  }

  async findPlanBySlug(slug: string) {
    const plan = await this.prisma.plan.findUnique({
      where: { slug },
    });

    if (!plan) {
      throw new NotFoundException(`Plano "${slug}" não encontrado`);
    }

    return this.overridePriceId(plan, PLAN_PRICE_ENV);
  }

  async findPlanById(id: string) {
    const plan = await this.prisma.plan.findUnique({
      where: { id },
    });

    if (!plan) {
      throw new NotFoundException('Plano não encontrado');
    }

    return this.overridePriceId(plan, PLAN_PRICE_ENV);
  }

  async getCreditCost(
    generationType: GenerationType,
    resolution: Resolution,
    hasAudio: boolean,
    modelVariant?: string | null,
  ) {
    // Default to NB2 for image-based types when no variant is specified,
    // since all image credit_costs rows require a model variant.
    const IMAGE_TYPES: GenerationType[] = [
      GenerationType.TEXT_TO_IMAGE,
      GenerationType.IMAGE_TO_IMAGE,
      GenerationType.VIRTUAL_TRY_ON,
      GenerationType.FACE_SWAP,
    ];
    const resolvedVariant =
      !modelVariant && IMAGE_TYPES.includes(generationType)
        ? 'NB2'
        : (modelVariant ?? null);

    const cost = await this.prisma.creditCost.findFirst({
      where: {
        generationType,
        resolution,
        hasAudio,
        modelVariant: resolvedVariant,
        isActive: true,
      },
    });

    if (!cost) {
      throw new NotFoundException(
        `Custo de crédito não encontrado para ${generationType} ${resolution} (audio: ${hasAudio}, variant: ${modelVariant ?? 'default'})`,
      );
    }

    return cost;
  }

  async calculateGenerationCost(
    generationType: GenerationType,
    resolution: Resolution,
    durationSeconds?: number,
    hasAudio: boolean = false,
    sampleCount: number = 1,
    modelVariant?: string | null,
    hasVideoInput: boolean = false,
    /** segundos do vídeo de referência enviado; só entram na conta do Seedance */
    referenceVideoSeconds: number = 0,
  ): Promise<number> {
    const referenceSeconds = hasVideoInput ? billedReferenceSeconds(modelVariant, referenceVideoSeconds) : 0;

    // Gemini Omni Video tem pricing variável por (resolution, duration, hasVideoInput)
    // que não cabe na tabela credit_costs — hardcoded aqui.
    if (modelVariant === 'GEMINI_OMNI') {
      return PlansService.calculateOmniCost(resolution, durationSeconds, hasVideoInput);
    }

    // Bytedance Seedance 2.0 — per-second, varia por resolution e hasVideoInput.
    if (modelVariant === 'SEEDANCE_2') {
      return PlansService.calculateSeedanceCost(resolution, durationSeconds, hasVideoInput, referenceSeconds);
    }
    if (modelVariant === 'SEEDANCE_2_5') {
      return PlansService.calculateSeedance25Cost(resolution, durationSeconds, hasVideoInput, referenceSeconds);
    }
    // Wan 2.2 Animate (troca de pessoa no vídeo): por segundo do vídeo de entrada, mínimo 3 s, fora da tabela
    if (modelVariant === WAN_ANIMATE_MODEL_VARIANT) {
      // mesmo preço na kie e na WaveSpeed: fornecedor mais barato não baixa o preço da cliente (dono, 11/12/2026)
      return wanAnimateCredits(resolution, durationSeconds ?? 0);
    }
    // troca só do rosto (cabeça + passe de rosto na WaveSpeed): por segundo do vídeo de entrada, mínimo 3 s
    if (modelVariant === HEAD_SWAP_MODEL_VARIANT) {
      return headSwapCredits(resolution, durationSeconds ?? 0);
    }
    // Wan 3.0 por referência: referência (teto 15 s) + saída, por segundo
    if (modelVariant === WAN3_REFERENCE_MODEL_VARIANT) {
      // com a kie ligada o preço cai 20%; a reserva na WaveSpeed segue acima do piso de 15% de margem
      return wan3ReferenceCredits(resolution, durationSeconds ?? 0, {
        kie: wan3ReferenceOnKie(this.configService.get<string>('WAN3_REFERENCE_PROVIDER')),
      });
    }

    // dono 19/11 (TKT-291): imagem em 1K é gerada e cobrada como 2K; a estimativa usa a mesma regra
    const cost = await this.getCreditCost(generationType, liftImageResolution(generationType, resolution), hasAudio, modelVariant);

    let total = cost.creditsPerUnit;
    if (cost.isPerSecond && durationSeconds) {
      total = cost.creditsPerUnit * durationSeconds;
    }

    // Modelos Veo (THEAIMODELAB_FAST / THEAIMODELAB_QUALITY) cobram proporcional ao sampleCount.
    // Demais modelos mantêm a regra: 1-4 amostras custam o mesmo (preço de 1).
    const isVeoVideo =
      modelVariant === 'THEAIMODELAB_FAST' || modelVariant === 'THEAIMODELAB_QUALITY';
    const effectiveSamples = isVeoVideo
      ? sampleCount
      : sampleCount <= 4
        ? 1
        : sampleCount;
    return total * Math.max(effectiveSamples, 1);
  }

  // Pricing Gemini Omni Video — ancorado em VEO_MAX (~1408 cr/USD de custo KIE).
  // v5: reprecificado para ~70% de margem no pior plano (créditos = custo_USD × 3333 ≈ ×2,367 sobre v4).
  // Sem vídeo: varia por (resolution, duration). Com vídeo: flat por resolution.
  private static readonly OMNI_PRICING_NO_VIDEO: Record<string, Record<number, number>> = {
    RES_720P:  { 4: 1490, 6: 1990, 8: 2510, 10: 3010 },
    RES_1080P: { 4: 1490, 6: 1990, 8: 2510, 10: 3010 },
    RES_4K:    { 4: 3500, 6: 4000, 8: 4500, 10: 5000 },
  };
  private static readonly OMNI_PRICING_WITH_VIDEO: Record<string, number> = {
    RES_720P:  4000,
    RES_1080P: 4000,
    RES_4K:    5990,
  };

  private static calculateOmniCost(
    resolution: Resolution,
    durationSeconds: number | undefined,
    hasVideoInput: boolean,
  ): number {
    if (hasVideoInput) {
      const price = PlansService.OMNI_PRICING_WITH_VIDEO[resolution];
      if (!price) {
        throw new NotFoundException(
          `Pricing Gemini Omni (com vídeo) não encontrado para resolution=${resolution}`,
        );
      }
      return price;
    }

    const byDuration = PlansService.OMNI_PRICING_NO_VIDEO[resolution];
    const price = byDuration?.[durationSeconds ?? 0];
    if (!price) {
      throw new NotFoundException(
        `Pricing Gemini Omni (sem vídeo) não encontrado para resolution=${resolution} duration=${durationSeconds}s`,
      );
    }
    return price;
  }

  // Pricing Bytedance Seedance 2.0 — per-second, varia por (resolution, hasVideoInput).
  // Ancorado em VEO_MAX (~1408 cr/USD). "With video" = tem reference_video_urls.
  // v5: reprecificado para ~70% de margem no pior plano (créditos = custo_USD × 3333 ≈ ×2,367 sobre v4).
  private static readonly SEEDANCE_PRICING_NO_VIDEO: Record<string, number> = {
    RES_480P:   320,
    RES_720P:   685,
    RES_1080P: 1705,
  };
  private static readonly SEEDANCE_PRICING_WITH_VIDEO: Record<string, number> = {
    RES_480P:   190,
    RES_720P:   420,
    RES_1080P: 1040,
  };

  // Seedance 2.5 (KIE) — v6 (2026-10-14): a KIE passou a cobrar 1080p a US$ 0,79/s sem vídeo (158 cr/s) e
  // US$ 0,475/s com vídeo; o código assumia 0,57 / 0,3425. Demais tiers conferidos: sem vídeo 480p $0,14/s ·
  // 720p $0,315/s · 1080p $0,57/s; com vídeo $0,085 / $0,19 / $0,3425. Créditos = custo × 3333.
  private static readonly SEEDANCE_25_PRICING_NO_VIDEO: Record<string, number> = {
    RES_480P: 470,
    RES_720P: 1050,
    RES_1080P: 2650,
  };
  private static readonly SEEDANCE_25_PRICING_WITH_VIDEO: Record<string, number> = {
    RES_480P: 285,
    RES_720P: 635,
    RES_1080P: 1600,
  };

  private static calculateSeedance25Cost(
    resolution: string,
    durationSeconds: number | undefined,
    hasVideoInput: boolean,
    referenceSeconds: number,
  ): number {
    const pricing = hasVideoInput
      ? PlansService.SEEDANCE_25_PRICING_WITH_VIDEO
      : PlansService.SEEDANCE_25_PRICING_NO_VIDEO;
    const perSecond = pricing[resolution];
    if (!perSecond) {
      throw new NotFoundException(
        `Pricing Seedance 2.5 não encontrado para resolution=${resolution} (hasVideoInput=${hasVideoInput})`,
      );
    }
    return perSecond * ((durationSeconds ?? 5) + referenceSeconds);
  }

  private static calculateSeedanceCost(
    resolution: Resolution,
    durationSeconds: number | undefined,
    hasVideoInput: boolean,
    referenceSeconds: number,
  ): number {
    const pricing = hasVideoInput
      ? PlansService.SEEDANCE_PRICING_WITH_VIDEO
      : PlansService.SEEDANCE_PRICING_NO_VIDEO;
    const perSecond = pricing[resolution];
    if (!perSecond) {
      throw new NotFoundException(
        `Pricing Seedance não encontrado para resolution=${resolution} (hasVideoInput=${hasVideoInput})`,
      );
    }
    const seconds = (durationSeconds ?? 5) + referenceSeconds;
    return perSecond * seconds;
  }

  async findAllPackages() {
    const packages = await this.prisma.creditPackage.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: 'asc' },
    });
    return packages.map((p) => this.overridePriceId(p, PACKAGE_PRICE_ENV, 'name'));
  }

  async findPackageById(id: string) {
    const pkg = await this.prisma.creditPackage.findUnique({
      where: { id },
    });

    if (!pkg) {
      throw new NotFoundException('Pacote de créditos não encontrado');
    }

    return this.overridePriceId(pkg, PACKAGE_PRICE_ENV, 'name');
  }

  /**
   * Resolve o PlanPrice para a moeda do usuário. Fallback: USD.
   */
  async resolvePlanPrice(
    planId: string,
    userCurrency: string,
  ): Promise<{ currency: string; priceCents: number; stripePriceId: string }> {
    const currency = userCurrency.toUpperCase();
    const primary = await this.prisma.planPrice.findUnique({
      where: { planId_currency: { planId, currency } },
    });
    if (primary?.isActive) return primary;

    if (currency !== 'USD') {
      const usd = await this.prisma.planPrice.findUnique({
        where: { planId_currency: { planId, currency: 'USD' } },
      });
      if (usd?.isActive) return usd;
    }

    throw new NotFoundException(
      `Preço não configurado para plano ${planId} em ${currency} ou USD`,
    );
  }

  /**
   * Resolve o CreditPackagePrice para a moeda do usuário. Fallback: USD.
   *
   * `matchedRequested` indica se a linha retornada é da moeda pedida (true) ou se
   * caiu no fallback USD (false). Usado pelos endpoints para esconder pacotes que
   * não têm preço na moeda pedida (ex.: BRL sem oferta Cakto ainda cadastrada).
   */
  async resolvePackagePrice(
    creditPackageId: string,
    userCurrency: string,
  ): Promise<{
    currency: string;
    priceCents: number;
    stripePriceId: string;
    checkoutUrl: string | null;
    matchedRequested: boolean;
  }> {
    const currency = userCurrency.toUpperCase();
    const primary = await this.prisma.creditPackagePrice.findUnique({
      where: { creditPackageId_currency: { creditPackageId, currency } },
    });
    if (primary?.isActive) {
      return {
        currency: primary.currency,
        priceCents: primary.priceCents,
        stripePriceId: primary.stripePriceId,
        checkoutUrl: primary.checkoutUrl,
        matchedRequested: true,
      };
    }

    if (currency !== 'USD') {
      const usd = await this.prisma.creditPackagePrice.findUnique({
        where: { creditPackageId_currency: { creditPackageId, currency: 'USD' } },
      });
      if (usd?.isActive) {
        return {
          currency: usd.currency,
          priceCents: usd.priceCents,
          stripePriceId: usd.stripePriceId,
          checkoutUrl: usd.checkoutUrl,
          matchedRequested: false,
        };
      }
    }

    throw new NotFoundException(
      `Preço não configurado para pacote ${creditPackageId} em ${currency} ou USD`,
    );
  }
}
