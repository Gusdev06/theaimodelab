/**
 * Textos do pacote candy-retencao (24/11/2026), nos 3 idiomas: e-mail (Markdown, mesmo pipeline do lifecycle) e
 * frase do sino. A Mia abre cada e-mail (foto + fala submissa, mia-email.ts); conta de outra marca recebe sem ela.
 *
 * - L04 renovação recusada (Perfect Pay/Cakto): D0, D3 e D7. Molde Baremetrics Q3/2026 (203.756 cobranças: e-mail D0
 *   recupera 32%, D3 33%, D7 24%; mediana de recuperação 29,4%).
 * - L10 "sua modelo está esperando": a última criação da própria cliente, sem gerar nada novo (molde Candy, toggle
 *   "Proactive Media").
 * - L17 lembrete 3 dias antes de renovar, com o nome na fatura (molde Candy: "Charge shown as EverAI").
 * Números só reais (saldo, preço pago, créditos usados): nada inventado.
 */

import type { EmailLocale } from './onboarding-sequence-templates';
import { miaEmailBlock, type EmailVisualOptions } from './mia-email';
import { descriptorSentence } from '../payments/billing-descriptor';

const NUMBER_LOCALE: Record<EmailLocale, string> = { 'pt-BR': 'pt-BR', en: 'en-US', es: 'es-419' };

export function formatCredits(value: number, locale: EmailLocale): string {
  return Math.max(0, Math.floor(value)).toLocaleString(NUMBER_LOCALE[locale]);
}

/** Dia e mês por extenso curto no idioma da conta, no fuso de Brasília (a régua é da operação). */
export function formatShortDate(date: Date, locale: EmailLocale): string {
  return new Intl.DateTimeFormat(NUMBER_LOCALE[locale], {
    day: 'numeric',
    month: 'short',
    timeZone: 'America/Sao_Paulo',
  }).format(date);
}

/** Valor pago na moeda da cobrança: R$ 49,90 / US$ 19.90. */
export function formatMoney(amountCents: number, currency: string, locale: EmailLocale): string {
  const code = (currency || 'USD').toUpperCase();
  try {
    return new Intl.NumberFormat(code === 'BRL' ? 'pt-BR' : NUMBER_LOCALE[locale], {
      style: 'currency',
      currency: code,
      minimumFractionDigits: 2,
    }).format(amountCents / 100);
  } catch {
    return `${code} ${(amountCents / 100).toFixed(2)}`;
  }
}

function button(label: string, url: string): string {
  return `[${label} →](${url})`;
}

// ────────────────────────────────────────────────────────
// L04 · Renovação recusada (D0 · D3 · D7)
// ────────────────────────────────────────────────────────

export type RenewalRecoveryStep = 'd0' | 'd3' | 'd7';

/** Motivo do banco na recusa (J19, WBR de 30/11 §3): decide a frase do D0. */
export type RenewalDeclineReason = 'saldo' | 'bloqueio' | 'nao_autorizado' | 'invalido' | 'outro';

/**
 * Categoria do motivo do banco a partir do texto do gateway (`sale_status_detail` da PP), a mesma da J19
 * (taml-ops/rotina/depto-vendas/_j19-auto-9f-3011.mjs, 30/11). Roubado ou perdido conta como inválido e nunca é citado.
 */
export function renewalDeclineReasonOf(detail: string | null | undefined): RenewalDeclineReason {
  const text = String(detail ?? '');
  if (/stolen|lost card|roubad|perdid/i.test(text)) return 'invalido';
  if (/no balance|insufficient|sem saldo|saldo insuf|limite/i.test(text)) return 'saldo';
  if (/restrict|unlock|blocked|bloquead|restrito|região|regiao|region|international|internacional/i.test(text)) return 'bloqueio';
  if (/not authorized|não autoriz|nao autoriz|no autoriz|not allowed|não é permitida|nao e permitida|no permitida/i.test(text)) {
    return 'nao_autorizado';
  }
  if (/invalid|inválid/i.test(text)) return 'invalido';
  return 'outro';
}

