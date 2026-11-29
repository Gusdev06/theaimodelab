import { Prisma } from '@prisma/client';
import { PACK_SALE_LIVE_SOURCES, isCockpitIscaSource, markProductCodeOf } from '../pending-grants/grant-sources';

/**
 * Compra do Pack 300+ na Perfect Pay, lida da conta (candy-retencao L26 e L27). Sem dependência do Nest: o crédito
 * diário (credits/paying-customer.ts) e o cartão de fidelidade (retencao.service.ts) usam a mesma leitura.
 *
 * O Pack entra como bundle de gerações grátis (pending_free_generation_grants, source "perfectpay") e o código do
 * produto só existe no postback guardado em webhook_logs. Outros produtos da PP que não casam plano nem pacote (bump,
 * curso) também viram bundle; por isso o código do produto é conferido e só os do Pack contam.
 */

/**
 * Os Packs 300+ nas duas contas da Perfect Pay (mesma lista do job suporte.pack_bonus_d8 do cockpit,
 * command-center/server/src/modules/suporte/pack-bonus.ts). LOYALTY_PACK_PRODUCT_CODES troca a lista sem deploy.
 */
export const DEFAULT_PACK_PRODUCT_CODES: readonly string[] = ['PPPBFJAQ', 'PPPBFJAR', 'PPPBFM1J', 'PPPBFHBE', 'PPPBFHC5'];

/**
 * Janela de compra que o job do bônus do 8º dia paga (command-center/server/src/modules/suporte/pack-bonus-text.ts:
 * PACK_BONUS_SINCE_MS = 04/11 00h BRT e PACK_BONUS_UNTIL_MS = 01/12 00h BRT, dono 28/11). Compra fora dela não recebe
 * os 2.000 créditos, então o cartão não pode prometer.
 */
export const PACK_BONUS_SINCE = new Date('2026-11-04T03:00:00.000Z');
export const PACK_BONUS_UNTIL = new Date('2026-12-01T03:00:00.000Z');

/** Marca do cockpit sem código do produto (sem postback e sem product_code no PATCH): Pack pelo job do cockpit. */
export const COCKPIT_MARK_UNKNOWN_PRODUCT = 'PACK';

export interface PackPurchaseRow {
  productCode: string;
  purchasedAt: Date;
}

export function parsePackCodes(raw: string | null | undefined): Set<string> {
  const list = (raw ?? '')
    .split(',')
    .map((code) => code.trim().toUpperCase())
    .filter(Boolean);
  return new Set(list.length ? list : DEFAULT_PACK_PRODUCT_CODES);
}

/** Código do produto no postback da Perfect Pay guardado no webhook_logs. */
export function productCodeOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const product = (payload as { product?: { code?: unknown } }).product;
  return typeof product?.code === 'string' ? product.code.trim().toUpperCase() : null;
}

export type PackClient = Pick<Prisma.TransactionClient, 'pendingFreeGenerationGrant' | 'webhookLog'>;

/**
 * A compra do Pack da conta entre `since` e `until`, confirmada pelo código do produto no postback. Estorno vira source
 * "perfectpay:refunded" e sai daqui. `order: 'asc'` devolve a mais antiga (a que o job paga: 1 bônus por pessoa).
 *
 * C3 (auditoria 29/11): a venda que o reforço da isca do cockpit entregou primeiro fica com a marca
 * "perfectpay:cockpit" (ou ":emailed"); o webhook que chega depois devolve created:false e não cria outra linha.
 * Por isso a marca também conta, senão a compradora sumia do cartão e do crédito diário conforme a ordem de chegada.
 * Código do produto da marca: o postback no webhook_logs, se existir; senão o que o cockpit gravou na marca
 * (product_code no PATCH); sem nenhum dos dois, conta como Pack, porque o reforço do cockpit só roda nas vendas do
 * Pack (command-center suporte/isca-bundle.ts ISCA_PRODUCTS = DEFAULT_PACK_PRODUCT_CODES).
 */
export async function findPackPurchase(
  client: PackClient,
  userId: string,
  options: { since: Date; until?: Date; packCodes: ReadonlySet<string>; order?: 'asc' | 'desc'; take?: number },
): Promise<PackPurchaseRow | null> {
  const grants = await client.pendingFreeGenerationGrant.findMany({
    where: {
      consumedByUserId: userId,
      source: { in: [...PACK_SALE_LIVE_SOURCES] },
      externalEventId: { not: null },
      createdAt: { gte: options.since, ...(options.until ? { lt: options.until } : {}) },
    },
    orderBy: { createdAt: options.order ?? 'desc' },
    take: options.take ?? 10,
    select: { externalEventId: true, createdAt: true, source: true, bundle: true },
  });
  for (const grant of grants) {
    const log = await client.webhookLog.findFirst({
      where: { provider: 'perfectpay', externalId: { startsWith: `${grant.externalEventId}-` } },
      orderBy: { createdAt: 'asc' },
      select: { payload: true },
    });
    const fromCockpit = isCockpitIscaSource(grant.source ?? '');
    const code = productCodeOf(log?.payload) ?? (fromCockpit ? markProductCodeOf(grant.bundle) : null);
    if (code && options.packCodes.has(code)) return { productCode: code, purchasedAt: grant.createdAt };
    if (!code && fromCockpit) {
      return { productCode: COCKPIT_MARK_UNKNOWN_PRODUCT, purchasedAt: grant.createdAt };
    }
  }
  return null;
}
