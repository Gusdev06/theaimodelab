import { Controller, Get, NotFoundException, Param, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser, Public } from '../common/decorators';
import { CuriosityLockService, type CuriosityLockStatus } from './curiosity-lock.service';

const PREVIEW_FILE = /^([a-f0-9]{24})\.jpg$/;

@ApiTags('growth')
@ApiBearerAuth()
@Controller('api/v1/growth')
export class CuriosityLockController {
  constructor(private readonly curiosityLock: CuriosityLockService) {}

  /** Paywall de curiosidade (L02): a conta está no 1º resultado e nunca pagou? Só leitura. */
  @Get('curiosity-lock')
  @ApiOperation({ summary: 'Elegibilidade do card de mídia trancada após o 1º resultado' })
  @ApiResponse({ status: 200, description: '{ eligible, completedGenerations, abBucket, variant, mediaUrl, mediaIsVideo }' })
  async status(@CurrentUser('sub') userId: string): Promise<CuriosityLockStatus> {
    return this.curiosityLock.statusFor(userId);
  }

  /**
   * Prévia já borrada no servidor (JPEG pequeno) da mídia do acervo. Pública porque o <img> não manda o token; o que
   * sai é só forma e cor, nunca o arquivo original nem o link dele.
   */
  @Public()
  @Get('curiosity-lock/preview/:file')
  @ApiOperation({ summary: 'Prévia borrada da mídia do acervo do card de curiosidade' })
  @ApiResponse({ status: 200, description: 'image/jpeg' })
  async preview(@Param('file') file: string, @Res() res: Response): Promise<void> {
    const token = PREVIEW_FILE.exec(String(file ?? ''))?.[1];
    const image = token ? await this.curiosityLock.previewFor(token) : null;
    if (!image) throw new NotFoundException();
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Robots-Tag', 'noindex');
    res.send(image);
  }
}
