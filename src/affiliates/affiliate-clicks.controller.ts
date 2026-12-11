import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../common/decorators/public.decorator';
import { AffiliateClickKeyGuard } from './affiliate-click-key.guard';
import { AffiliateClicksService } from './affiliate-clicks.service';
import { RecordAffiliateClickDto } from './dto/record-affiliate-click.dto';

/**
 * Cliques do link curto (/r/CODIGO), mandados pelo servidor dos funis. Fora do limite por IP: os cliques de todos os
 * afiliados chegam do mesmo IP, e o teto de 30 por minuto jogaria fora justamente o dia em que um link viraliza. O teto
 * daqui é por código (AffiliateClicksService).
 */
@ApiTags('affiliates')
@Controller('api/v1/affiliates/clicks')
export class AffiliateClicksController {
  constructor(private readonly clicksService: AffiliateClicksService) {}

  @Public()
  @SkipThrottle()
  @UseGuards(AffiliateClickKeyGuard)
  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Registra um clique no link do afiliado (só o servidor dos funis)',
  })
  async recordClick(@Body() dto: RecordAffiliateClickDto): Promise<void> {
    await this.clicksService.record(dto);
  }
}
