/**
 * Descadastro dos e-mails de MARKETING (TKT-138): linha no rodapé e os cabeçalhos List-Unsubscribe e
 * List-Unsubscribe-Post (RFC 8058, o "Cancelar inscrição" do Gmail, do Yahoo e da Apple).
 *
 * Vai em campanha, sequência de boas-vindas e ciclo de vida. E-mail de conta (senha, código, recibo, cobrança,
 * exclusão) não leva: quem chama só passa `marketing` nos envios de marketing.
 *
 * `EMAIL_UNSUBSCRIBE_LINKS=off` desliga sem deploy de código (lido a cada envio).
 */
import type { X1Locale } from './x1-footer';

const FOOTER_COPY: Record<X1Locale, { lead: string; link: string }> = {
  pt: { lead: 'Não quer mais receber estes e-mails?', link: 'Descadastrar' },
  es: { lead: '¿Ya no quieres recibir estos correos?', link: 'Darte de baja' },
  en: { lead: "Don't want these emails anymore?", link: 'Unsubscribe' },
};

/** Linha discreta, fundo transparente: serve nos layouts claro e escuro (mesmo molde do x1-footer). */
export function unsubscribeFooterHtml(locale: X1Locale, url: string): string {
  const copy = FOOTER_COPY[locale];
  const href = url.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" data-unsubscribe-footer="1"><tr><td align="center" style="padding:0 12px 22px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:12px;line-height:1.5;color:#8a8a99;">${copy.lead} <a href="${href}" style="color:#8a8a99;text-decoration:underline;">${copy.link}</a></td></tr></table>`;
}

/** Coloca a linha antes do `</body>` (ou no fim, se o HTML for um pedaço). Idempotente. */
export function withUnsubscribeFooter(html: string, locale: X1Locale, url: string): string {
  if (html.includes('data-unsubscribe-footer')) return html;
  const block = unsubscribeFooterHtml(locale, url);
  const closeIndex = html.lastIndexOf('</body>');
  if (closeIndex === -1) return `${html}\n${block}`;
  return `${html.slice(0, closeIndex)}${block}\n${html.slice(closeIndex)}`;
}

export function unsubscribeHeaders(url: string): Record<string, string> {
  return {
    'List-Unsubscribe': `<${url}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}
