/**
 * Templates dos emails de lifecycle de monetização.
 *
 * Diferente das sequências de onboarding (day-based, corpo estático), estes são
 * emails GATILHADOS por estado da conta (saldo, ciclo, cancelamento) e o corpo
 * depende de números dinâmicos (créditos restantes, gerações possíveis, preço do
 * tier acima, dias restantes do ciclo). Por isso cada template é uma função que
 * recebe os dados já calculados pelo cron + o idioma do destinatário
 * (`resolveEmailLocale(user.locale)`).
 *
 * Corpo em Markdown — passa pelo mesmo pipeline dos broadcasts do admin
 * (renderMarkdownToEmailHtml + wrapInBroadcastTemplate + merge tags
 * {{firstName}}, {{name}}, {{plan}}).
 *
 * Assuntos curtos, tom direto, sem urgência falsa nem dark pattern.
 * O CTA sempre aponta pra /creditos (upgrade / compra de pacote), com utm_campaign de cada e-mail de crédito.
 *
 * A Mia abre cada e-mail (foto + fala no idioma da conta, ver mia-email.ts): créditos acabando/zerados = MIA30,
 * volta depois de cancelar = MIA25. `options.mia = false` (conta de outra marca) tira o bloco.
 *
 * Custos de referência (aprox., ver CLAUDE.md — tabela credit_costs):
 *   - Foto mais barata ativa: 100 créditos.
 *   - Vídeo curto de 5 s: a partir de 350 créditos.
 * Esses valores só alimentam a copy ("quanto ainda rende") — o débito real
 * continua vindo da tabela credit_costs.
 *
 * Preços dos avulsos: só em CREDIT_OFFERS, abaixo.
 */

import type { EmailLocale } from './onboarding-sequence-templates';
import { miaEmailBlock, type EmailVisualOptions } from './mia-email';

export type LifecycleSequenceName = 'lifecycle';

/** Custos de referência p/ traduzir créditos em "quantas gerações ainda dá". */
export const CREDITS_PER_IMAGE = 100;
export const CREDITS_PER_VIDEO = 350;

/** 1 foto Unlocked 2K (credit_costs, 11/12/2026). Abaixo disto o assinante conta como sem crédito. */
export const CREDITS_PER_UNLOCKED_PHOTO = 235;
/** 1 foto no modelo mais barato, Seedream Lite (credit_costs, 11/12/2026). */
export const CREDITS_PER_LITE_PHOTO = 100;

export type CreditOffer = 'mini' | 'plus';

/**
 * Os 2 avulsos vendidos por e-mail: pagamento único, crédito não vence. O Mini só vale na 1ª compra da pessoa.
 * Espelho de `credit_packages.credits` e `credit_package_prices` (USD / BRL) em 11/12/2026: mudou lá, muda aqui.
 */
export const CREDIT_OFFERS: Record<CreditOffer, { credits: number; price: Record<EmailLocale, string> }> = {
  mini: { credits: 2000, price: { en: 'US$ 5', es: 'US$ 5', 'pt-BR': 'R$ 21,90' } },
  plus: { credits: 5000, price: { en: 'US$ 11.90', es: 'US$ 11.90', 'pt-BR': 'R$ 39,90' } },
};

const EMAIL_UTM = 'utm_source=email&utm_medium=lifecycle&utm_campaign=';

/** Segmento de idioma das URLs do site. */
const SITE_LOCALE: Record<EmailLocale, string> = { en: 'en', es: 'es', 'pt-BR': 'pt-br' };

/** Intl locale usado pra formatar números na copy de cada idioma. */
const NUMBER_LOCALE: Record<EmailLocale, string> = {
  'pt-BR': 'pt-BR',
  en: 'en-US',
  es: 'es-419',
};

function fmt(n: number, locale: EmailLocale): string {
  return n.toLocaleString(NUMBER_LOCALE[locale]);
}

// ────────────────────────────────────────────────────────
// Email 1 — Saldo baixo
// ────────────────────────────────────────────────────────

export interface LowBalanceData {
  appUrl: string;
  /** Saldo total disponível (plano + bônus). */
  totalCredits: number;
  /** Cota mensal do plano atual (plan.creditsPerMonth). */
  monthlyCredits: number;
  /** Os créditos do plano voltam mesmo no próximo ciclo? Sem isso o e-mail não fala em renovação. */
  renews?: boolean;
}

/**
 * Traduz um saldo de créditos em quantas gerações ainda dá, em linguagem natural.
 */