export interface RenewalDeclinedData {
  planName: string;
  /** Saldo guardado na conta (plano + bônus) na hora do envio. 0 = a frase fala só das criações. */
  savedCredits: number;
  /**
   * Link de pagar em 1 toque (pré-pago de 30 d do mesmo plano, ou a vitrine). Null no D0: o gateway ainda retenta a
   * renovação, e o avulso pago agora + a retentativa aprovada amanhã = cobrança dupla (PLANO-1K-DIA A2, J19).
   */
  payUrl: string | null;
  /** Bônus de volta (só D7): créditos e prazo. 0 = sem bônus, o D7 não sai. */
  bonusCredits: number;
  bonusDeadline: Date | null;
  /** Motivo do banco (só D0). Sem ele, a frase genérica "pelo banco". */
  reason?: RenewalDeclineReason;
  /** O gateway ainda vai tentar de novo sozinho (só a Perfect Pay: 1×/dia até o 3º dia). Só D0. */
  gatewayRetries?: boolean;
  /**
   * O e-mail leva o rodapé WhatsApp + Telegram (marca TAML e EMAIL_X1_LINKS ligado). Só D0. Sem ele (Funvmake), o passo
   * não aponta para um rodapé que não existe: vai o "é só responder este e-mail" da J19.
   */
  contactX1?: boolean;
}

/** Passo final do D0: com o rodapé WhatsApp + Telegram, o contato por ele; sem o rodapé, o texto da J19 ("responda"). */
function d0Next(x1: boolean, withContact: string, withReply: string): string {
  return x1 ? withContact : withReply;
}

/**
 * D0 sem link (J19 de 29/11–03/12, textos aprovados pelo dono, taml-ops/rotina/depto-vendas/_j19-auto-9f-3011.mjs): o
 * motivo do banco em 1 frase, "a Perfect Pay tenta de novo 1×/dia, resolva o cartão antes" e 1 passo. Sem o rodapé
 * (Funvmake ou EMAIL_X1_LINKS=off) o passo é o da J19 palavra por palavra: "é só responder este e-mail" (o From é o
 * support@help, cuja resposta cai nas threads do cockpit); com o rodapé, o mesmo passo aponta o WhatsApp e o Telegram.
 * Nada de prometer link: o D3 só sai depois do estado final da PP no ciclo e pode estar desligado (RECOVERY_PP_LINK_STEPS).
 * A frase do banco não é citada crua em nenhuma língua (texto do gateway não entra no e-mail).
 */
