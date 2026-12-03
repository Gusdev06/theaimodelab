/**
 * R02 · carimbo do link do E-MAIL da régua de recuperação da renovação recusada.
 *
 * Com `EMAIL_UTM_ALL=on`, o link ganha `utm_source=email&utm_medium=recovery_checkout&utm_campaign=<régua>` (e
 * `utm_content=<peça>` quando dado). UTM que já está no link nunca é trocada. É canal de relacionamento: o cockpit não
 * deixa `recovery_checkout` virar 1º toque, e nada daqui vai para `users.*`.
 *
 * Só o link de e-mail que vai DIRETO ao checkout leva o carimbo (`recoveryEmailUrl`). Link que abre dentro do app
 * (sino, folha "Pagar 1 mês" do avulso na recusa, aviso do pré-pago) e link de e-mail que cai no site (`/pricing`)
 * ficam SEM carimbo: no site, o `withFirstTouchUtm` não completa um link que já traz `utm_*` e o `captureAttribution`
 * gravaria `email/recovery_checkout` no cookie de 1º toque, tirando a venda da campanha da Meta que a trouxe.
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

/**
 * Link do E-MAIL da régua: carimba só quando o link vai direto ao checkout do gateway (`directCheckout`). Link que
 * cai no site (`/pricing`) volta como veio, para não envenenar o cookie de 1º toque do site.
 */
export function recoveryEmailUrl(
  url: string,
  directCheckout: boolean,
  campaign: string,
  env: EnvLike = process.env,
): string {
  return directCheckout ? withRecoveryUtm(url, campaign, 'email', env) : url;
}
