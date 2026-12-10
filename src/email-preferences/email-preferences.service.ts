import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import { unsubscribeSecret, verifyUnsubscribe } from './unsubscribe-token.util';

/** Descadastro de e-mail que não tem conta (analytics_events); a campanha confere antes de enviar. */
export const EMAIL_UNSUBSCRIBE_EVENT = 'email_unsubscribe';

@Injectable()
export class EmailPreferencesService {
  private readonly logger = new Logger(EmailPreferencesService.name);
  private readonly secret: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    this.secret = unsubscribeSecret((key) => this.config.get<string>(key));
  }

  /** O link é nosso (token bate com o e-mail)? Não muda nada na conta. */
  isValidLink(email: string, token: string): boolean {
    // parâmetro repetido na URL chega como lista
    if (typeof email !== 'string' || typeof token !== 'string') return false;
    const normalized = email.trim().toLowerCase();
    return normalized !== '' && verifyUnsubscribe(normalized, token, this.secret);
  }

  /**
   * Verifica o token e marca o usuário como opt-out de marketing.
   * Retorna true se o token era válido (idempotente — re-clicar não quebra).
   */
  async unsubscribe(email: string, token: string): Promise<boolean> {
    if (!this.isValidLink(email, token)) return false;
    const normalized = email.trim().toLowerCase();
    // updateMany não estoura se o email não existir — mantém idempotente/seguro.
    const res = await this.prisma.user.updateMany({
      where: { email: { equals: normalized, mode: 'insensitive' } },
      data: { marketingOptOut: true },
    });
    // Campanha por lista também chega em quem comprou e ainda não tem conta: o descadastro dela fica aqui.
    if (res.count === 0) {
      await this.prisma.analyticsEvent.create({
        data: { eventName: EMAIL_UNSUBSCRIBE_EVENT, payload: { email: normalized } },
      });
    }
    this.logger.log(`Descadastro de marketing pelo link: ${res.count} conta(s)`);
    return true;
  }
}