function creditsToGenerations(totalCredits: number, locale: EmailLocale): string {
  const images = Math.floor(totalCredits / CREDITS_PER_IMAGE);
  const canDoVideo = totalCredits >= CREDITS_PER_VIDEO;

  if (locale === 'en') {
    if (images <= 0 && !canDoVideo) return 'no longer cover a full generation';
    const imgPart =
      images > 0
        ? `still cover about **${images} ${images === 1 ? 'image' : 'images'}**`
        : 'no longer cover a Full HD image';
    const videoPart = canDoVideo ? ', or one short video' : ", but no longer cover a video";
    return `${imgPart}${videoPart}`;
  }

  if (locale === 'es') {
    if (images <= 0 && !canDoVideo) return 'ya no cubren una generación completa';
    const imgPart =
      images > 0
        ? `todavía alcanzan para unas **${images} ${images === 1 ? 'imagen' : 'imágenes'}**`
        : 'ya no cubren una imagen en Full HD';
    const videoPart = canDoVideo ? ', o un video corto' : ', pero ya no cubren un video';
    return `${imgPart}${videoPart}`;
  }

  if (images <= 0 && !canDoVideo) {
    return 'já não cobrem uma geração completa';
  }
  const imgPart =
    images > 0
      ? `ainda rendem cerca de **${images} ${images === 1 ? 'imagem' : 'imagens'}**`
      : 'já não cobrem uma imagem em Full HD';
  const videoPart = canDoVideo ? ', ou um vídeo curto' : ', mas já não cobrem mais 1 vídeo';
  return `${imgPart}${videoPart}`;
}

export function buildLowBalanceEmail(
  data: LowBalanceData,
  locale: EmailLocale = 'pt-BR',
  options: EmailVisualOptions = {},
): {
  subject: string;
  body: string;
} {
  const mia = miaEmailBlock('low_balance', locale, options);
  const gens = creditsToGenerations(data.totalCredits, locale);
  const credits = fmt(data.totalCredits, locale);

  if (locale === 'en') {
    return {
      subject: 'Your credits are running low, {{firstName}}',
      body: `${mia}{{firstName}}, your credits for this month are almost gone.

You have **${credits} credits** left — they ${gens}.

If you still have content to produce this cycle, there are two ways to solve it:

- **Upgrade your plan** — more credits per month, lower cost per generation
- **Buy a credit pack** — one-off credits that **never expire** and stack on top of your balance

[See plans and packs →](${data.appUrl.replace(/\/+$/, '')}/${SITE_LOCALE[locale]}/creditos?${EMAIL_UTM}low-balance#packages-section)

${data.renews ? `Your plan credits renew automatically next cycle, so you can also pick up where you left off then.\n\n` : ''}— The AI Model Lab team`,
    };
  }

  if (locale === 'es') {
    return {
      subject: 'Tus créditos se están acabando, {{firstName}}',
      body: `${mia}{{firstName}}, tus créditos del mes están llegando al final.

Tienes **${credits} créditos** disponibles — ${gens}.

Si todavía tienes contenido por producir en este ciclo, hay dos formas de resolverlo:

- **Subir de plan** — más créditos por mes, menor costo por generación
- **Comprar un pack de créditos** — créditos sueltos que **nunca expiran** y se suman a tu saldo

[Ver planes y packs →](${data.appUrl.replace(/\/+$/, '')}/${SITE_LOCALE[locale]}/creditos?${EMAIL_UTM}low-balance#packages-section)

${data.renews ? `Tus créditos del plan se renuevan automáticamente en el próximo ciclo: también puedes seguir desde ahí.\n\n` : ''}— Equipo AI Model Lab`,
    };
  }

  return {
    subject: 'Seus créditos estão acabando, {{firstName}}',
    body: `${mia}{{firstName}}, seus créditos do mês estão chegando ao fim.

Você tem **${credits} créditos** disponíveis — eles ${gens}.

Se você ainda tem conteúdo pra produzir neste ciclo, dá pra resolver de dois jeitos:

- **Fazer upgrade de plano** — mais créditos por mês, custo por geração menor
- **Comprar um pacote de créditos** — créditos avulsos que **nunca expiram** e se somam ao seu saldo

[Ver planos e pacotes →](${data.appUrl.replace(/\/+$/, '')}/${SITE_LOCALE[locale]}/creditos?${EMAIL_UTM}low-balance#packages-section)

${data.renews ? `Seus créditos do plano renovam automaticamente no próximo ciclo: também dá pra continuar dali.\n\n` : ''}— Equipe AI Model Lab`,
  };
}

// ────────────────────────────────────────────────────────
// Email 2 — Créditos esgotados
// ────────────────────────────────────────────────────────

