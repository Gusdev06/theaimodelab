import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';
import { AdminThrottle } from '../../common/decorators/admin-throttle.decorator';
import { AdminAttributionService } from './admin-attribution.service';
import {
  CAKTO_DAYS_MAX,
  isAttributionBuyersEndpointOn,
  parseAttributionHashes,
  parseCaktoDays,
} from './attribution-buyers';

/** R01/R05 · só leitura. Desligar: ATTRIBUTION_BUYERS_ENDPOINT=off (responde 404). */
@ApiTags('admin')
@ApiBearerAuth()
@AdminThrottle()
@Controller('api/v1/admin/attribution')
@UseGuards(RolesGuard)
@Roles('ADMIN')
export class AdminAttributionController {
  constructor(
    private readonly service: AdminAttributionService,
    private readonly configService: ConfigService,
  ) {}

  @Post('buyers')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Origem do cadastro e da isca por sha256 do e-mail + pagamentos fora da Perfect Pay (só leitura, sem e-mail/nome/id)',
  })
  @ApiQuery({ name: 'caktoDays', required: false, description: `1 a ${CAKTO_DAYS_MAX}, padrão 30` })
  async getBuyers(@Body() body: unknown, @Query('caktoDays') caktoDaysRaw?: string) {
    if (
      !isAttributionBuyersEndpointOn({
        ATTRIBUTION_BUYERS_ENDPOINT: this.configService.get<string>('ATTRIBUTION_BUYERS_ENDPOINT'),
      })
    ) {
      throw new NotFoundException();
    }
    const parsedHashes = parseAttributionHashes(body);
    if (!parsedHashes.ok) throw new BadRequestException(parsedHashes.error);
    const parsedDays = parseCaktoDays(caktoDaysRaw);
    if (!parsedDays.ok) throw new BadRequestException(parsedDays.error);
    return this.service.getBuyers(parsedHashes.hashes, parsedDays.days);
  }
}
