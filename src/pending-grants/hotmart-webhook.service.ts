import {
  BadRequestException,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailService } from '../email/email.service';
import { resolveBuyerLocale } from './buyer-locale';
import { WebhookLogsService } from '../webhook-logs/webhook-logs.service';
import {
  hublaDefaultBundle,
  PendingGrantsService,
  perfectpayCourseBundle,
} from './pending-grants.service';

/**
 * HOTMART_BUNDLE=pack (14/12/2026): a conta da Hotmart vende o Pack 300+ (isca) com afiliados, então a venda ganha o
 * MESMO bundle do Pack da Perfect Pay (38 gerações) e o e-mail de acesso do Pack. Vazio = o de sempre (6, Hubla).
 */
export function hotmartSellsPack(raw: string | undefined | null): boolean {
  return String(raw ?? '').trim().toLowerCase() === 'pack';
}

/**
 * Payload da Hotmart (v2.0.0):
 *
 *   {
 *     id: 'evt_xxx',
 *     event: 'PURCHASE_APPROVED',
 *     version: '2.0.0',
 *     data: {
 *       buyer: { email: '...', name: '...' },
 *       purchase: { transaction: 'HP...', status: 'APPROVED', ... },
 *       ...
 *     },
 *     hottok: 'xxxxx'
 *   }
 *
 * A autenticação é feita comparando o `hottok` (body ou header `x-hotmart-hottok`)
 * com o valor configurado em `HOTMART_HOTTOK`.
 */
@Injectable()
export class HotmartWebhookService {
  private readonly logger = new Logger(HotmartWebhookService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly pendingGrantsService: PendingGrantsService,
    private readonly webhookLogs: WebhookLogsService,
    private readonly emailService: EmailService,
  ) {}

  async handle(
    payload: any,
    headers?: Record<string, string>,
  ): Promise<{ processed: boolean; reason?: string }> {
    this.verifyHottok(payload, headers);

    const eventType = this.extractEventType(payload);
    const externalEventId = this.extractEventId(payload, headers);
    const email = this.extractEmail(payload);

    await this.webhookLogs.create(
      'hotmart',
      eventType ?? 'unknown',
      externalEventId,
      payload,
    );

    if (!this.isPaidEvent(eventType)) {
      return { processed: false, reason: `ignored event: ${eventType}` };
    }

    if (!email) {
      throw new BadRequestException('Email do comprador não encontrado no payload');
    }

    const { created } = await this.pendingGrantsService.createPending({
      email,
      // C20: PP_BUNDLE_LIVE_TYPES=on troca o tipo morto por SEEDREAM_LITE nos dois bundles
      bundle: hotmartSellsPack(this.configService.get<string>('HOTMART_BUNDLE'))
        ? perfectpayCourseBundle({ PP_BUNDLE_LIVE_TYPES: this.configService.get<string>('PP_BUNDLE_LIVE_TYPES') })
        : hublaDefaultBundle(),
      source: 'hotmart',
      externalEventId,
    });

    this.logger.log(
      `Hotmart ${eventType} for ${email} — pending grant ${created ? 'created' : 'already existed'}`,
    );

    if (created) {
      const buyerName = this.extractName(payload);
      // Idioma da compradora pelo país e pela moeda (B-08: antes saía sempre em inglês).
      const locale = resolveBuyerLocale({
        countries: [
          payload?.data?.buyer?.address?.country_iso,
          payload?.data?.buyer?.address?.country,
          payload?.data?.purchase?.checkout_country?.iso,
          payload?.buyer?.country,
        ],
        currencies: [
          payload?.data?.purchase?.price?.currency_value,
          payload?.data?.purchase?.original_offer_price?.currency_value,
          payload?.currency,
        ],
      });
      const variant = hotmartSellsPack(this.configService.get<string>('HOTMART_BUNDLE')) ? 'course' : 'basic';
      await this.emailService.sendPendingGrantsEmail(email, buyerName, locale, variant);
    }

    return { processed: true };
  }

  private extractName(payload: any): string | null {
    const candidate =
      payload?.data?.buyer?.name ??
      payload?.data?.subscriber?.name ??
      payload?.buyer?.name ??
      payload?.name ??
      null;

    if (!candidate || typeof candidate !== 'string') return null;
    const trimmed = candidate.trim();
    return trimmed.length > 0 ? trimmed.split(/\s+/)[0] : null;
  }

  private verifyHottok(
    payload: any,
    headers?: Record<string, string>,
  ): void {
    const expected = this.configService.get<string>('HOTMART_HOTTOK');
    if (!expected) {
      // Sem token o webhook ficava ABERTO: qualquer POST criava acesso grátis
      // (mesmo buraco do TKT-101 no PP/Cakto). Agora falha fechado; só em
      // desenvolvimento, com HOTMART_WEBHOOK_ALLOW_UNAUTHENTICATED=true, passa sem conferir.
      if (this.configService.get<string>('HOTMART_WEBHOOK_ALLOW_UNAUTHENTICATED') === 'true') {
        this.logger.warn('HOTMART_HOTTOK not configured — token check skipped (HOTMART_WEBHOOK_ALLOW_UNAUTHENTICATED=true)');
        return;
      }
      this.logger.error('HOTMART_HOTTOK não configurado — webhook recusado');
      throw new UnauthorizedException('Hotmart webhook token not configured');
    }

    const received =
      headers?.['x-hotmart-hottok'] ??
      headers?.['X-Hotmart-Hottok'] ??
      payload?.hottok ??
      null;

    if (received !== expected) {
      throw new UnauthorizedException('Invalid Hotmart hottok');
    }
  }

  private isPaidEvent(eventType: string | null): boolean {
    if (!eventType) return false;
    const normalized = eventType.toUpperCase();
    return (
      normalized === 'PURCHASE_APPROVED' ||
      normalized === 'PURCHASE_COMPLETE'
    );
  }

  private extractEventType(payload: any): string | null {
    return payload?.event ?? payload?.type ?? null;
  }

  private extractEventId(
    payload: any,
    headers?: Record<string, string>,
  ): string | null {
    const idempotencyHeader =
      headers?.['x-hotmart-idempotency'] ??
      headers?.['X-Hotmart-Idempotency'];
    if (idempotencyHeader) return idempotencyHeader;

    return (
      payload?.id ??
      payload?.data?.purchase?.transaction ??
      payload?.event_id ??
      null
    );
  }

  private extractEmail(payload: any): string | null {
    const candidate =
      payload?.data?.buyer?.email ??
      payload?.data?.subscriber?.email ??
      payload?.buyer?.email ??
      payload?.email ??
      null;

    if (!candidate || typeof candidate !== 'string') return null;
    return candidate.trim().toLowerCase();
  }
}
