import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import {
  caktoPaymentOf,
  signupOriginOf,
  type BuyerAttribution,
  type CaktoPaymentAttribution,
  type CaktoPaymentRow,
  type SignupOriginRow,
} from './attribution-buyers';

type BuyerRow = SignupOriginRow & { h: string };

export interface AttributionBuyersResponse {
  buyers: BuyerAttribution[];
  cakto: CaktoPaymentAttribution[];
  caktoDays: number;
}

/**
 * Só leitura (molde: `taml-ops/rotina/depto-rastreio/livro-origem.mjs`). O hash do e-mail é calculado no Postgres
 * (sha256 de lower(trim(email))), então nenhum e-mail sai do banco nem da resposta.
 */
@Injectable()
export class AdminAttributionService {
  constructor(private readonly prisma: PrismaService) {}

  async getBuyers(hashes: string[], caktoDays: number): Promise<AttributionBuyersResponse> {
    const [buyerRows, caktoRows] = await Promise.all([
      this.prisma.$queryRaw<BuyerRow[]>`
        WITH v AS (SELECT DISTINCT unnest(${hashes}::text[]) AS h),
        uh AS (
          SELECT DISTINCT ON (x.h) x.h, x.created_at, x.utm_source, x.utm_medium, x.utm_campaign,
                 x.fbclid, x.fbc, x.gclid, x.referrer
          FROM (
            SELECT encode(sha256(convert_to(lower(trim(u.email)), 'UTF8')), 'hex') AS h, u.created_at,
                   u.utm_source, u.utm_medium, u.utm_campaign, u.fbclid, u.fbc, u.gclid, u.referrer
            FROM users u
          ) x
          WHERE x.h = ANY(${hashes}::text[])
          ORDER BY x.h, x.created_at
        ),
        g AS (
          SELECT y.h, min(y.created_at) AS first_at, (array_agg(y.source ORDER BY y.created_at))[1] AS source
          FROM (
            SELECT encode(sha256(convert_to(lower(trim(pg.email)), 'UTF8')), 'hex') AS h, pg.created_at, pg.source
            FROM pending_free_generation_grants pg
          ) y
          WHERE y.h = ANY(${hashes}::text[])
          GROUP BY y.h
        )
        SELECT v.h, uh.created_at AS signup_at, uh.utm_source, uh.utm_medium, uh.utm_campaign,
               uh.fbclid, uh.fbc, uh.gclid, uh.referrer, g.source AS isca_source, g.first_at AS isca_first_at
        FROM v
        LEFT JOIN uh ON uh.h = v.h
        LEFT JOIN g ON g.h = v.h
      `,
      this.prisma.$queryRaw<CaktoPaymentRow[]>`
        WITH g AS (
          SELECT y.h, min(y.created_at) AS first_at, (array_agg(y.source ORDER BY y.created_at))[1] AS source
          FROM (
            SELECT encode(sha256(convert_to(lower(trim(pg.email)), 'UTF8')), 'hex') AS h, pg.created_at, pg.source
            FROM pending_free_generation_grants pg
          ) y
          GROUP BY y.h
        )
        SELECT p.provider, p.amount_cents, p.currency, p.created_at,
               CASE
                 WHEN p.type::text = 'SUBSCRIPTION' AND EXISTS (
                   SELECT 1 FROM payments q
                   WHERE q.user_id = p.user_id AND q.status::text = 'COMPLETED' AND q.type::text = 'SUBSCRIPTION'
                     AND q.created_at < p.created_at AND q.subscription_id IS NOT DISTINCT FROM p.subscription_id
                 ) THEN 'renovacao'
                 WHEN p.type::text = 'SUBSCRIPTION' THEN 'assinatura_nova'
                 ELSE 'pacote'
               END AS kind,
               p.metadata -> 'origin' AS gateway_origin,
               u.created_at AS signup_at, u.utm_source, u.utm_medium, u.utm_campaign,
               u.fbclid, u.fbc, u.gclid, u.referrer, g.source AS isca_source, g.first_at AS isca_first_at
        FROM payments p
        JOIN users u ON u.id = p.user_id
        LEFT JOIN g ON g.h = encode(sha256(convert_to(lower(trim(u.email)), 'UTF8')), 'hex')
        WHERE p.status::text = 'COMPLETED'
          AND p.provider <> 'perfectpay'
          AND p.created_at >= now() - make_interval(days => ${caktoDays}::int)
        ORDER BY p.created_at
      `,
    ]);

    return {
      buyers: buyerRows.map((row) => ({ h: row.h, ...signupOriginOf(row) })),
      cakto: caktoRows.map(caktoPaymentOf),
      caktoDays,
    };
  }
}
