import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../common/decorators';
import { EmailPreferencesService } from './email-preferences.service';

type Locale = 'en' | 'es' | 'pt-BR';

const COPY: Record<Locale, { ask: string; askSub: string; confirm: string; ok: string; okSub: string; bad: string }> = {
  en: {
    ask: 'Unsubscribe from marketing emails?',
    askSub: 'Account and billing emails will still be sent.',
    confirm: 'Unsubscribe',
    ok: "You're unsubscribed",
    okSub: "You won't receive marketing emails from The AI Model Lab anymore. Account and billing emails will still be sent.",
    bad: 'This unsubscribe link is invalid or expired.',
  },
  es: {
    ask: '¿Darte de baja de los correos de marketing?',
    askSub: 'Los correos de cuenta y facturación se seguirán enviando.',
    confirm: 'Darme de baja',
    ok: 'Te diste de baja',
    okSub: 'Ya no recibirás correos de marketing de The AI Model Lab. Los correos de cuenta y facturación se seguirán enviando.',
    bad: 'Este enlace para darse de baja no es válido o expiró.',
  },
  'pt-BR': {
    ask: 'Sair dos e-mails de marketing?',
    askSub: 'E-mails de conta e cobrança continuam sendo enviados.',
    confirm: 'Descadastrar',
    ok: 'Você foi descadastrado',
    okSub: 'Você não vai mais receber emails de marketing da The AI Model Lab. Emails de conta e cobrança continuam sendo enviados.',
    bad: 'Este link de descadastro é inválido ou expirou.',
  },
};

function resolveLocale(l?: string): Locale {
  const v = (l || '').toLowerCase();
  if (v.startsWith('pt')) return 'pt-BR';
  if (v.startsWith('es')) return 'es';
  return 'en';
}

function page(title: string, body: string, action = ''): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background:#f9f9f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:60px 20px;"><tr><td align="center">
<table role="presentation" width="480" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:8px;max-width:480px;"><tr><td style="padding:40px;text-align:center;">
<h1 style="margin:0 0 12px;font-size:22px;color:#1a1a1a;">${title}</h1>
<p style="margin:0;font-size:15px;color:#555;line-height:1.6;">${body}</p>${action}
</td></tr></table></td></tr></table></body></html>`;
}

function confirmButton(label: string, query: URLSearchParams): string {
  const action = `?${query.toString()}`.replace(/&/g, '&amp;');
  return `<form method="post" action="${action}" style="margin:24px 0 0;"><button type="submit" style="border:0;border-radius:8px;background:#1a1a1a;color:#fff;font-size:15px;font-weight:600;padding:14px 28px;cursor:pointer;">${label}</button></form>`;
}

@ApiTags('email')
@Controller('api/v1/email')
export class EmailPreferencesController {
  constructor(private readonly service: EmailPreferencesService) {}

  /**
   * Link visível no rodapé do email. Só pergunta: antivírus e leitores de e-mail abrem os links sozinhos, e abrir não
   * pode descadastrar ninguém.
   */
  @Public()
  @Get('unsubscribe')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @ApiOperation({ summary: 'Descadastro de marketing (link do rodapé)' })
  unsubscribeGet(
    @Query('e') email: string,
    @Query('t') token: string,
    @Query('l') locale?: string,
  ): string {
    const resolved = resolveLocale(locale);
    const c = COPY[resolved];
    if (!this.service.isValidLink(email, token)) return page(c.bad, '');
    const query = new URLSearchParams({ e: email, t: token, l: resolved, page: '1' });
    return page(c.ask, c.askSub, confirmButton(c.confirm, query));
  }

  /** Descadastra: botão da página (`page=1`, responde HTML) ou o one-click do Gmail/Apple (RFC 8058, responde JSON). */
  @Public()
  @Post('unsubscribe')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Descadastro one-click (List-Unsubscribe-Post)' })
  async unsubscribePost(
    @Query('e') email: string,
    @Query('t') token: string,
    @Res({ passthrough: true }) res: Response,
    @Query('l') locale?: string,
    @Query('page') showPage?: string,
  ): Promise<{ success: boolean } | string> {
    const ok = await this.service.unsubscribe(email, token);
    if (showPage !== '1') return { success: ok };
    const c = COPY[resolveLocale(locale)];
    res.type('html');
    return ok ? page(c.ok, c.okSub) : page(c.bad, '');
  }
}
