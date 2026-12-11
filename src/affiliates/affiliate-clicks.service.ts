import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AFFILIATE_CLICK_EVENT } from '../analytics/reserved-events';
import { PrismaService } from '../prisma/prisma.service';
import { RecordAffiliateClickDto } from './dto/record-affiliate-click.dto';

/** Rede do clique quando o link veio sem rede (/r/CODIGO). */
export const DEFAULT_CLICK_NET = 'link';

/**
 * Cliques aceitos por código a cada minuto. Fica bem acima de um link que viralizou e impede que um código só ocupe o
 * banco: o funis já filtra repetição e robô antes de chamar.
 */
export const MAX_CLICKS_PER_CODE_PER_MINUTE = 300;

const LANG_RE = /^[a-z]{2}(-[a-z]{2})?$/;
const COUNTRY_RE = /^[A-Z0-9]{2}$/;

/** Filtro dos cliques de um código em analytics_events. */
export function affiliateClickWhere(
  code: string,
): Prisma.AnalyticsEventWhereInput {
  return {
    eventName: AFFILIATE_CLICK_EVENT,
    payload: { path: ['code'], equals: code },
  };
}

@Injectable()
export class AffiliateClicksService {
  private currentMinute = 0;
  private readonly clicksThisMinute = new Map<string, number>();

  constructor(private readonly prisma: PrismaService) {}

  /** Grava o clique sem IP, sem user agent e sem usuário. Código que não é de afiliado ativo não grava nada. */
  async record(click: RecordAffiliateClickDto): Promise<void> {
    if (this.isOverLimit(click.code)) {
      throw new HttpException('Cliques demais neste código', HttpStatus.TOO_MANY_REQUESTS);
    }

    const affiliate = await this.prisma.affiliate.findUnique({
      where: { code: click.code },
      select: { isActive: true },
    });
    if (!affiliate?.isActive) return;

    // Idioma ou país ilegível não derruba o clique: só fica em branco.
    const lang = (click.lang ?? '').toLowerCase();
    const country = (click.country ?? '').toUpperCase();

    await this.prisma.analyticsEvent.create({
      data: {
        userId: null,
        eventName: AFFILIATE_CLICK_EVENT,
        action: click.net || DEFAULT_CLICK_NET,
        payload: {
          code: click.code,
          lang: LANG_RE.test(lang) ? lang : null,
          country: COUNTRY_RE.test(country) ? country : null,
        },
      },
    });
  }

  /** Antes de qualquer consulta: passou do teto, nem chega ao banco. A contagem do minuto anterior é jogada fora. */
  private isOverLimit(code: string): boolean {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== this.currentMinute) {
      this.currentMinute = minute;
      this.clicksThisMinute.clear();
    }
    const count = (this.clicksThisMinute.get(code) ?? 0) + 1;
    this.clicksThisMinute.set(code, count);
    return count > MAX_CLICKS_PER_CODE_PER_MINUTE;
  }
}
