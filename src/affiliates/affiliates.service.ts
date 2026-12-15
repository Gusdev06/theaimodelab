import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PixKeyType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StripeService } from '../payments/stripe.service';
import { EmailService } from '../email/email.service';
import { CreateAffiliateDto } from './dto/create-affiliate.dto';
import { UpdateAffiliateDto } from './dto/update-affiliate.dto';
import { UpdatePixKeyDto } from './dto/update-pix-key.dto';
import { UpdatePayoutDto } from './dto/update-payout.dto';
import { MarkEarningsPaidDto } from './dto/mark-paid.dto';
import { AffiliateDiscountScope } from '@prisma/client';
import {
  EarningCurrencySlice,
  resolveEarningCurrency,
  summarizeByCurrency,
} from './affiliate-currency';
import { maskCustomerName, maskEmail } from './mask-email';
import { resolveAffiliateRecurringWindow } from './affiliate-recurring';
import {
  PayoutData,
  PayoutInput,
  resolvePayout,
  resolveSelfServiceCommissionPercent,
} from './affiliate-payout';
import {
  AFFILIATE_EARNING_LEVEL_DIRECT,
  AFFILIATE_EARNING_LEVEL_PARENT,
  DIRECT_LEVEL_WHERE,
  resolveSecondLevelPercent,
} from './affiliate-second-level';
import {
  PACK_SALE_ORDER,
  PACK_SALE_SELECT,
  PackSaleRecord,
  PackSaleRow,
  findPackSalesBodyError,
  mergeNewestFirstPage,
  packCurrencySlices,
  packEarningView,
  packSaleChanged,
  summarizePackSales,
  summarizePackTotals,
  toPackSaleRecord,
} from './affiliate-pack-sales';
import { SyncPackSalesDto } from './dto/sync-pack-sales.dto';

/** Dias até a comissão pendente ficar disponível para saque (janela de reembolso). */
const AFFILIATE_MATURATION_DAYS = 30;

/** Menor código que o autoatendimento cria. */
const MIN_AFFILIATE_CODE_LENGTH = 4;

/** Níveis acima conferidos ao ligar um pai: barra ciclo e árvore funda demais. */
const AFFILIATE_PARENT_MAX_DEPTH = 10;

type AffiliateCurrencySlice = EarningCurrencySlice & { affiliateId: string };

@Injectable()
export class AffiliatesService {
  private readonly logger = new Logger(AffiliatesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripeService: StripeService,
    private readonly emailService: EmailService,
  ) {}

  async create(dto: CreateAffiliateDto) {
    const code = dto.code.toUpperCase();

    const existing = await this.prisma.affiliate.findUnique({
      where: { code },
    });
    // Código de indicação de usuário também conta: senão o afiliado novo passaria a receber pelo link de outra pessoa.
    const usedByReferral = await this.prisma.referralCode.findUnique({ where: { code }, select: { id: true } });
    if (existing || usedByReferral) {
      throw new ConflictException(`Código "${code}" já está em uso`);
    }

    // Sem pai explícito e com conta ligada: o pai é quem trouxe a pessoa (referredByCode), a mesma regra do
    // autoatendimento. Os formulários do cockpit (/program, /earn) criam por aqui e o 2º nível se perdia (14/12).
    const parentAffiliateId = dto.parentAffiliateCode
      ? await this.resolveParentAffiliateId(dto.parentAffiliateCode, null)
      : await this.resolveParentFromUserReferral(dto.userId);

    const affiliate = await this.prisma.affiliate.create({
      data: {
        name: dto.name,
        code,
        commissionPercent: dto.commissionPercent ?? 30,
        userId: dto.userId ?? null,
        discountPercent: dto.discountPercent ?? null,
        discountAppliesTo: dto.discountAppliesTo ?? AffiliateDiscountScope.FIRST_PURCHASE,
        ...(parentAffiliateId && { parentAffiliateId }),
      },
    });

    if (dto.discountPercent && dto.discountPercent > 0) {
      try {
        const { couponId, promotionCodeId } = await this.stripeService.createAffiliateCoupon(
          affiliate.id,
          code,
          dto.discountPercent,
        );
        return this.prisma.affiliate.update({
          where: { id: affiliate.id },
          data: { stripeCouponId: couponId, stripePromotionCodeId: promotionCodeId },
        });
      } catch (err) {
        // Rollback: remove afiliado se nao conseguiu criar cupom
        await this.prisma.affiliate.delete({ where: { id: affiliate.id } });
        throw err;
      }
    }

    return affiliate;
  }

