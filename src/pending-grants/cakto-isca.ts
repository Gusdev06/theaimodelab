/**
 * Isca (Pack 300+) vendida na Cakto em R$, com afiliados e entrega na área de membros da Cakto (dono, 14/12/2026:
 * a isca e o curso são white e sobem em qualquer plataforma; só o app é hot).
 *
 * - CAKTO_ISCA_OFFER_CODES: ids (ou short ids) das ofertas da isca, separados por vírgula. A venda paga dessas ofertas
 *   ganha o MESMO bundle do Pack da Perfect Pay (2 gerações de cada modelo, 38) pelo e-mail da compra. Vazio = desligado:
 *   a oferta cai no "no plan/package matched" de sempre.
 * - CAKTO_MEMBERS_AREA_ID: área de membros (Cakto Members V3) onde entra toda compradora paga da Cakto (isca, plano ou
 *   pacote de crédito). Vazio = desligado. A chave da Cakto precisa do escopo `members` (sem ele a Cakto responde 403 e
 *   só fica o log).
 *
 * Funções puras, sem Nest, para o teste e para quem mais precisar ler as mesmas envs.
 */
export type EnvLike = Record<string, string | undefined>;

/** Fonte da grant (pending_free_generation_grants.source) da isca vendida na Cakto. */
export const CAKTO_ISCA_GRANT_SOURCE = 'cakto:isca';

/** Ofertas da isca, normalizadas (trim + minúsculas). */
export function parseCaktoIscaOfferCodes(env: EnvLike): ReadonlySet<string> {
  const raw = env.CAKTO_ISCA_OFFER_CODES ?? '';
  return new Set(
    raw
      .split(',')
      .map((code) => code.trim().toLowerCase())
      .filter((code) => code.length > 0),
  );
}

/** A venda é da isca? Compara cada candidato a offer code da Cakto com a env, sem diferença de maiúscula. */
export function isCaktoIscaOffer(offerCandidates: readonly string[], env: EnvLike): boolean {
  const codes = parseCaktoIscaOfferCodes(env);
  if (codes.size === 0) return false;
  return offerCandidates.some((candidate) => codes.has(String(candidate).trim().toLowerCase()));
}

/** Área de membros da Cakto para a matrícula automática (null = desligada). */
export function caktoMembersAreaId(env: EnvLike): string | null {
  const raw = (env.CAKTO_MEMBERS_AREA_ID ?? '').trim();
  return raw.length > 0 ? raw : null;
}
