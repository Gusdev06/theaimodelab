/**
 * R02 · carimbo dos links da régua de cobrança e recuperação (renovação recusada, avulso na recusa, aviso do pré-pago).
 *
 * Com `EMAIL_UTM_ALL=on`, o link ganha `utm_source=email&utm_medium=recovery_checkout&utm_campaign=<régua>` (e
 * `utm_content=<peça>` quando dado). UTM que já está no link nunca é trocada. É canal de relacionamento: o cockpit não
 * deixa `recovery_checkout` virar 1º toque, e nada daqui vai para `users.*`.
 */

type EnvLike = Record<string, string | undefined>;

export const RECOVERY_UTM_SOURCE = 'email';
export const RECOVERY_UTM_MEDIUM = 'recovery_checkout';

/** `EMAIL_UTM_ALL=on` liga; ausente ou qualquer outro valor = links como sempre. */
export function isEmailUtmAllOn(env: EnvLike = process.env): boolean {
  return (env.EMAIL_UTM_ALL ?? '').trim().toLowerCase() === 'on';
}

/**
 * Link com as UTMs da régua, sem apagar nem duplicar nenhuma que já exista (nem `utm_*` vazio vira duplicado: o valor
 * vazio é preenchido no mesmo parâmetro). URL inválida ou flag desligada volta como veio.
 */
export function withRecoveryUtm(
  url: string,
  campaign: string,
  content?: string | null,
  env: EnvLike = process.env,
): string {
  if (!isEmailUtmAllOn(env) || !url) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  const wanted: Array<[string, string | null | undefined]> = [
    ['utm_source', RECOVERY_UTM_SOURCE],
    ['utm_medium', RECOVERY_UTM_MEDIUM],
    ['utm_campaign', campaign],
    ['utm_content', content],
  ];
  let changed = false;
  for (const [key, value] of wanted) {
    const clean = (value ?? '').trim();
    if (!clean) continue;
    if ((parsed.searchParams.get(key) ?? '').trim()) continue;
    parsed.searchParams.set(key, clean);
    changed = true;
  }
  return changed ? parsed.toString() : url;
}
