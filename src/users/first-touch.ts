/**
 * R02 · 1º toque do cadastro no GET /api/v1/users/me.
 *
 * O site monta o link do checkout com a UTM do cookie de 1º toque (90 d, host-only). Compra em outro aparelho, com
 * cookie limpo ou depois do prazo saía crua mesmo com `users.utm_*` preenchido. Com `ME_FIRST_TOUCH=on` a API devolve
 * o que o cadastro gravou e o site usa quando o cookie vem vazio. Só leitura: nada aqui escreve em `users`.
 */

type EnvLike = Record<string, string | undefined>;

export interface FirstTouch {
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
}

interface UserUtmFields {
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
  utmTerm?: string | null;
}

/** `ME_FIRST_TOUCH=on` liga; ausente ou qualquer outro valor = /users/me sem o campo (como sempre). */
export function isMeFirstTouchOn(env: EnvLike = process.env): boolean {
  return (env.ME_FIRST_TOUCH ?? '').trim().toLowerCase() === 'on';
}

const clean = (value: string | null | undefined): string | null => {
  const trimmed = (value ?? '').trim();
  return trimmed ? trimmed : null;
};

/** UTMs do cadastro, ou null quando o cadastro não gravou nenhuma. */
export function firstTouchOf(user: UserUtmFields): FirstTouch | null {
  const touch: FirstTouch = {
    utmSource: clean(user.utmSource),
    utmMedium: clean(user.utmMedium),
    utmCampaign: clean(user.utmCampaign),
    utmContent: clean(user.utmContent),
    utmTerm: clean(user.utmTerm),
  };
  return Object.values(touch).some((value) => value !== null) ? touch : null;
}
