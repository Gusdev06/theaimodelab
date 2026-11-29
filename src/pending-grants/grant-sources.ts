/**
 * Fontes (pending_free_generation_grants.source) da venda do Pack na Perfect Pay. Sem dependência do Nest: o crédito
 * diário e o cartão de fidelidade (retencao/pack-purchase.ts) e o dedupe do cockpit leem as mesmas.
 *
 * C3 (auditoria 29/11, verificação): o reforço da isca do cockpit grava a marca da venda com source
 * 'perfectpay:cockpit' (como a verificação especificou), e não mais 'cockpit-isca'. Assim a compradora conta como
 * compradora do Pack venha a venda pelo cockpit ou pelo webhook, em qualquer ordem. Depois do e-mail de acesso a
 * marca vira 'perfectpay:cockpit:emailed'; estorno acrescenta ':refunded' e sai de tudo.
 */
export const PERFECTPAY_GRANT_SOURCE = 'perfectpay';
export const COCKPIT_ISCA_GRANT_SOURCE = 'perfectpay:cockpit';
export const COCKPIT_ISCA_EMAILED_SOURCE = `${COCKPIT_ISCA_GRANT_SOURCE}:emailed`;

/** Fontes vivas (não estornadas) de uma venda do Pack. */
export const PACK_SALE_LIVE_SOURCES: readonly string[] = [
  PERFECTPAY_GRANT_SOURCE,
  COCKPIT_ISCA_GRANT_SOURCE,
  COCKPIT_ISCA_EMAILED_SOURCE,
];

/** Chave, no bundle da marca do cockpit, do código do produto da venda (texto: o bundle de verdade só tem números). */
export const MARK_PRODUCT_CODE_KEY = '_productCode';

export function isCockpitIscaSource(source: string): boolean {
  return (
    source === COCKPIT_ISCA_GRANT_SOURCE ||
    source.startsWith(`${COCKPIT_ISCA_GRANT_SOURCE}:`)
  );
}

/** Código do produto guardado na marca do cockpit (null se o cockpit não mandou). */
export function markProductCodeOf(bundle: unknown): string | null {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle))
    return null;
  const raw = (bundle as Record<string, unknown>)[MARK_PRODUCT_CODE_KEY];
  return typeof raw === 'string' && raw.trim()
    ? raw.trim().toUpperCase()
    : null;
}