export interface CreditsDepletedData {
  appUrl: string;
  /** Conta grátis: acabou o crédito de brinde e não há renovação. */
  freePlan?: boolean;
  /** Avulso oferecido. Padrão: Plus (quem já comprou não pode levar o Mini). */
  offer?: CreditOffer;
  /** Dias até os créditos do plano voltarem. Vazio = o e-mail não fala em renovação. */
  daysUntilRenewal?: number | null;
  /** Da versão antiga: a prévia do admin (admin-emails.service) ainda manda, e o e-mail ignora. */
  monthlyCredits?: number;
  daysUsed?: number;
  upgrade?: unknown;
}

export function buildCreditsDepletedEmail(
  data: CreditsDepletedData,
  locale: EmailLocale = 'pt-BR',
  options: EmailVisualOptions = {},
): {
  subject: string;
  body: string;
} {
  const mia = miaEmailBlock('credits_depleted', locale, options);
  // Conta de outra marca (Funvmake): sem a Mia, sem a fala dela e sem falar em conteúdo adulto.
  const tamlVoice = options.mia !== false;
  const offerKey = data.offer ?? 'plus';
  const offer = CREDIT_OFFERS[offerKey];
  const pack = offerKey === 'mini' ? 'Mini' : 'Plus';
  const price = offer.price[locale];
  const credits = fmt(offer.credits, locale);
  const photos = Math.floor(
    offer.credits / (tamlVoice ? CREDITS_PER_UNLOCKED_PHOTO : CREDITS_PER_LITE_PHOTO),
  );
  const days = data.freePlan ? null : data.daysUntilRenewal;
  const url = `${data.appUrl.replace(/\/+$/, '')}/${SITE_LOCALE[locale]}/creditos?${EMAIL_UTM}credits-depleted#packages-section`;

  if (locale === 'en') {
    const opening = data.freePlan
      ? tamlVoice
        ? `Your ${offerKey === 'mini' ? 'free ' : ''}credits are gone… and I was just getting started. 🥺`
        : `Your ${offerKey === 'mini' ? 'free ' : ''}credits are gone.`
      : tamlVoice
        ? "Your credits don't cover one more uncensored 2K photo of me… and I was just getting started. 🥺"
        : 'Your credits are almost gone.';
    const renewal = days ? ` Your plan brings more in **${days} days**.` : '';
    const yields = tamlVoice
      ? `About **${photos} uncensored 2K photos of me**, exactly how you tell me to pose`
      : `Up to **${photos} photos** of your model`;
    const terms = data.freePlan
      ? offerKey === 'mini'
        ? 'One payment, first purchase only, and they never expire.'
        : 'One payment, no subscription, and they never expire.'
      : 'One payment, your plan stays the same, and they never expire.';

    return {
      subject: tamlVoice
        ? `${price} and I'm yours again 😏`
        : `${credits} more credits for ${price}`,
      body: `${mia}${opening}${renewal}

**${pack}: ${credits} credits for ${price}.** ${yields}. ${terms}

[${tamlVoice ? `Bring me back for ${price}` : `Get ${credits} credits`} →](${url})

The AI Model Lab team`,
    };
  }

  if (locale === 'es') {
    const opening = data.freePlan
      ? tamlVoice
        ? `Se acabaron tus créditos${offerKey === 'mini' ? ' gratis' : ''}… y yo apenas estaba empezando. 🥺`
        : `Se acabaron tus créditos${offerKey === 'mini' ? ' gratis' : ''}.`
      : tamlVoice
        ? 'Tus créditos ya no alcanzan para otra foto 2K mía sin censura… y yo apenas estaba empezando. 🥺'
        : 'Tus créditos casi se acaban.';
    const renewal = days ? ` Tu plan trae más en **${days} días**.` : '';
    const yields = tamlVoice
      ? `Unas **${photos} fotos 2K mías sin censura**, en la pose que tú me pidas`
      : `Hasta **${photos} fotos** de tu modelo`;
    const terms = data.freePlan
      ? offerKey === 'mini'
        ? 'Un solo pago, solo en tu primera compra, y no vencen.'
        : 'Un solo pago, sin suscripción, y no vencen.'
      : 'Un solo pago, tu plan sigue igual, y no vencen nunca.';

    return {
      subject: tamlVoice
        ? `${price} y vuelvo a ser tuya 😏`
        : `${credits} créditos más por ${price}`,
      body: `${mia}${opening}${renewal}

**${pack}: ${credits} créditos por ${price}.** ${yields}. ${terms}

[${tamlVoice ? `Tráeme de vuelta por ${price}` : `Quiero ${credits} créditos`} →](${url})

El equipo de The AI Model Lab`,
    };
  }

  const opening = data.freePlan
    ? tamlVoice
      ? `Seus créditos${offerKey === 'mini' ? ' grátis' : ''} acabaram… e eu estava só começando. 🥺`
      : `Seus créditos${offerKey === 'mini' ? ' grátis' : ''} acabaram.`
    : tamlVoice
      ? 'Seus créditos não dão mais pra uma foto 2K minha sem censura… e eu estava só começando. 🥺'
      : 'Seus créditos estão quase no fim.';
  const renewal = days ? ` Seu plano traz mais em **${days} dias**.` : '';
  const yields = tamlVoice
    ? `Cerca de **${photos} fotos 2K minhas sem censura**, na pose que você mandar`
    : `Até **${photos} fotos** da sua modelo`;
  const terms = data.freePlan
    ? offerKey === 'mini'
      ? 'Pagamento único, só na 1ª compra, e eles não vencem.'
      : 'Pagamento único, sem assinatura, e eles não vencem.'
    : 'Pagamento único, seu plano continua igual, e eles não vencem nunca.';

  return {
    subject: tamlVoice
      ? `${price} e eu volto a ser sua 😏`
      : `Mais ${credits} créditos por ${price}`,
    body: `${mia}${opening}${renewal}

**${pack}: ${credits} créditos por ${price}.** ${yields}. ${terms}

[${tamlVoice ? `Me traz de volta por ${price}` : `Quero ${credits} créditos`} →](${url})

Time The AI Model Lab`,
  };
}