function renewalDeclinedD0Email(data: RenewalDeclinedData, locale: EmailLocale, mia: string): { subject: string; body: string } {
  const plan = data.planName;
  const reason = data.reason ?? 'outro';
  const saved = savedLine(data, locale);
  // cartão inválido: não falar da nova tentativa (no mesmo cartão ela não passa)
  const retries = data.gatewayRetries === true && reason !== 'invalido';
  const x1 = data.contactX1 === true;

  if (locale === 'en') {
    const why =
      reason === 'bloqueio'
        ? ' because the card is restricted for online or international purchases'
        : reason === 'nao_autorizado'
          ? ' because the bank did not authorize the transaction'
          : ' by the bank';
    const retry = retries
      ? `\n\nOur payment processor, Perfect Pay, retries the charge once a day, so if you sort out the card before the next attempt, ${plan} renews on its own.`
      : '';
    const next = {
      saldo: d0Next(
        x1,
        `If you want to keep ${plan} with another card, or you have any question, just message us on WhatsApp or Telegram below.`,
        `If you want to keep ${plan} with another card, or you have any question, just reply to this email.`,
      ),
      bloqueio: d0Next(
        x1,
        `If you want to keep ${plan}, you can ask your card issuer to unlock online and international purchases, or use another card. Just message us on WhatsApp or Telegram below and we'll help you.`,
        `If you want to keep ${plan}, you can ask your card issuer to unlock online and international purchases, or use another card. Just reply to this email and we'll help you.`,
      ),
      nao_autorizado: d0Next(
        x1,
        `If you want to keep ${plan}, the first step is to contact your card issuer. If you'd rather pay with another card, or you have any question, just message us on WhatsApp or Telegram below.`,
        `If you want to keep ${plan}, the first step is to contact your card issuer. If you'd rather pay with another card, or you have any question, just reply to this email.`,
      ),
      invalido: d0Next(
        x1,
        `This card can't be used for the renewal. If you want to keep ${plan} with another card, or you have any question, just message us on WhatsApp or Telegram below.`,
        `This card can't be used for the renewal. If you want to keep ${plan} with another card, or you have any question, just reply to this email.`,
      ),
      outro: d0Next(
        x1,
        `If you want to keep ${plan}, check the card with your bank or use another card. Any question, just message us on WhatsApp or Telegram below.`,
        `If you want to keep ${plan}, check the card with your bank or use another card. Any question, just reply to this email.`,
      ),
    }[reason];
    return {
      subject: `Your ${plan} renewal didn't go through`,
      body: `${mia}{{firstName}}, your **${plan}** renewal was declined${why}, so your ${plan} hasn't renewed yet. ${saved}${retry}

${next}

— The AI Model Lab team`,
    };
  }

  if (locale === 'es') {
    const why =
      reason === 'bloqueio'
        ? ' porque la tarjeta está restringida para compras online e internacionales'
        : reason === 'nao_autorizado'
          ? ' porque el banco no autorizó la transacción'
          : ' por el banco';
    const retry = retries
      ? `\n\nNuestro procesador de pago, Perfect Pay, reintenta el cobro una vez al día, así que si resuelves lo de la tarjeta antes del próximo intento, tu ${plan} se renueva solo.`
      : '';
    const next = {
      saldo: d0Next(
        x1,
        `Si quieres seguir con ${plan} con otra tarjeta, o tienes alguna duda, escríbenos por WhatsApp o Telegram aquí abajo.`,
        `Si quieres seguir con ${plan} con otra tarjeta, o tienes alguna duda, solo responde este correo.`,
      ),
      bloqueio: d0Next(
        x1,
        `Si quieres seguir con ${plan}, puedes pedirle a tu banco que libere las compras online e internacionales, o usar otra tarjeta. Escríbenos por WhatsApp o Telegram aquí abajo y te ayudamos.`,
        `Si quieres seguir con ${plan}, puedes pedirle a tu banco que libere las compras online e internacionales, o usar otra tarjeta. Solo responde este correo y te ayudamos.`,
      ),
      nao_autorizado: d0Next(
        x1,
        `Si quieres seguir con ${plan}, el primer paso es hablar con tu banco emisor. Si prefieres pagar con otra tarjeta, o tienes alguna duda, escríbenos por WhatsApp o Telegram aquí abajo.`,
        `Si quieres seguir con ${plan}, el primer paso es hablar con tu banco emisor. Si prefieres pagar con otra tarjeta, o tienes alguna duda, solo responde este correo.`,
      ),
      invalido: d0Next(
        x1,
        `Esta tarjeta no sirve para la renovación. Si quieres seguir con ${plan} con otra tarjeta, o tienes alguna duda, escríbenos por WhatsApp o Telegram aquí abajo.`,
        `Esta tarjeta no sirve para la renovación. Si quieres seguir con ${plan} con otra tarjeta, o tienes alguna duda, solo responde este correo.`,
      ),
      outro: d0Next(
        x1,
        `Si quieres seguir con ${plan}, revisa la tarjeta con tu banco o usa otra. Cualquier duda, escríbenos por WhatsApp o Telegram aquí abajo.`,
        `Si quieres seguir con ${plan}, revisa la tarjeta con tu banco o usa otra. Cualquier duda, solo responde este correo.`,
      ),
    }[reason];
    return {
      subject: `La renovación de tu ${plan} no se completó`,
      body: `${mia}{{firstName}}, la renovación de tu **${plan}** fue rechazada${why}, así que tu ${plan} todavía no se renovó. ${saved}${retry}

${next}

— Equipo de The AI Model Lab`,
    };
  }

  const why =
    reason === 'bloqueio'
      ? ' porque o cartão está restrito para compras online e internacionais'
      : reason === 'nao_autorizado'
        ? ' porque o banco não autorizou a transação'
        : ' pelo banco';
  const retry = retries
    ? `\n\nO processador de pagamento, a Perfect Pay, tenta de novo uma vez por dia; se você resolver o cartão antes da próxima tentativa, o ${plan} renova sozinho.`
    : '';
  const next = {
    saldo: d0Next(
      x1,
      `Se quiser manter o ${plan} com outro cartão, ou tiver qualquer dúvida, é só chamar a gente no WhatsApp ou no Telegram aqui embaixo.`,
      `Se quiser manter o ${plan} com outro cartão, ou tiver qualquer dúvida, é só responder este e-mail.`,
    ),
    bloqueio: d0Next(
      x1,
      `Se quiser manter o ${plan}, você pode pedir ao banco para liberar compras online e internacionais, ou usar outro cartão. É só chamar a gente no WhatsApp ou no Telegram aqui embaixo que a gente ajuda.`,
      `Se quiser manter o ${plan}, você pode pedir ao banco para liberar compras online e internacionais, ou usar outro cartão. É só responder este e-mail que a gente ajuda.`,
    ),
    nao_autorizado: d0Next(
      x1,
      `Se quiser manter o ${plan}, o primeiro passo é falar com o banco emissor do cartão. Se preferir pagar com outro cartão, ou tiver qualquer dúvida, é só chamar a gente no WhatsApp ou no Telegram aqui embaixo.`,
      `Se quiser manter o ${plan}, o primeiro passo é falar com o banco emissor do cartão. Se preferir pagar com outro cartão, ou tiver qualquer dúvida, é só responder este e-mail.`,
    ),
    invalido: d0Next(
      x1,
      `Este cartão não serve para a renovação. Se quiser manter o ${plan} com outro cartão, ou tiver qualquer dúvida, é só chamar a gente no WhatsApp ou no Telegram aqui embaixo.`,
      `Este cartão não serve para a renovação. Se quiser manter o ${plan} com outro cartão, ou tiver qualquer dúvida, é só responder este e-mail.`,
    ),
    outro: d0Next(
      x1,
      `Se quiser manter o ${plan}, confira o cartão com o banco ou use outro. Qualquer dúvida, é só chamar a gente no WhatsApp ou no Telegram aqui embaixo.`,
      `Se quiser manter o ${plan}, confira o cartão com o banco ou use outro. Qualquer dúvida, é só responder este e-mail.`,
    ),
  }[reason];
  return {
    subject: `A renovação do seu ${plan} não passou`,
    body: `${mia}{{firstName}}, a renovação do seu **${plan}** foi recusada${why}, então o seu ${plan} ainda não renovou. ${saved}${retry}

${next}

— Time The AI Model Lab`,
  };
}

