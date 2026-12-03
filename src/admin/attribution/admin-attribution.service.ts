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
 *
 * Custo: a 1ª query precisa do sha256 de cada linha de users e de pending_free_generation_grants (não há coluna de
 * hash e esta frente não migra o banco); o casamento com os hashes pedidos é um JOIN no CTE `v` (hash join), não um
 * `= ANY(array)` linha a linha. A 2ª query parte só dos pagamentos da janela e casa a isca pelo e-mail normalizado
 * desses compradores, sem hash. Rodar o livro fora do pico e 1 vez por dia.
 *
 * O bloco `cakto` traz TODO pagamento COMPLETED cujo provider não é `perfectpay` (cakto, stripe, asaas...). Cada item
 * leva `provider`: o consumidor (livro/cockpit) filtra `provider === 'cakto'` para somar venda Cakto. O nome do campo
 * fica por contrato com o livro. O `kind: 'renovacao'` é inferido (SUBSCRIPTION COMPLETED anterior na mesma
 * subscription_id): uma reassinatura que reaproveite a mesma subscription_id também conta como renovação.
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
          JOIN v ON v.h = x.h
          ORDER BY x.h, x.created_at
        ),
        g AS (
          SELECT y.h, min(y.created_at) AS first_at, (array_agg(y.source ORDER BY y.created_at))[1] AS source
          FROM (
            SELECT encode(sha256(convert_to(lower(trim(pg.email)), 'UTF8')), 'hex') AS h, pg.created_at, pg.source
            FROM pending_free_generation_grants pg
          ) y
          JOIN v ON v.h = y.h
          GROUP BY y.h
        )
        SELECT v.h, uh.created_at AS signup_at, uh.utm_source, uh.utm_medium, uh.utm_campaign,
               uh.fbclid, uh.fbc, uh.gclid, uh.referrer, g.source AS isca_source, g.first_at AS isca_first_at
        FROM v
        LEFT JOIN uh ON uh.h = v.h
        LEFT JOIN g ON g.h = v.h
      `,
      this.prisma.$queryRaw<CaktoPaymentRow[]>`
        WITH pw AS (
          SELECT p.user_id, p.subscription_id, p.provider, p.amount_cents, p.currency, p.created_at, p.type, p.metadata
          FROM payments p
          WHERE p.status::text = 'COMPLETED'
            AND p.provider <> 'perfectpay'
            AND p.created_at >= now() - make_interval(days => ${caktoDays}::int)
        ),
        pe AS (
          SELECT DISTINCT lower(trim(u.email)) AS e
          FROM pw JOIN users u ON u.id = pw.user_id
        ),
        g AS (
          SELECT lower(trim(pg.email)) AS e, min(pg.created_at) AS first_at,
                 (array_agg(pg.source ORDER BY pg.created_at))[1] AS source
          FROM pending_free_generation_grants pg
          JOIN pe ON pe.e = lower(trim(pg.email))
          GROUP BY lower(trim(pg.email))
        )
        SELECT pw.provider, pw.amount_cents, pw.currency, pw.created_at,
               CASE
                 WHEN pw.type::text = 'SUBSCRIPTION' AND EXISTS (
                   SELECT 1 FROM payments q
                   WHERE q.user_id = pw.user_id AND q.status::text = 'COMPLETED' AND q.type::text = 'SUBSCRIPTION'
                     AND q.created_at < pw.created_at AND q.subscription_id IS NOT DISTINCT FROM pw.subscription_id
                 ) THEN 'renovacao'
                 WHEN pw.type::text = 'SUBSCRIPTION' THEN 'assinatura_nova'
                 ELSE 'pacote'
               END AS kind,
               pw.metadata -> 'origin' AS gateway_origin,
               u.created_at AS signup_at, u.utm_source, u.utm_medium, u.utm_campaign,
               u.fbclid, u.fbc, u.gclid, u.referrer, g.source AS isca_source, g.first_at AS isca_first_at
        FROM pw
        JOIN users u ON u.id = pw.user_id
        LEFT JOIN g ON g.e = lower(trim(u.email))
        ORDER BY pw.created_at
      `,
    ]);

    return {
      buyers: buyerRows.map((row) => ({ h: row.h, ...signupOriginOf(row) })),
      cakto: caktoRows.map(caktoPaymentOf),
      caktoDays,
    };
  }
}