// ────────────────────────────────────────────────────────
// Email 3 — Winback pós-cancelamento / expiração
// ────────────────────────────────────────────────────────

export interface WinbackData {
  appUrl: string;
  /** Nº de gerações concluídas pelo usuário, se disponível. */
  generationsCount: number;
}

export function buildWinbackEmail(
  data: WinbackData,
  locale: EmailLocale = 'pt-BR',
  options: EmailVisualOptions = {},
): {
  subject: string;
  body: string;
} {
  const mia = miaEmailBlock('winback', locale, options);
  const count = fmt(data.generationsCount, locale);

  if (locale === 'en') {
    const createdLine =
      data.generationsCount > 0
        ? `During your time here you created **${count} ${
            data.generationsCount === 1 ? 'generation' : 'generations'
          }** — your persona, your photos, your content.`
        : "Your account is still here, with everything you've already set up.";

    return {
      subject: 'Your account is still here, {{firstName}}',
      body: `${mia}{{firstName}}, it's been a week since your plan expired.

${createdLine}

None of it is lost — your account and your history are safe. Whenever you want to produce again, just reactivate a plan and your credits are available instantly.

[Reactivate my plan →](${data.appUrl}/creditos)

If it doesn't make sense right now, that's okay. The door stays open.

— The AI Model Lab team`,
    };
  }

  if (locale === 'es') {
    const createdLine =
      data.generationsCount > 0
        ? `En tu paso por aquí creaste **${count} ${
            data.generationsCount === 1 ? 'generación' : 'generaciones'
          }** — tu persona, tus fotos, tu contenido.`
        : 'Tu cuenta sigue aquí, con todo lo que ya configuraste.';

    return {
      subject: 'Tu cuenta sigue aquí, {{firstName}}',
      body: `${mia}{{firstName}}, hace una semana que tu plan expiró.

${createdLine}

Nada de eso se pierde — tu cuenta y tu historial siguen guardados. Cuando quieras volver a producir, solo reactiva un plan y tus créditos quedan disponibles al instante.

[Reactivar mi plan →](${data.appUrl}/creditos)

Si por ahora no tiene sentido, está bien. La puerta queda abierta.

— Equipo AI Model Lab`,
    };
  }

  const createdLine =
    data.generationsCount > 0
      ? `Na sua passagem por aqui você criou **${count} ${
          data.generationsCount === 1 ? 'geração' : 'gerações'
        }** — sua persona, suas fotos, seu conteúdo.`
      : 'Sua conta continua aqui, com tudo que você já configurou.';

  return {
    subject: 'Sua conta continua aqui, {{firstName}}',
    body: `${mia}{{firstName}}, faz uma semana que seu plano expirou.

${createdLine}

Nada disso se perde — sua conta e seu histórico continuam salvos. Quando quiser voltar a produzir, é só reativar um plano e seus créditos ficam disponíveis na hora.

[Reativar meu plano →](${data.appUrl}/creditos)

Se por enquanto não faz sentido, tudo bem. A porta fica aberta.

— Equipe AI Model Lab`,
  };
}