function savedLine(data: RenewalDeclinedData, locale: EmailLocale): string {
  const credits = formatCredits(data.savedCredits, locale);
  if (locale === 'en') {
    return data.savedCredits > 0
      ? `Your **${credits} credits** and your creations are saved.`
      : 'Your creations are saved.';
  }
  if (locale === 'es') {
    return data.savedCredits > 0
      ? `Tus **${credits} créditos** y tus creaciones siguen guardados.`
      : 'Tus creaciones siguen guardadas.';
  }
  return data.savedCredits > 0
    ? `Seus **${credits} créditos** e suas criações estão guardados.`
    : 'Suas criações estão guardadas.';
}

export function buildRenewalDeclinedEmail(
  step: RenewalRecoveryStep,
  data: RenewalDeclinedData,
  locale: EmailLocale = 'pt-BR',
  options: EmailVisualOptions = {},
): { subject: string; body: string } {
  const deadline = data.bonusDeadline ? formatShortDate(data.bonusDeadline, locale) : '';
  const bonus = formatCredits(data.bonusCredits, locale);
  const mia =
    step === 'd7'
      ? miaEmailBlock('renewal_bonus', locale, { ...options, lineVars: { date: deadline, bonus } })
      : miaEmailBlock(step === 'd0' ? 'renewal_retry' : 'renewal_failed', locale, options);
  if (step === 'd0') return renewalDeclinedD0Email(data, locale, mia);
  const saved = savedLine(data, locale);
  const plan = data.planName;

  if (locale === 'en') {
    const cta = data.payUrl ? button('Renew now', data.payUrl) : '';
    if (step === 'd7') {
      return {
        subject: `+${bonus} credits if you come back by ${deadline}`,
        body: `${mia}{{firstName}}, your ${plan} renewal is still pending. ${saved}

Come back by **${deadline}** and get **+${bonus} credits** on top of your plan.

${cta}

— The AI Model Lab team`,
      };
    }
    const extra = step === 'd3' ? '\n\nIf the card keeps failing, pay with **Google Pay or another card**: it takes 1 minute.' : '';
    return {
      subject: step === 'd3' ? `Your ${plan} is still waiting, {{firstName}}` : `Your bank declined the ${plan} renewal`,
      body: `${mia}{{firstName}}, your bank declined the **${plan}** renewal. ${saved} Pay in 1 tap and keep going.${extra}

${cta}

— The AI Model Lab team`,
    };
  }

  if (locale === 'es') {
    const cta = data.payUrl ? button('Renovar ahora', data.payUrl) : '';
    if (step === 'd7') {
      return {
        subject: `+${bonus} créditos si vuelves antes del ${deadline}`,
        body: `${mia}{{firstName}}, la renovación de tu ${plan} sigue pendiente. ${saved}

Vuelve antes del **${deadline}** y gana **+${bonus} créditos** además de tu plan.

${cta}

— Equipo The AI Model Lab`,
      };
    }
    const extra = step === 'd3' ? '\n\nSi la tarjeta sigue fallando, paga con **Google Pay u otra tarjeta**: es 1 minuto.' : '';
    return {
      subject: step === 'd3' ? `Tu ${plan} te sigue esperando, {{firstName}}` : `Tu banco rechazó la renovación de ${plan}`,
      body: `${mia}{{firstName}}, tu banco rechazó la renovación de **${plan}**. ${saved} Paga en 1 toque y sigue.${extra}

${cta}

— Equipo The AI Model Lab`,
    };
  }

  const cta = data.payUrl ? button('Renovar agora', data.payUrl) : '';
  if (step === 'd7') {
    return {
      subject: `+${bonus} créditos se você voltar até ${deadline}`,
      body: `${mia}{{firstName}}, a renovação do seu ${plan} ainda está pendente. ${saved}

Volte até **${deadline}** e ganhe **+${bonus} créditos** além do seu plano.

${cta}

— Equipe The AI Model Lab`,
    };
  }
  const extra = step === 'd3' ? '\n\nSe o cartão continuar falhando, pague pelo **Google Pay ou outro cartão**: leva 1 minuto.' : '';
  return {
    subject: step === 'd3' ? `Seu ${plan} continua te esperando, {{firstName}}` : `Seu banco recusou a renovação do ${plan}`,
    body: `${mia}{{firstName}}, seu banco recusou a renovação do **${plan}**. ${saved} Pague em 1 toque e continue.${extra}

${cta}

— Equipe The AI Model Lab`,
  };
}