  async findAll() {
    const affiliates = await this.prisma.affiliate.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { earnings: true, children: true } },
        user: { select: { id: true, email: true, name: true } },
        parent: { select: { code: true } },
      },
    });

    if (affiliates.length === 0) return [];

    // Single aggregated query to avoid N+1 (estourava o pool do Supabase em session mode)
    const grouped = await this.prisma.affiliateEarning.groupBy({
      by: ['affiliateId', 'status'],
      where: { affiliateId: { in: affiliates.map((a) => a.id) } },
      _sum: { commissionCents: true },
    });

    const totalsByAffiliate = new Map<string, { total: number; pending: number }>();
    for (const row of grouped) {
      const current = totalsByAffiliate.get(row.affiliateId) ?? { total: 0, pending: 0 };
      const amount = row._sum.commissionCents ?? 0;
      current.total += amount;
      if (row.status === 'PENDING') current.pending += amount;
      totalsByAffiliate.set(row.affiliateId, current);
    }

    // Single query to count referred users per affiliate code
    const referralRows = await this.prisma.user.groupBy({
      by: ['referredByCode'],
      where: { referredByCode: { in: affiliates.map((a) => a.code) } },
      _count: { _all: true },
    });

    const referredUsersByCode = new Map<string, number>();
    for (const row of referralRows) {
      if (row.referredByCode) {
        referredUsersByCode.set(row.referredByCode, row._count._all);
      }
    }

    const currencySlices = await this.loadCurrencySlices({
      affiliateId: { in: affiliates.map((a) => a.id) },
    });

    return affiliates.map((affiliate) => {
      const totals = totalsByAffiliate.get(affiliate.id) ?? { total: 0, pending: 0 };
      return {
        ...affiliate,
        totalEarningsCents: totals.total,
        pendingEarningsCents: totals.pending,
        byCurrency: summarizeByCurrency(
          currencySlices.filter((slice) => slice.affiliateId === affiliate.id),
        ),
        referralsCount: affiliate._count.earnings,
        referredUsersCount: referredUsersByCode.get(affiliate.code) ?? 0,
        parentAffiliateCode: affiliate.parent?.code ?? null,
        childrenCount: affiliate._count.children,
      };
    });
  }

  async findById(id: string) {
    const affiliate = await this.prisma.affiliate.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, email: true, name: true } },
        parent: { select: { code: true } },
        _count: { select: { children: true } },
      },
    });

    if (!affiliate) {
      throw new NotFoundException('Afiliado não encontrado');
    }

    return {
      ...affiliate,
      parentAffiliateCode: affiliate.parent?.code ?? null,
      childrenCount: affiliate._count.children,
    };
  }

  async getEarnings(affiliateId: string) {
    const affiliateRow = await this.prisma.affiliate.findUnique({
      where: { id: affiliateId },
      include: {
        parent: { select: { code: true } },
        _count: { select: { children: true } },
      },
    });
    if (!affiliateRow) {
      throw new NotFoundException('Afiliado não encontrado');
    }
    const affiliate = {
      ...affiliateRow,
      parentAffiliateCode: affiliateRow.parent?.code ?? null,
      childrenCount: affiliateRow._count.children,
    };

    const earnings = await this.prisma.affiliateEarning.findMany({
      where: { affiliateId },
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, email: true, name: true } },
        payment: { select: { id: true, type: true, amountCents: true, currency: true, createdAt: true } },
      },
    });

    const totals = await this.prisma.affiliateEarning.aggregate({
      where: { affiliateId },
      _sum: { commissionCents: true, amountCents: true },
    });

    const pendingTotals = await this.prisma.affiliateEarning.aggregate({
      where: { affiliateId, status: 'PENDING' },
      _sum: { commissionCents: true },
    });

    const paidTotals = await this.prisma.affiliateEarning.aggregate({
      where: { affiliateId, status: 'PAID' },
      _sum: { commissionCents: true },
    });

    const byCurrency = summarizeByCurrency(await this.loadCurrencySlices({ affiliateId }));

    return {
      affiliate,
      // Comissão antiga não tem nível gravado: conta como direta.
      earnings: earnings.map((earning) => ({ ...earning, level: earning.level ?? AFFILIATE_EARNING_LEVEL_DIRECT })),
      summary: {
        totalRevenueCents: totals._sum.amountCents ?? 0,
        totalCommissionCents: totals._sum.commissionCents ?? 0,
        pendingCommissionCents: pendingTotals._sum.commissionCents ?? 0,
        paidCommissionCents: paidTotals._sum.commissionCents ?? 0,
        byCurrency,
      },
    };
  }

  async markEarningsPaid(dto: MarkEarningsPaidDto) {
    const { earningIds, receiptBase64, receiptFilename, receiptMimeType } = dto;

    // Capture earnings + affiliate info before updating (so we can group by affiliate for email)
    const earnings = await this.prisma.affiliateEarning.findMany({
      where: { id: { in: earningIds }, status: 'PENDING' },
      select: {
        id: true,
        commissionCents: true,
        currency: true,
        createdAt: true,
        payment: { select: { currency: true } },
        affiliate: {
          select: {
            id: true,
            name: true,
            pixKey: true,
            pixKeyType: true,
            payoutMethod: true,
            user: { select: { email: true, name: true } },
          },
        },
      },
    });

    const result = await this.prisma.affiliateEarning.updateMany({
      where: {
        id: { in: earningIds },
        status: 'PENDING',
      },
      data: {
        status: 'PAID',
        paidAt: new Date(),
      },
    });

    // Um e-mail por afiliado e por moeda: somar centavos de real com centavos de dólar daria um valor que não existe.
    const byAffiliate = new Map<
      string,
      {
        email: string;
        name: string;
        currency: string;
        payoutMethod: string | null;
        totalCents: number;
        count: number;
      }
    >();

    for (const earning of earnings) {
      const email = earning.affiliate.user?.email;
      if (!email) {
        this.logger.warn(
          `Skipping payment email for affiliate ${earning.affiliate.id} — no linked user email`,
        );
        continue;
      }
      const currency = resolveEarningCurrency(earning.currency, earning.payment?.currency);
      const groupKey = `${earning.affiliate.id}:${currency}`;
      const current = byAffiliate.get(groupKey) ?? {
        email,
        name: earning.affiliate.user?.name || earning.affiliate.name,
        currency,
        payoutMethod: earning.affiliate.payoutMethod ?? null,
        totalCents: 0,
        count: 0,
      };
      current.totalCents += earning.commissionCents;
      current.count += 1;
      byAffiliate.set(groupKey, current);
    }

    const attachment =
      receiptBase64 && receiptFilename
        ? {
            filename: receiptFilename,
            content: receiptBase64,
            contentType: receiptMimeType,
          }
        : undefined;

    await Promise.all(
      // lote só com comissão 0 (produto que não comissiona) não vira e-mail de pagamento
      Array.from(byAffiliate.values()).filter((info) => info.totalCents > 0).map((info) =>
        this.emailService.sendAffiliatePaymentEmail({
          to: info.email,
          name: info.name,
          totalCents: info.totalCents,
          earningsCount: info.count,
          currency: info.currency,
          payoutMethod: info.payoutMethod,
          attachment,
        }),
      ),
    );

    return { updated: result.count };
  }

  async update(id: string, dto: UpdateAffiliateDto) {
    const affiliate = await this.prisma.affiliate.findUnique({
      where: { id },
    });
    if (!affiliate) {
      throw new NotFoundException('Afiliado não encontrado');
    }

    const parentProvided = dto.parentAffiliateCode !== undefined;
    const parentAffiliateId = parentProvided && dto.parentAffiliateCode
      ? await this.resolveParentAffiliateId(dto.parentAffiliateCode, id)
      : null;

    const oldDiscount = affiliate.discountPercent ?? null;
    const discountProvided = dto.discountPercent !== undefined;
    const newDiscount = discountProvided ? dto.discountPercent : oldDiscount;
    const discountChanged = discountProvided && newDiscount !== oldDiscount;

    let newCouponId = affiliate.stripeCouponId;
    let newPromotionCodeId = affiliate.stripePromotionCodeId;

    if (discountChanged) {
      // Remove cupom antigo (se existir)
      if (affiliate.stripeCouponId || affiliate.stripePromotionCodeId) {
        await this.stripeService.removeAffiliateCoupon(
          affiliate.stripeCouponId,
          affiliate.stripePromotionCodeId,
        );
        newCouponId = null;
        newPromotionCodeId = null;
      }
      // Cria novo (se desconto > 0)
      if (newDiscount && newDiscount > 0) {
        const created = await this.stripeService.createAffiliateCoupon(
          affiliate.id,
          affiliate.code,
          newDiscount,
        );
        newCouponId = created.couponId;
        newPromotionCodeId = created.promotionCodeId;
      }
    }

    return this.prisma.affiliate.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.commissionPercent !== undefined && { commissionPercent: dto.commissionPercent }),
        ...(dto.userId !== undefined && { userId: dto.userId || null }),
        ...(discountProvided && { discountPercent: newDiscount ?? null }),
        ...(dto.discountAppliesTo !== undefined && { discountAppliesTo: dto.discountAppliesTo }),
        ...(discountChanged && {
          stripeCouponId: newCouponId,
          stripePromotionCodeId: newPromotionCodeId,
        }),
        ...(parentProvided && { parentAffiliateId }),
      },
      include: {
        user: { select: { id: true, email: true, name: true } },
      },
    });
  }

  /**
   * Código do pai (segundo nível) → id. 404 se não existir; 400 se for o próprio afiliado
   * ou se fechar ciclo (o pai não pode ser descendente do filho). Sobe no máximo
   * AFFILIATE_PARENT_MAX_DEPTH níveis: árvore mais funda que isso também é recusada.
   */
  private async resolveParentAffiliateId(parentAffiliateCode: string, selfId: string | null): Promise<string> {
    const code = parentAffiliateCode.trim().toUpperCase();
    const parent = await this.prisma.affiliate.findUnique({
      where: { code },
      select: { id: true, parentAffiliateId: true },
    });
    if (!parent) {
      throw new NotFoundException(`Afiliado pai "${code}" não encontrado`);
    }
    if (selfId && parent.id === selfId) {
      throw new BadRequestException('Um afiliado não pode ser pai de si mesmo');
    }

    let ancestorId = parent.parentAffiliateId;
    for (let depth = 1; ancestorId; depth++) {
      if (selfId && ancestorId === selfId) {
        throw new BadRequestException('Esse pai já é indicado deste afiliado (ciclo)');
      }
      if (depth >= AFFILIATE_PARENT_MAX_DEPTH) {
        throw new BadRequestException(
          `Árvore de afiliados com mais de ${AFFILIATE_PARENT_MAX_DEPTH} níveis não é permitida`,
        );
      }
      const ancestor = await this.prisma.affiliate.findUnique({
        where: { id: ancestorId },
        select: { parentAffiliateId: true },
      });
      ancestorId = ancestor?.parentAffiliateId ?? null;
    }

    return parent.id;
  }

  async toggleActive(id: string) {
    const affiliate = await this.prisma.affiliate.findUnique({
      where: { id },
    });
    if (!affiliate) {
      throw new NotFoundException('Afiliado não encontrado');
    }

    const nextActive = !affiliate.isActive;

    // Ativa/desativa promotion code no Stripe junto com o afiliado
    if (affiliate.stripePromotionCodeId) {
      await this.stripeService.setAffiliatePromotionCodeActive(
        affiliate.stripePromotionCodeId,
        nextActive,
      );
    }

    return this.prisma.affiliate.update({
      where: { id },
      data: { isActive: nextActive },
    });
  }

  async remove(id: string) {
    const affiliate = await this.prisma.affiliate.findUnique({
      where: { id },
      include: { _count: { select: { earnings: true } } },
    });
    if (!affiliate) {
      throw new NotFoundException('Afiliado não encontrado');
    }

    await this.prisma.affiliate.delete({ where: { id } });

    return {
      id,
      code: affiliate.code,
      deletedEarnings: affiliate._count.earnings,
    };
  }

  async createForUser(userId: string, dto: UpdatePayoutDto | UpdatePixKeyDto) {
    const existing = await this.prisma.affiliate.findFirst({
      where: { userId },
    });
    if (existing) {
      throw new ConflictException('Você já possui um link de afiliado');
    }

    const payout = this.requirePayout(dto);

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true, emailVerified: true, referredByCode: true },
    });
    if (!user) {
      throw new NotFoundException('Usuário não encontrado');
    }
    // Comissão é dinheiro: conta sem e-mail confirmado não vira afiliada (barra cadastro descartável em série).
    if (!user.emailVerified) {
      throw new ForbiddenException({
        message: 'Confirme seu e-mail antes de criar o link de afiliado',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }

    const commissionPercent = resolveSelfServiceCommissionPercent(
      process.env.AFFILIATE_SELF_SERVICE_PERCENT,
    );

    // Segundo nível: quem se cadastrou pelo link de um afiliado ativo vira filho dele.
    // Só por essa regra; o autoatendimento não escolhe pai.
    const parentAffiliateId = await this.resolveSelfServiceParentId(user.referredByCode, userId);

    const displayName = user.name?.trim() || user.email.split('@')[0];

    for (let attempt = 0; attempt < 8; attempt++) {
      const code = this.buildAffiliateCodeCandidate(user.name, user.email, attempt);
      // O código sai do nome, que a pessoa escolhe: um nome igual ao código de indicação de outro usuário
      // sequestraria o link dele (cadastro com código de afiliado ativo vira comissão em dinheiro).
      const usedByReferral = await this.prisma.referralCode.findUnique({ where: { code }, select: { id: true } });
      if (usedByReferral) continue;
      try {
        return await this.prisma.affiliate.create({
          data: {
            name: displayName,
            code,
            commissionPercent,
            userId,
            ...(parentAffiliateId && { parentAffiliateId }),
            ...this.payoutColumns(payout),
          },
        });
      } catch (err: unknown) {
        if (this.isUniqueConstraintError(err)) continue;
        throw err;
      }
    }

    throw new ConflictException('Não foi possível gerar um código único, tente novamente');
  }

  async updateMyPixKey(userId: string, dto: UpdatePixKeyDto) {
    const affiliate = await this.prisma.affiliate.findFirst({
      where: { userId },
    });
    if (!affiliate) {
      throw new NotFoundException('Você ainda não é afiliado');
    }
    this.assertAffiliateActive(affiliate);

    const payout = this.requirePayout({ payoutMethod: 'PIX', pixKey: dto.pixKey, pixKeyType: dto.pixKeyType });

    return this.prisma.affiliate.update({
      where: { id: affiliate.id },
      data: this.payoutColumns(payout),
      select: {
        id: true,
        pixKey: true,
        pixKeyType: true,
        payoutMethod: true,
      },
    });
  }

  /** Troca a forma de recebimento do afiliado logado (PIX, PayPal ou Wise). */
  async updateMyPayout(userId: string, dto: UpdatePayoutDto) {
    const affiliate = await this.prisma.affiliate.findFirst({
      where: { userId },
    });
    if (!affiliate) {
      throw new NotFoundException('Você ainda não é afiliado');
    }
    this.assertAffiliateActive(affiliate);

    const payout = this.requirePayout(dto);

    return this.prisma.affiliate.update({
      where: { id: affiliate.id },
      data: this.payoutColumns(payout),
      select: {
        id: true,
        payoutMethod: true,
        payoutEmail: true,
        pixKey: true,
        pixKeyType: true,
      },
    });
  }

  /** Pai pelo código com que a conta ligada se cadastrou; sem conta, sem código ou código que não é afiliado ativo: sem pai. */
  private async resolveParentFromUserReferral(userId: string | null | undefined): Promise<string | null> {
    if (!userId) return null;
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { referredByCode: true } });
    return this.resolveSelfServiceParentId(user?.referredByCode, userId);
  }

  private async resolveSelfServiceParentId(
    referredByCode: string | null | undefined,
    userId: string,
  ): Promise<string | null> {
    if (!referredByCode) return null;
    const parent = await this.prisma.affiliate.findUnique({
      where: { code: referredByCode },
      select: { id: true, userId: true, isActive: true },
    });
    if (!parent?.isActive) return null;
    if (parent.userId && parent.userId === userId) return null;
    return parent.id;
  }

  /** Afiliado desativado pelo admin não troca o destino do dinheiro (comissão pendente pode estar em análise). */
  private assertAffiliateActive(affiliate: { isActive?: boolean | null }): void {
    if (affiliate.isActive === false) {
      throw new ForbiddenException({
        message: 'Seu link de afiliado está desativado. Fale com o suporte para alterar o recebimento',
        code: 'AFFILIATE_INACTIVE',
      });
    }
  }

  /** O DTO já valida na rota; aqui é a mesma regra para quem chama o serviço direto. */
  private requirePayout(input: PayoutInput): PayoutData {
    const payout = resolvePayout(input);
    if (!payout.ok) {
      throw new BadRequestException(payout.reason);
    }
    return payout.data;
  }

  private payoutColumns(payout: PayoutData) {
    return {
      payoutMethod: payout.payoutMethod,
      payoutEmail: payout.payoutEmail,
      pixKey: payout.pixKey,
      pixKeyType: payout.pixKeyType as PixKeyType | null,
    };
  }

  private buildAffiliateCodeCandidate(name: string, email: string, attempt: number): string {
    const base =
      (name || email.split('@')[0])
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-zA-Z0-9]/g, '')
        .toUpperCase()
        .slice(0, 12) || 'USER';

    // Primeiro o nome limpo; depois, 4 dígitos para fugir de código repetido. Nome curto (Ana, Jo) já nasce com os dígitos:
    // o site e o link curto podem descartar código com menos de 4 caracteres, e a comissão se perderia.
    const suffix = attempt === 0 && base.length >= MIN_AFFILIATE_CODE_LENGTH ? '' : Math.floor(1000 + Math.random() * 9000).toString();
    return `${base}${suffix}`.slice(0, 20);
  }

  private isUniqueConstraintError(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code: unknown }).code === 'P2002'
    );
  }

  async getMyAffiliate(userId: string) {
    const affiliate = await this.prisma.affiliate.findFirst({
      where: { userId },
    });

    if (!affiliate) {
      return null;
    }

    const totals = await this.prisma.affiliateEarning.aggregate({
      where: { affiliateId: affiliate.id },
      _sum: { commissionCents: true, amountCents: true },
      _count: true,
    });

    const maturationDate = this.maturationCutoff();

    const pendingTotals = await this.prisma.affiliateEarning.aggregate({
      where: { affiliateId: affiliate.id, status: 'PENDING' },
      _sum: { commissionCents: true },
    });

    const availableTotals = await this.prisma.affiliateEarning.aggregate({
      where: {
        affiliateId: affiliate.id,
        status: 'PENDING',
        createdAt: { lte: maturationDate },
      },
      _sum: { commissionCents: true },
    });

    const maturingTotals = await this.prisma.affiliateEarning.aggregate({
      where: {
        affiliateId: affiliate.id,
        status: 'PENDING',
        createdAt: { gt: maturationDate },
      },
      _sum: { commissionCents: true },
    });

    const paidTotals = await this.prisma.affiliateEarning.aggregate({
      where: { affiliateId: affiliate.id, status: 'PAID' },
      _sum: { commissionCents: true },
    });

    const referredUsers = await this.prisma.user.count({
      where: { referredByCode: affiliate.code },
    });

    // Clientes distintos que já geraram comissão direta: indicado que só se cadastrou não conta, e o cliente de um afiliado
    // trazido (2º nível) não é cliente deste link. É a mesma conta do painel (me/stats).
    const payingUserRows = await this.prisma.affiliateEarning.groupBy({
      by: ['userId'],
      where: { affiliateId: affiliate.id, ...DIRECT_LEVEL_WHERE },
    });

    const packSales = await this.loadPackSales({ affiliateId: affiliate.id });
    const packTotals = summarizePackTotals(packSales);

    const byCurrency = summarizeByCurrency([
      ...(await this.loadCurrencySlices({ affiliateId: affiliate.id }, maturationDate)),
      ...packCurrencySlices(packSales),
    ]);

    const secondLevel = await this.loadSecondLevelSummary(affiliate.id, maturationDate);

    const earnings = mergeNewestFirstPage(
      await this.listEarningViews({ affiliateId: affiliate.id }, { take: 50 }),
      packSales.map(packEarningView),
      1,
      50,
    );

    return {
      affiliate: {
        id: affiliate.id,
        code: affiliate.code,
        name: affiliate.name,
        commissionPercent: affiliate.commissionPercent,
        isActive: affiliate.isActive,
        discountPercent: affiliate.discountPercent,
        discountAppliesTo: affiliate.discountAppliesTo,
        pixKey: affiliate.pixKey,
        pixKeyType: affiliate.pixKeyType,
        // Afiliado anterior a este campo só tem a chave Pix: conta como PIX.
        payoutMethod: affiliate.payoutMethod ?? (affiliate.pixKey ? 'PIX' : null),
        payoutEmail: affiliate.payoutEmail ?? null,
        createdAt: affiliate.createdAt,
      },
      summary: {
        referredUsers,
        // Os totais somam o Pack 300+ Prompts não cancelado (o cockpit paga; aqui é só para a afiliada ver).
        payingUsers: payingUserRows.length + packTotals.payingUsers,
        totalPayments: totals._count + packTotals.totalPayments,
        totalRevenueCents: (totals._sum.amountCents ?? 0) + packTotals.totalRevenueCents,
        totalCommissionCents: (totals._sum.commissionCents ?? 0) + packTotals.totalCommissionCents,
        pendingCommissionCents: (pendingTotals._sum.commissionCents ?? 0) + packTotals.pendingCommissionCents,
        availableCommissionCents: (availableTotals._sum.commissionCents ?? 0) + packTotals.availableCommissionCents,
        maturingCommissionCents: (maturingTotals._sum.commissionCents ?? 0) + packTotals.maturingCommissionCents,
        paidCommissionCents: (paidTotals._sum.commissionCents ?? 0) + packTotals.paidCommissionCents,
        maturationDays: AFFILIATE_MATURATION_DAYS,
        // Para o site dizer a verdade: se a renovação paga comissão e que a base é o valor líquido.
        commissionWindow: resolveAffiliateRecurringWindow(process.env.AFFILIATE_RECURRING_MONTHS),
        netOfFees: true,
        byCurrency,
        secondLevel,
        pack: summarizePackSales(packSales),
      },
      earnings,
    };
  }

  /** Vendas do Pack 300+ Prompts da afiliada, da mais nova para a mais antiga (poucas: lidas inteiras). */
  async loadPackSales(
    where: Prisma.AffiliatePackSaleWhereInput,
    page: { take?: number } = {},
  ): Promise<PackSaleRow[]> {
    return this.prisma.affiliatePackSale.findMany({
      where,
      orderBy: PACK_SALE_ORDER,
      select: PACK_SALE_SELECT,
      ...page,
    });
  }

  /**
   * Lista COMPLETA das vendas do Pack por afiliada, mandada pelo cockpit (que calcula e paga a comissão). Só exibição:
   * nada daqui entra no fechamento. Grava só o que mudou, numa transação; código sem afiliada pula a venda.
   */
  async syncPackSales(dto: SyncPackSalesDto) {
    const sales = dto.sales ?? [];
    const bodyError = findPackSalesBodyError(sales);
    if (bodyError) throw new BadRequestException(bodyError);

    return this.prisma.$transaction(async (tx) => {
      const codes = [...new Set(sales.map((sale) => sale.affiliateCode.toUpperCase()))];
      const affiliates =
        codes.length === 0
          ? []
          : await tx.affiliate.findMany({
              where: { OR: codes.map((code) => ({ code: { equals: code, mode: 'insensitive' as const } })) },
              select: { id: true, code: true },
            });
      // Dois códigos que só diferem em maiúsculas: vale o que já está em maiúsculas (o formato que a API cria).
      const affiliateIdByCode = new Map<string, string>();
      for (const affiliate of affiliates) {
        const key = affiliate.code.toUpperCase();
        if (!affiliateIdByCode.has(key) || affiliate.code === key) affiliateIdByCode.set(key, affiliate.id);
      }
      const unknownCodes = codes.filter((code) => !affiliateIdByCode.has(code));

      const records = sales.flatMap((sale) => {
        const affiliateId = affiliateIdByCode.get(sale.affiliateCode.toUpperCase());
        return affiliateId ? [toPackSaleRecord(sale, affiliateId)] : [];
      });

      // Lista vazia apagaria tudo: só com o pedido explícito.
      if (dto.replace && records.length === 0 && !dto.allowEmpty && (await tx.affiliatePackSale.count()) > 0) {
        throw new BadRequestException(
          'Nenhuma venda do Pack com afiliada conhecida: com replace, isso apagaria a tabela inteira (mande allowEmpty: true se for isso mesmo)',
        );
      }

      const saleRefs = records.map((record) => record.saleRef);
      const stored: PackSaleRecord[] =
        saleRefs.length === 0
          ? []
          : await tx.affiliatePackSale.findMany({
              where: { saleRef: { in: saleRefs } },
              select: { ...PACK_SALE_SELECT, affiliateId: true },
            });
      const storedByRef = new Map(stored.map((row) => [row.saleRef, row]));

      const created = records.filter((record) => !storedByRef.has(record.saleRef));
      if (created.length > 0) await tx.affiliatePackSale.createMany({ data: created });
      for (const record of records) {
        const previous = storedByRef.get(record.saleRef);
        if (!previous || !packSaleChanged(previous, record)) continue;
        const { saleRef, ...data } = record;
        await tx.affiliatePackSale.update({ where: { saleRef }, data });
      }

      const deleted = dto.replace
        ? (await tx.affiliatePackSale.deleteMany({ where: { saleRef: { notIn: saleRefs } } })).count
        : 0;

      return { received: sales.length, upserted: records.length, deleted, unknownCodes };
    });
  }

  /**
   * Comissões como o afiliado pode ver, da mais nova para a mais antiga: cliente sempre mascarado, sem id de usuário
   * nem de pagamento. É a mesma forma no GET me e na lista paginada do painel.
   */
  async listEarningViews(where: Prisma.AffiliateEarningWhereInput, page: { take: number; skip?: number }) {
    const earningRows = await this.prisma.affiliateEarning.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      ...page,
      select: {
        id: true,
        amountCents: true,
        commissionCents: true,
        currency: true,
        status: true,
        paidAt: true,
        createdAt: true,
        level: true,
        sourceEarningId: true,
        user: { select: { name: true, email: true } },
        payment: {
          select: {
            type: true,
            amountCents: true,
            currency: true,
            subscription: {
              select: { plan: { select: { name: true, slug: true } } },
            },
            creditPackage: {
              select: { name: true, credits: true },
            },
          },
        },
      },
    });

    const childCodeBySourceEarningId = await this.loadChildCodes(earningRows);

    // O afiliado vê quem comprou, mas não o nome completo nem o e-mail inteiro do cliente.
    return earningRows.map(({ sourceEarningId, ...earning }) => {
      const level = earning.level ?? AFFILIATE_EARNING_LEVEL_DIRECT;
      const childCode = sourceEarningId ? childCodeBySourceEarningId.get(sourceEarningId) : undefined;
      return {
        ...earning,
        level,
        currency: resolveEarningCurrency(earning.currency, earning.payment?.currency),
        user: earning.user
          ? { name: maskCustomerName(earning.user.name, earning.user.email), email: maskEmail(earning.user.email) }
          : earning.user,
        // Nível 2: de qual filho veio a comissão (só o código, nunca e-mail).
        ...(level === AFFILIATE_EARNING_LEVEL_PARENT && { fromAffiliate: { code: childCode ?? null } }),
      };
    });
  }

  /**
   * Resumo do segundo nível para o painel do afiliado. Os totais antigos (`totalCommissionCents`
   * etc.) seguem somando os dois níveis: o que se paga ao afiliado não muda.
   */
  private async loadSecondLevelSummary(affiliateId: string, maturationDate: Date) {
    const percent = resolveSecondLevelPercent(process.env.AFFILIATE_SECOND_LEVEL_PERCENT);
    const levelWhere: Prisma.AffiliateEarningWhereInput = {
      affiliateId,
      level: AFFILIATE_EARNING_LEVEL_PARENT,
    };

    // Em sequência, como o resto do arquivo: paralelo estoura o pool do Supabase em session mode.
    const childrenCount = await this.prisma.affiliate.count({ where: { parentAffiliateId: affiliateId } });
    const totals = await this.prisma.affiliateEarning.aggregate({
      where: levelWhere,
      _sum: { commissionCents: true },
    });
    const slices = await this.loadCurrencySlices(levelWhere, maturationDate);

    return {
      enabled: percent > 0,
      percent,
      childrenCount,
      commissionCents: totals._sum.commissionCents ?? 0,
      byCurrency: summarizeByCurrency(slices),
    };
  }

  /** Código do filho de cada comissão de nível 2 (pela comissão direta que a originou). */
  private async loadChildCodes(
    rows: Array<{ level: number | null; sourceEarningId: string | null }>,
  ): Promise<Map<string, string>> {
    const sourceIds = rows
      .filter((row) => row.level === AFFILIATE_EARNING_LEVEL_PARENT && row.sourceEarningId)
      .map((row) => row.sourceEarningId as string);
    if (sourceIds.length === 0) return new Map();

    const sources = await this.prisma.affiliateEarning.findMany({
      where: { id: { in: sourceIds } },
      select: { id: true, affiliate: { select: { code: true } } },
    });
    return new Map(sources.map((source) => [source.id, source.affiliate.code]));
  }

  /** Comissão criada até esta data já passou da janela de reembolso. */
  maturationCutoff(): Date {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - AFFILIATE_MATURATION_DAYS);
    return cutoff;
  }

  /**
   * Fatias de comissão por afiliado, moeda, status e maturação, para o `byCurrency`.
   * Tudo sai agregado do banco. Comissão antiga (sem moeda gravada) usa a moeda do
   * pagamento ligado: primeiro as moedas que existem entre esses pagamentos (poucas),
   * depois uma soma por moeda. Nenhuma comissão é lida linha a linha.
   */
  async loadCurrencySlices(
    where: Prisma.AffiliateEarningWhereInput,
    maturationDate: Date = this.maturationCutoff(),
  ): Promise<AffiliateCurrencySlice[]> {
    const slices: AffiliateCurrencySlice[] = [];
    const maturationWindows = [
      { matured: true, createdAt: { lte: maturationDate } },
      { matured: false, createdAt: { gt: maturationDate } },
    ];

    for (const { matured, createdAt } of maturationWindows) {
      const groups = await this.prisma.affiliateEarning.groupBy({
        by: ['affiliateId', 'currency', 'status'],
        where: { ...where, currency: { not: null }, createdAt },
        _sum: { amountCents: true, commissionCents: true },
      });
      for (const group of groups) {
        slices.push({
          affiliateId: group.affiliateId,
          currency: group.currency,
          status: group.status,
          matured,
          amountCents: group._sum.amountCents ?? 0,
          commissionCents: group._sum.commissionCents ?? 0,
        });
      }
    }

    const legacyWhere: Prisma.AffiliateEarningWhereInput = { ...where, currency: null };
    const legacyPaymentCurrencies = await this.prisma.payment.groupBy({
      by: ['currency'],
      where: { affiliateEarnings: { some: legacyWhere } },
    });

    for (const { currency: paymentCurrency } of legacyPaymentCurrencies) {
      for (const { matured, createdAt } of maturationWindows) {
        const groups = await this.prisma.affiliateEarning.groupBy({
          by: ['affiliateId', 'status'],
          where: { ...legacyWhere, payment: { currency: paymentCurrency }, createdAt },
          _sum: { amountCents: true, commissionCents: true },
        });
        for (const group of groups) {
          slices.push({
            affiliateId: group.affiliateId,
            currency: null,
            paymentCurrency,
            status: group.status,
            matured,
            amountCents: group._sum.amountCents ?? 0,
            commissionCents: group._sum.commissionCents ?? 0,
          });
        }
      }
    }

    return slices;
  }

  async getReferredUsers(affiliateId: string) {
    const affiliate = await this.prisma.affiliate.findUnique({
      where: { id: affiliateId },
    });
    if (!affiliate) {
      throw new NotFoundException('Afiliado não encontrado');
    }

    const users = await this.prisma.user.findMany({
      where: { referredByCode: affiliate.code },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        email: true,
        createdAt: true,
        subscriptions: {
          where: { status: 'ACTIVE' },
          take: 1,
          select: {
            plan: { select: { name: true, slug: true } },
          },
        },
      },
    });

    return users.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      createdAt: u.createdAt,
      plan: u.subscriptions[0]?.plan?.name ?? 'Free',
    }));
  }

  async getDashboard() {
    const totalAffiliates = await this.prisma.affiliate.count();
    const activeAffiliates = await this.prisma.affiliate.count({
      where: { isActive: true },
    });

    const totalEarnings = await this.prisma.affiliateEarning.aggregate({
      _sum: { commissionCents: true, amountCents: true },
      _count: true,
    });

    const pendingEarnings = await this.prisma.affiliateEarning.aggregate({
      where: { status: 'PENDING' },
      _sum: { commissionCents: true },
    });

    const paidEarnings = await this.prisma.affiliateEarning.aggregate({
      where: { status: 'PAID' },
      _sum: { commissionCents: true },
    });

    const referredUsers = await this.prisma.user.count({
      where: { referredByCode: { not: null } },
    });

    const byCurrency = summarizeByCurrency(await this.loadCurrencySlices({}));

    return {
      totalAffiliates,
      activeAffiliates,
      referredUsers,
      totalPayments: totalEarnings._count,
      totalRevenueCents: totalEarnings._sum.amountCents ?? 0,
      totalCommissionCents: totalEarnings._sum.commissionCents ?? 0,
      pendingCommissionCents: pendingEarnings._sum.commissionCents ?? 0,
      paidCommissionCents: paidEarnings._sum.commissionCents ?? 0,
      byCurrency,
    };
  }
}
