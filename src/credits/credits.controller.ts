import {
  Controller,
  Get,
  Post,
  Body,
  Query,
  Req,
  UsePipes,
  ValidationPipe,
  GoneException,
  HttpCode,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { CreditsService } from './credits.service';
import { DailyCreditsService } from './daily-credits.service';
import { FreeFixService } from './free-fix.service';
import { CurrentUser } from '../common/decorators';
import { Public } from '../common/decorators/public.decorator';
import { PaginationDto } from '../common/dto/pagination.dto';
import { CreditBalanceResponseDto } from './dto/credit-balance-response.dto';
import { CreditTransactionResponseDto } from './dto/credit-transaction-response.dto';
import { EstimateCostDto, EstimateCostResponseDto } from './dto/estimate-cost.dto';
import { PurchaseCreditsDto } from './dto/purchase-credits.dto';
import { PaginatedResponseDto } from '../common/dto/paginated-response.dto';
import { PlansService } from '../plans/plans.service';
import { StripeService } from '../payments/stripe.service';
import { PrismaService } from '../prisma/prisma.service';
import { MetaConversionsService } from '../meta/meta-conversions.service';
import { CheckoutCodesService } from '../checkout-codes/checkout-codes.service';
import { entryPackageNames, hasEntryPackage, withoutEntryPackages } from './entry-packages';
import { capSeedreamResolution } from '../generations/unlocked-resolution';
import {
  inSubscribersOnlyArm,
  lockPackagesForNonSubscribers,
  resolvePacksSubscribersOnlyPct,
} from '../plans/candy-vitrine';

@ApiTags('credits')
@ApiBearerAuth()
@Controller('api/v1/credits')
export class CreditsController {
  constructor(
    private readonly creditsService: CreditsService,
    private readonly dailyCredits: DailyCreditsService,
    private readonly plansService: PlansService,
    private readonly stripeService: StripeService,
    private readonly prisma: PrismaService,
    private readonly metaConversionsService: MetaConversionsService,
    private readonly checkoutCodes: CheckoutCodesService,
    private readonly freeFix: FreeFixService,
  ) {}

  @Get('balance')
  @ApiOperation({ summary: 'Saldo detalhado de créditos (plan + bonus)' })
  @ApiResponse({
    status: 200,
    description: 'Saldo retornado com sucesso',
    type: CreditBalanceResponseDto,
  })
  async getBalance(
    @CurrentUser('sub') userId: string,
  ): Promise<CreditBalanceResponseDto> {
    return this.creditsService.getBalance(userId);
  }

  @Get('daily')
  @ApiOperation({ summary: 'Status dos créditos de hoje (resgate diário, dia UTC)' })
  @ApiResponse({ status: 200, description: '{ enabled, amount, claimedToday, streakDays }' })
  async getDailyStatus(@CurrentUser('sub') userId: string) {
    return this.dailyCredits.getStatus(userId);
  }

  @Post('daily/claim')
  @HttpCode(200)
  @ApiOperation({ summary: 'Resgata os créditos de hoje (1x por dia UTC)' })
  @ApiResponse({ status: 200, description: '{ granted, streakDays, balance }' })
  @ApiResponse({ status: 404, description: 'Recurso desligado (DAILY_CREDITS_AMOUNT=0)' })
  @ApiResponse({ status: 409, description: 'Já resgatado hoje' })
  async claimDaily(@CurrentUser('sub') userId: string) {
    return this.dailyCredits.claim(userId);
  }

  @Get('transactions')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Histórico de transações de créditos (paginado)' })
  @ApiResponse({
    status: 200,
    description: 'Transações retornadas com sucesso',
  })
  async getTransactions(
    @CurrentUser('sub') userId: string,
    @Query() pagination: PaginationDto,
  ): Promise<PaginatedResponseDto<CreditTransactionResponseDto>> {
    return this.creditsService.getTransactions(userId, pagination);
  }

  @Get('packages')
  @ApiOperation({ summary: 'Lista pacotes de créditos disponíveis' })
  async getPackages(
    @CurrentUser('sub') userId: string,
    @Query('currency') currencyQuery?: string,
    @Req() req?: { headers?: Record<string, unknown> },
  ) {
    let resolvedCurrency = currencyQuery?.toUpperCase();
    if (!resolvedCurrency) {
      const user = await this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { currency: true },
      });
      resolvedCurrency = user.currency;
    }
    const packages = await this.buildPackagesForCurrency(resolvedCurrency!, true, req?.headers);
    const withArmLinks = await this.applyCaktoUsdArm(userId, packages, resolvedCurrency!, req?.headers);
    const visible = await this.hideEntryPackagesFromPayers(userId, withArmLinks);
    return this.lockPackagesForArmB(userId, visible);
  }

  /** A/B do checkout da Cakto em US$ (CAKTO_USD_PACKS_PCT, padrão 0 = lista igual): só troca o link do pacote. */
  private async applyCaktoUsdArm<T extends { id: string; currency: string; checkoutUrl?: string | null }>(
    userId: string,
    packages: T[],
    currency: string,
    headers?: Record<string, unknown>,
  ): Promise<T[]> {
    const links = await this.checkoutCodes.caktoUsdPackageLinks(userId, headers, currency);
    if (links.size === 0) return packages;
    return packages.map((pkg) =>
      pkg.currency === 'USD' && links.has(pkg.id) ? { ...pkg, checkoutUrl: links.get(pkg.id) } : pkg,
    );
  }

  /**
   * candy-vitrine L28 (molde OurDream: só assinante compra moeda). A/B por hash do userId com
   * PACKS_SUBSCRIBERS_ONLY_PCT (padrão 0 = desligado, lista igual). No braço B, conta sem plano pago
   * ativo vê só o pacote de entrada comprável; os outros voltam com locked:true e sem link.
   */
  private async lockPackagesForArmB<T extends { name: string; checkoutUrl?: string | null }>(
    userId: string,
    packages: T[],
  ): Promise<(T & { locked?: boolean })[]> {
    const pct = resolvePacksSubscribersOnlyPct();
    if (!inSubscribersOnlyArm(userId, pct)) return packages;
    // Sem ENTRY_PACKAGE_NAMES não existe o pacote que fica comprável: não tranca nada (o braço B perderia toda a venda).
    const entryNames = entryPackageNames();
    if (entryNames.size === 0) return packages;
    const paidPlan = await this.prisma.subscription.findFirst({
      where: { userId, status: 'ACTIVE', plan: { slug: { not: 'free' } } },
      select: { id: true },
    });
    return paidPlan ? packages : lockPackagesForNonSubscribers(packages, entryNames);
  }

  /** Pacote de entrada (env ENTRY_PACKAGE_NAMES) só aparece para quem nunca pagou nada. */
  private async hideEntryPackagesFromPayers<T extends { name: string }>(
    userId: string,
    packages: T[],
  ): Promise<T[]> {
    const entryNames = entryPackageNames();
    if (!hasEntryPackage(packages, entryNames)) return packages;
    const firstPaid = await this.prisma.payment.findFirst({
      where: { userId, status: 'COMPLETED', amountCents: { gt: 0 } },
      select: { id: true },
    });
    return firstPaid ? withoutEntryPackages(packages, entryNames) : packages;
  }

  @Public()
  @Get('packages/public')
  @ApiOperation({ summary: 'Lista pacotes de créditos (público, sem autenticação)' })
  async getPackagesPublic(
    @Query('currency') currencyQuery?: string,
    @Req() req?: { headers?: Record<string, unknown> },
  ) {
    const resolvedCurrency = (currencyQuery ?? 'BRL').toUpperCase();
    return this.buildPackagesForCurrency(resolvedCurrency, false, req?.headers);
  }

  /**
   * Monta a vitrine de pacotes na moeda pedida.
   *
   * Currency-aware como os planos: BRL usa o link de checkout da Cakto (que só
   * existe quando o CreditPackage tem `caktoOfferCode` cadastrado). Quando a moeda
   * pedida NÃO for atendida (ex.: BRL sem oferta Cakto → cairia no fallback USD)
   * o pacote é OMITIDO da lista, para o front esconder a seção se a lista vier
   * vazia. Para as demais moedas (USD/EUR) o comportamento original é mantido.
   */
  private async buildPackagesForCurrency(
    requestedCurrency: string,
    includeStripePriceId: boolean,
    headers?: Record<string, unknown>,
  ) {
    const currency = requestedCurrency.toUpperCase();
    const packages = await this.creditsService.getPackages();
    // Link da marca do site que pediu (Funvmake com produtos próprios); sem ele, o de sempre.
    const brandLinks = await this.checkoutCodes.storefrontLinks(headers, currency, 'package');
    const results = await Promise.all(
      packages.map(async (pkg) => {
        let priceCents = pkg.priceCents;
        let resolvedCurrency = 'BRL';
        let checkoutUrl = pkg.checkoutUrl;
        let matchedRequested = false;
        try {
          const resolved = await this.plansService.resolvePackagePrice(pkg.id, currency);
          priceCents = resolved.priceCents;
          resolvedCurrency = resolved.currency;
          matchedRequested = resolved.matchedRequested;
          // BRL (Cakto) exige o checkout da própria moeda — SEM fallback para o
          // do pacote (PerfectPay/USD), senão o guard abaixo nunca dispara e o
          // usuário BR veria preço em R$ com checkout em dólar.
          checkoutUrl =
            currency === 'BRL'
              ? (resolved.checkoutUrl ?? null)
              : (resolved.checkoutUrl ?? pkg.checkoutUrl);
        } catch {
          return null;
        }
        checkoutUrl = brandLinks.get(pkg.id) ?? checkoutUrl;

        // BRL só aparece se houver preço BRL de verdade E link de checkout Cakto.
        // Sem offer code cadastrado → checkoutUrl NULL → não mostra o pacote em BRL.
        if (currency === 'BRL' && (!matchedRequested || !checkoutUrl)) {
          return null;
        }

        return {
          id: pkg.id,
          name: pkg.name,
          credits: pkg.credits,
          priceCents,
          currency: resolvedCurrency,
          isActive: pkg.isActive,
          sortOrder: pkg.sortOrder,
          ...(includeStripePriceId ? { stripePriceId: pkg.stripePriceId } : {}),
          checkoutUrl,
          createdAt: pkg.createdAt,
        };
      }),
    );
    return results.filter((p): p is NonNullable<typeof p> => p !== null);
  }

  @Post('purchase')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: '[DESCONTINUADO] Compra de créditos avulsos — assine um plano mensal' })
  @ApiResponse({ status: 410, description: 'Compra de créditos avulsos descontinuada' })
  async purchaseCredits(
    @CurrentUser('sub') _userId: string,
    @Body() _dto: PurchaseCreditsDto,
  ): Promise<{ checkoutUrl: string }> {
    // Compra de créditos avulsos descontinuada: monetização é 100% assinatura
    // mensal (ver GET /api/v1/plans). Retorna erro claro para clients legados.
    throw new GoneException(
      'A compra de créditos avulsos foi descontinuada. Assine um plano mensal.',
    );
  }

  @Post('estimate')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Calcula custo de uma geração antes de executar' })
  @ApiResponse({
    status: 200,
    description: 'Estimativa calculada com sucesso',
    type: EstimateCostResponseDto,
  })
  async estimateCost(
    @CurrentUser('sub') userId: string,
    @Body() dto: EstimateCostDto,
  ): Promise<EstimateCostResponseDto> {
    const estimate = await this.creditsService.estimateCost(
      userId,
      dto.type,
      dto.resolution,
      dto.durationSeconds,
      dto.hasAudio,
      dto.sampleCount,
      dto.modelVariant,
      dto.freeGenerationType,
      dto.hasVideoInput,
      dto.model,
      dto.referenceVideoSeconds,
    );
    if (!dto.fix_of_generation_id) return estimate;

    // 1ª correção grátis do Unlocked: mesma regra da cobrança em generate-image (4K do Unlocked conta como 2K)
    const freeFix = await this.freeFix.checkEligibility(userId, dto.fix_of_generation_id, {
      type: dto.type,
      model: dto.model ?? null,
      modelVariant: dto.modelVariant ?? null,
      resolution: capSeedreamResolution(dto.resolution, { model: dto.model, modelVariant: dto.modelVariant }),
    });
    if (!freeFix.eligible) return { ...estimate, freeFix: false };
    return { ...estimate, creditsRequired: 0, hasSufficientBalance: true, freeFix: true };
  }
}