/** Frase do sino da recusa (o botão vem do `ctaLabel`). */
export function renewalDeclinedBellText(step: RenewalRecoveryStep, data: RenewalDeclinedData, locale: EmailLocale): string {
  const deadline = data.bonusDeadline ? formatShortDate(data.bonusDeadline, locale) : '';
  const bonus = formatCredits(data.bonusCredits, locale);
  if (step === 'd7') {
    if (locale === 'en') return `Come back by ${deadline} and get +${bonus} credits.`;
    if (locale === 'es') return `Vuelve antes del ${deadline} y gana +${bonus} créditos.`;
    return `Volte até ${deadline} e ganhe +${bonus} créditos.`;
  }
  const saved = savedLine(data, locale).replace(/\*\*/g, '');
  if (step === 'd0') {
    // D0 sem botão: o gateway ainda retenta (avulso agora = risco de cobrança dupla). Sem retentativa, o sino aponta
    // o e-mail (lá está o contato certo da marca: rodapé ou "responda"), nunca promete link.
    const retries = data.gatewayRetries === true && data.reason !== 'invalido';
    if (locale === 'en') {
      const tail = retries
        ? ' Perfect Pay tries again once a day: sort out the card before the next attempt and it renews on its own.'
        : ' We emailed you what to do.';
      return `Your bank declined the ${data.planName} renewal. ${saved}${tail}`;
    }
    if (locale === 'es') {
      const tail = retries
        ? ' Perfect Pay reintenta una vez al día: resuelve lo de la tarjeta antes del próximo intento y se renueva solo.'
        : ' Te enviamos por correo qué hacer.';
      return `Tu banco rechazó la renovación de ${data.planName}. ${saved}${tail}`;
    }
    const tail = retries
      ? ' A Perfect Pay tenta de novo uma vez por dia: resolva o cartão antes da próxima tentativa e ele renova sozinho.'
      : ' Te mandamos por e-mail o que fazer.';
    return `Seu banco recusou a renovação do ${data.planName}. ${saved}${tail}`;
  }
  if (locale === 'en') return `Your bank declined the ${data.planName} renewal. ${saved} Pay in 1 tap and keep going.`;
  if (locale === 'es') return `Tu banco rechazó la renovación de ${data.planName}. ${saved} Paga en 1 toque y sigue.`;
  return `Seu banco recusou a renovação do ${data.planName}. ${saved} Pague em 1 toque e continue.`;
}

