import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AFFILIATE_CLICK_EVENT } from '../analytics/reserved-events';
import { PrismaService } from '../prisma/prisma.service';
import { RecordAffiliateClickDto } from './dto/record-affiliate-click.dto';

/** Rede do clique quando o link veio sem rede (/r/CODIGO). */
export const DEFAULT_CLICK_NET = 'link';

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
  constructor(private readonly prisma: PrismaService) {}

  /** Grava o clique sem IP, sem user agent e sem usuário. Código que não é de afiliado ativo não grava nada. */
  async record(click: RecordAffiliateClickDto): Promise<void> {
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
}
