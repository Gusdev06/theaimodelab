/** Trilha das ações do admin em analytics_events: só a própria API grava, nunca a rota pública de eventos. */
export const ADMIN_AUDIT_EVENT = 'admin_audit';

/** Clique no link curto do afiliado (POST /api/v1/affiliates/clicks): aceito de fora, qualquer um inflaria o próprio número. */
export const AFFILIATE_CLICK_EVENT = 'affiliate_click';

/** Nomes que a rota pública de eventos recusa. */
export const RESERVED_EVENTS: ReadonlySet<string> = new Set([ADMIN_AUDIT_EVENT, AFFILIATE_CLICK_EVENT]);
