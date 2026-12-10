import { SkipThrottle } from '@nestjs/throttler';
import {
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators';
import { CaktoWebhookService } from './cakto-webhook.service';

@ApiTags('webhooks')
// postback de gateway chega em rajada do mesmo IP (retentativas, Black November): o limite global de 30/min por IP
// recusaria venda paga. A autenticação continua (token/assinatura conferido no serviço).
@SkipThrottle()
@Controller('api/v1/webhooks')
export class CaktoWebhookController {
  private readonly logger = new Logger(CaktoWebhookController.name);

  constructor(private readonly caktoWebhookService: CaktoWebhookService) {}

  @Public()
  @Post('cakto')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cakto webhook endpoint (assinatura BRL → ativa/renova/revoga)' })
  async caktoWebhook(
    @Body() payload: any,
    @Headers() headers: Record<string, string>,
    @Query('secret') querySecret?: string,
  ) {
    // só o que identifica a venda, como no controller da Perfect Pay (TKT-054)
    this.logger.log(
      `Cakto webhook received: evento ${payload?.event ?? 'n/a'}, venda ${payload?.data?.refId ?? payload?.data?.id ?? 'n/a'}, ` +
        `status ${payload?.data?.status ?? 'n/a'}`,
    );
    const result = await this.caktoWebhookService.handle(
      payload,
      headers,
      querySecret,
    );
    return { received: true, ...result };
  }
}