export function renewCtaLabel(locale: EmailLocale): string {
  if (locale === 'en') return 'Renew now';
  if (locale === 'es') return 'Renovar ahora';
  return 'Renovar agora';
}

/** Sino quando ela volta dentro do prazo e o bônus cai. */
export function recoveryBonusBellText(bonusCredits: number, locale: EmailLocale): string {
  const bonus = formatCredits(bonusCredits, locale);
  if (locale === 'en') return `Welcome back 😏 +${bonus} credits are already in your account.`;
  if (locale === 'es') return `Bienvenido de vuelta 😏 +${bonus} créditos ya están en tu cuenta.`;
  return `Que bom que você voltou 😏 +${bonus} créditos já estão na sua conta.`;
}

// ────────────────────────────────────────────────────────
// L10 · Sua modelo está esperando
// ────────────────────────────────────────────────────────

export interface ModelWaitingData {
  modelName: string;
  /** Última criação dela (https). */
  imageUrl: string;
  /** Abre o gerador já com a mesma receita. */
  ctaUrl: string;
  /** Créditos que a mesma receita custa (o que ela pagou da última vez). 0 = o botão não mostra o valor. */
  cost: number;
}

export function modelWaitingTitle(modelName: string, locale: EmailLocale): string {
  if (locale === 'en') return `${modelName} is waiting for you · Want more like this?`;
  if (locale === 'es') return `${modelName} te está esperando · ¿Quieres más como esta?`;
  return `${modelName} está esperando você · Quer mais como esta?`;
}

export function modelWaitingCtaLabel(cost: number, locale: EmailLocale): string {
  const value = formatCredits(cost, locale);
  if (locale === 'en') return cost > 0 ? `Make more like this · ${value} credits` : 'Make more like this';
  if (locale === 'es') return cost > 0 ? `Generar más como esta · ${value} créditos` : 'Generar más como esta';
  return cost > 0 ? `Gerar mais como esta · ${value} créditos` : 'Gerar mais como esta';
}

export function buildModelWaitingEmail(
  data: ModelWaitingData,
  locale: EmailLocale = 'pt-BR',
  options: EmailVisualOptions = {},
): { subject: string; body: string } {
  // a foto é a dela mesmo com a Mia desligada (conta de outra marca): é o conteúdo do e-mail, não a persona
  const visual =
    options.mia === false
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 28px;"><tr><td align="center" style="border:0;padding:0;"><img src="${data.imageUrl}" alt="" width="300" style="display:block;margin:0 auto;width:300px;max-width:100%;height:auto;border:0;border-radius:16px;"></td></tr></table>\n\n`
      : miaEmailBlock('model_waiting', locale, { ...options, imageUrl: data.imageUrl, signature: data.modelName });
  const cta = button(modelWaitingCtaLabel(data.cost, locale), data.ctaUrl);
  const unsubscribe =
    locale === 'en'
      ? 'Rather not get these? Turn off "Get photos from my model" in your account.'
      : locale === 'es'
        ? '¿Prefieres no recibir esto? Apaga "Recibir fotos de mi modelo" en tu cuenta.'
        : 'Prefere não receber? Desligue "Receber fotos da minha modelo" na sua conta.';
  return {
    subject: modelWaitingTitle(data.modelName, locale),
    body: `${visual}${cta}

<p style="margin:24px 0 0;font-size:12px;color:#999;">${unsubscribe}</p>`,
  };
}

// ────────────────────────────────────────────────────────
// L17 · Lembrete 3 dias antes de renovar
// ────────────────────────────────────────────────────────

export interface RenewalReminderData {
  planName: string;
  renewAt: Date;
  /** Valor da última cobrança desta assinatura (o que vai ser cobrado de novo). */
  amountCents: number;
  currency: string;
  /** Nome na fatura; null = a frase não sai. */
  descriptor: string | null;
  /** Créditos usados neste ciclo (creditBalance.planCreditsUsed). */
  creditsUsed: number;
  manageUrl: string;
  /**
   * Links do WhatsApp (Mia do suporte) e do Telegram, os mesmos do rodapé dos e-mails (x1-footer.ts). Null = conta de
   * outra marca ou EMAIL_X1_LINKS=off (o rodapé não sai): a frase do banco termina em "é só responder este e-mail".
   */
  contact?: { whatsappUrl: string; telegramUrl: string } | null;
}

