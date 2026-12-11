import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  CurrentUser,
  JwtPayload,
} from '../common/decorators/current-user.decorator';
import { AffiliatePortalService } from './affiliate-portal.service';
import {
  AffiliateCommissionsQueryDto,
  AffiliateReferralsQueryDto,
  AffiliateReportsQueryDto,
} from './dto/affiliate-portal-query.dto';

/** Listas que o painel baixa inteiras no CSV, página por página: com os 30 por minuto da API, a 31ª falharia. */
const CSV_LIST_THROTTLE = { default: { limit: 120, ttl: 60_000 } };

/** Telas do painel do afiliado logado. Quem não é afiliado recebe 404 com code "not_affiliate". */
@ApiTags('affiliates')
@ApiBearerAuth()
@Controller('api/v1/affiliates/me')
export class AffiliatePortalController {
  constructor(private readonly portalService: AffiliatePortalService) {}

  @Get('stats')
  @ApiOperation({ summary: 'Cliques, indicados e clientes do afiliado logado' })
  async getStats(@CurrentUser() user: JwtPayload) {
    return this.portalService.getStats(user.sub);
  }

  @Get('referrals')
  @Throttle(CSV_LIST_THROTTLE)
  @ApiOperation({
    summary: 'Indicados do afiliado logado, com o cliente mascarado',
  })
  async getReferrals(
    @CurrentUser() user: JwtPayload,
    @Query() query: AffiliateReferralsQueryDto,
  ) {
    return this.portalService.getReferrals(user.sub, query);
  }

  @Get('commissions')
  @Throttle(CSV_LIST_THROTTLE)
  @ApiOperation({ summary: 'Comissões do afiliado logado' })
  async getCommissions(
    @CurrentUser() user: JwtPayload,
    @Query() query: AffiliateCommissionsQueryDto,
  ) {
    return this.portalService.getCommissions(user.sub, query);
  }

  @Get('payouts')
  @ApiOperation({
    summary: 'Pagamentos já feitos e o que falta receber, por moeda',
  })
  async getPayouts(@CurrentUser() user: JwtPayload) {
    return this.portalService.getPayouts(user.sub);
  }

  @Get('reports')
  @ApiOperation({
    summary: 'Relatório do afiliado logado por dia ou mês (UTC)',
  })
  async getReports(
    @CurrentUser() user: JwtPayload,
    @Query() query: AffiliateReportsQueryDto,
  ) {
    return this.portalService.getReports(user.sub, query);
  }
}
