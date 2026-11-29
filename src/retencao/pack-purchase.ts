import { Prisma } from '@prisma/client';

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
 */
export async function findPackPurchase(
  client: PackClient,
  userId: string,
  options: { since: Date; until?: Date; packCodes: ReadonlySet<string>; order?: 'asc' | 'desc'; take?: number },
): Promise<PackPurchaseRow | null> {
  const grants = await client.pendingFreeGenerationGrant.findMany({
    where: {
      consumedByUserId: userId,
      source: 'perfectpay',
      externalEventId: { not: null },
      createdAt: { gte: options.since, ...(options.until ? { lt: options.until } : {}) },
    },
    orderBy: { createdAt: options.order ?? 'desc' },
    take: options.take ?? 10,
    select: { externalEventId: true, createdAt: true },
  });
  for (const grant of grants) {
    const log = await client.webhookLog.findFirst({
      where: { provider: 'perfectpay', externalId: { startsWith: `${grant.externalEventId}-` } },
      orderBy: { createdAt: 'asc' },
      select: { payload: true },
    });
    const code = productCodeOf(log?.payload);
    if (code && options.packCodes.has(code)) return { productCode: code, purchasedAt: grant.createdAt };
  }
  return null;
}