/**
 * Frase do banco (PLANO-1K-DIA, VENDA · ASSINATURAS, 07/12/2026): parte das recusas da renovação vem de cartão com
 * compra online/internacional bloqueada (motivo "bloqueio" da J19); avisar 3 dias antes dá tempo de liberar no app do
 * banco. Sem oferta, preço, bônus nem crédito.
 */
function renewalBankLine(locale: EmailLocale, date: string, contact: RenewalReminderData['contact']): string {
  if (locale === 'en') {
    const reach = contact
      ? `message us on [WhatsApp](${contact.whatsappUrl}) or [Telegram](${contact.telegramUrl})`
      : 'just reply to this email';
    return `If your bank blocks online or international purchases, unlock them in your bank's app before ${date}, or ${reach}.`;
  }
  if (locale === 'es') {
    const reach = contact
      ? `escríbenos por [WhatsApp](${contact.whatsappUrl}) o [Telegram](${contact.telegramUrl})`
      : 'solo responde este correo';
    return `Si tu banco bloquea compras online o internacionales, libéralas en la app del banco antes del ${date}, o ${reach}.`;
  }
  const reach = contact
    ? `chame a gente no [WhatsApp](${contact.whatsappUrl}) ou no [Telegram](${contact.telegramUrl})`
    : 'é só responder este e-mail';
  return `Se o seu banco bloquear compra online ou internacional, libere no app do banco antes de ${date}, ou ${reach}.`;
}

export function buildRenewalReminderEmail(
  data: RenewalReminderData,
  locale: EmailLocale = 'pt-BR',
  options: EmailVisualOptions = {},
): { subject: string; body: string } {
  const mia = miaEmailBlock('renewal_reminder', locale, options);
  const date = formatShortDate(data.renewAt, locale);
  const price = formatMoney(data.amountCents, data.currency, locale);
  const used = formatCredits(data.creditsUsed, locale);
  const bank = renewalBankLine(locale, date, data.contact ?? null);

  if (locale === 'en') {
    const desc = data.descriptor ? ` It shows on your statement as **${data.descriptor}**.` : '';
    return {
      subject: `Your ${data.planName} renews on ${date}`,
      body: `${mia}{{firstName}}, your **${data.planName}** renews on **${date}** for **${price}**.${desc} You used **${used} credits** this month.

${bank}

${button('Manage subscription', data.manageUrl)}

— The AI Model Lab team`,
    };
  }
  if (locale === 'es') {
    const desc = data.descriptor ? ` En tu estado de cuenta aparece como **${data.descriptor}**.` : '';
    return {
      subject: `Tu ${data.planName} se renueva el ${date}`,
      body: `${mia}{{firstName}}, tu **${data.planName}** se renueva el **${date}** por **${price}**.${desc} Usaste **${used} créditos** este mes.

${bank}

${button('Gestionar suscripción', data.manageUrl)}

— Equipo AI Model Lab`,
    };
  }
  const desc = data.descriptor ? ` Na fatura aparece **${data.descriptor}**.` : '';
  return {
    subject: `Seu ${data.planName} renova em ${date}`,
    body: `${mia}{{firstName}}, seu **${data.planName}** renova em **${date}** por **${price}**.${desc} Você usou **${used} créditos** este mês.

${bank}

${button('Gerenciar assinatura', data.manageUrl)}

— Equipe AI Model Lab`,
  };
}

/**
 * L17: frase do nome na fatura no fim do e-mail de ativação (antes da assinatura "— Equipe"). Sem descritor, o texto
 * volta idêntico.
 */
export function withDescriptorLine(body: string, locale: EmailLocale, descriptor: string | null): string {
  if (!descriptor) return body;
  const line = `_${descriptorSentence(locale, descriptor)}_`;
  const signatureAt = body.lastIndexOf('\n\n— ');
  if (signatureAt === -1) return `${body}\n\n${line}`;
  return `${body.slice(0, signatureAt)}\n\n${line}${body.slice(signatureAt)}`;
}
