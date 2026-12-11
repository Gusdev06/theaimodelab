import { renderMarkdownToEmailHtml } from '../../admin-emails/helpers/markdown.helper';
import { applyBrand, type Brand } from '../../brand/brand';
import {
  EMAIL_LOCALES,
  MIA_BANNER_BASE_URL,
  ONBOARDING_EMAILS,
  POST_SUBSCRIPTION_EMAILS,
  pickNextSequenceEmail,
  resolveEmailLocale,
} from '../../email-sequences/onboarding-sequence-templates';

const CATCHUP = 3;
const none = new Set<string>();

describe('pickNextSequenceEmail', () => {
  it('dia 0: envia o email de boas-vindas', () => {
    const email = pickNextSequenceEmail(ONBOARDING_EMAILS, 0, none, CATCHUP);
    expect(email?.key).toBe('onboarding_1_welcome');
  });

  it('não reenvia email já registrado no log', () => {
    const sent = new Set(['onboarding_1_welcome']);
    const email = pickNextSequenceEmail(ONBOARDING_EMAILS, 0, sent, CATCHUP);
    expect(email).toBeNull();
  });

  it('dia 1: envia o quick win, não o de boas-vindas de novo', () => {
    const sent = new Set(['onboarding_1_welcome']);
    const email = pickNextSequenceEmail(ONBOARDING_EMAILS, 1, sent, CATCHUP);
    expect(email?.key).toBe('onboarding_2_quickwin');
  });

  it('com atraso, escolhe só o email mais avançado elegível (máx 1 por dia)', () => {
    // Usuário no dia 5 sem nada enviado: dia-3 e dia-5 estão na janela,
    // mas só o dia-5 sai — nada de rajada.
    const email = pickNextSequenceEmail(ONBOARDING_EMAILS, 5, none, CATCHUP);
    expect(email?.key).toBe('onboarding_4_usecase');
  });

  it('expira emails cujo dia passou além da janela de catch-up', () => {
    // Dia 4 = dia-0 (janela 0–3) expirado; dia-1 (janela 1–4) ainda vale.
    const email = pickNextSequenceEmail(ONBOARDING_EMAILS, 4, none, CATCHUP);
    expect(email?.key).toBe('onboarding_3_mechanism'); // dia 3, janela 3–6
  });

  it('usuário antigo (fora de todas as janelas) não recebe nada', () => {
    const email = pickNextSequenceEmail(ONBOARDING_EMAILS, 60, none, CATCHUP);
    expect(email).toBeNull();
  });

  it('sequência completa: nada mais a enviar', () => {
    const sent = new Set(ONBOARDING_EMAILS.map((e) => e.key));
    const email = pickNextSequenceEmail(ONBOARDING_EMAILS, 14, sent, CATCHUP);
    expect(email).toBeNull();
  });

  it('pós-assinatura: ativação no dia 0, guia de créditos no dia 2', () => {
    expect(pickNextSequenceEmail(POST_SUBSCRIPTION_EMAILS, 0, none, CATCHUP)?.key).toBe(
      'postsub_1_activation',
    );
    const sent = new Set(['postsub_1_activation']);
    expect(pickNextSequenceEmail(POST_SUBSCRIPTION_EMAILS, 2, sent, CATCHUP)?.key).toBe(
      'postsub_2_credits_guide',
    );
  });
});

describe('templates', () => {
  it('todas as keys são únicas entre as duas sequências', () => {
    const keys = [...ONBOARDING_EMAILS, ...POST_SUBSCRIPTION_EMAILS].map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('offsets são crescentes dentro de cada sequência', () => {
    for (const list of [ONBOARDING_EMAILS, POST_SUBSCRIPTION_EMAILS]) {
      const offsets = list.map((e) => e.offsetDays);
      expect(offsets).toEqual([...offsets].sort((a, b) => a - b));
    }
  });

  it('todos os emails têm conteúdo nos 3 idiomas com CTA pra URL do app', () => {
    for (const email of [...ONBOARDING_EMAILS, ...POST_SUBSCRIPTION_EMAILS]) {
      for (const locale of EMAIL_LOCALES) {
        const content = email.content[locale];
        expect(content.subject.length).toBeGreaterThan(0);
        expect(content.body('https://theaimodelab.com')).toContain('https://theaimodelab.com/');
      }
    }
  });
});

describe('passos 2 a 7: 1 oferta, 1 botão, com a Mia', () => {
  const APP = 'https://www.theaimodelab.com';
  const FUNVMAKE = 'https://www.funvmake.com';
  const steps = ONBOARDING_EMAILS.slice(1);
  const PATH = { 'pt-BR': 'pt-br', en: 'en', es: 'es' } as const;
  const FILE = { 'pt-BR': 'pt', en: 'en', es: 'es' } as const;
  const FIRST_PURCHASE = { 'pt-BR': '1ª compra', en: 'irst purchase only', es: 'primera compra' } as const;
  const cases = steps.flatMap((email) => EMAIL_LOCALES.map((locale) => ({ email, locale })));
  const hrefs = (html: string) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
  const visibleWords = (html: string) =>
    html.replace(/<[^>]+>/g, ' ').split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;

  it('chaves e dias não mudam (a chave fica em email_sequence_logs: mudar = reenviar)', () => {
    expect(ONBOARDING_EMAILS.map((e) => `${e.key}:${e.offsetDays}`)).toEqual([
      'onboarding_1_welcome:0',
      'onboarding_2_quickwin:1',
      'onboarding_3_mechanism:3',
      'onboarding_4_usecase:5',
      'onboarding_5_objections:7',
      'onboarding_6_cost_anchor:10',
      'onboarding_7_close:14',
    ]);
  });

  for (const { email, locale } of cases) {
    describe(`${email.key} (${locale})`, () => {
      const { subject, body } = email.content[locale];
      const url = `${APP}/${PATH[locale]}/creditos?utm_source=email&amp;utm_medium=onboarding&amp;utm_campaign=${email.key}#packages-section`;

      it('banner da Mia no idioma e botão, os dois para a mesma página de compra, depois do render', async () => {
        const html = await renderMarkdownToEmailHtml(body(APP));
        expect(hrefs(html)).toEqual([url, url]);
        expect(html).toMatch(
          new RegExp(`<a href="[^"]+"[^>]*><img src="${MIA_BANNER_BASE_URL}/email-${FILE[locale]}-v-marca[1-4]\\.jpg"`),
        );
        expect(html).toMatch(/<img [^>]*alt="[^"]{10,}"[^>]*max-width:600px;height:auto/);
        expect(html).not.toContain('&lt;');
        expect(html).not.toContain('**');
      });

      it('curto: no máximo 60 palavras', async () => {
        expect(visibleWords(await renderMarkdownToEmailHtml(body(APP)))).toBeLessThanOrEqual(60);
      });

      it('oferta certa: Mini só na 1ª compra, Plus no passo 6; sem plano mensal nem /checkout', () => {
        const text = body(APP);
        const isPlus = email.key === 'onboarding_6_cost_anchor';
        const price = isPlus
          ? { 'pt-BR': 'R$ 39,90', en: 'US$ 11.90', es: 'US$ 11.90' }[locale]
          : { 'pt-BR': 'R$ 21,90', en: 'US$ 5', es: 'US$ 5' }[locale];
        expect(text).toContain(price);
        expect(text.includes(FIRST_PURCHASE[locale])).toBe(!isPlus);
        expect(text).not.toMatch(/\/checkout|\/m[eê]s\b|\/mo\b|39\.90|30[.,]000/);
      });

      it('assunto sem termo que derruba a reputação do domínio e sem a personagem (vale para as duas marcas)', () => {
        expect(subject).not.toMatch(/18\+|nsfw|uncensored|sem censura|sin censura|onlyfans|fansly|fanvue|\bmia\b|\{\{/i);
      });

      it('conta de outra marca: sem a Mia, sem banner e sem nada adulto, com o link dela', async () => {
        const html = await renderMarkdownToEmailHtml(body(FUNVMAKE, { mia: false }));
        const brand: Brand = { key: 'funvmake', name: 'Funvmake', frontendUrl: FUNVMAKE, logoUrl: '', emailFrom: '' };
        const sent = applyBrand({ subject, html }, brand, { frontendUrl: APP, logoUrl: '' });
        expect(sent.html).not.toMatch(/\bmia\b|<img|censura|uncensored|AI Model Lab|theaimodelab/i);
        expect(sent.html).toContain('Funvmake');
        expect(hrefs(sent.html)).toEqual([url.replace(APP, FUNVMAKE)]);
      });
    });
  }

  it('nenhum passo repete assunto ou texto de outro', () => {
    for (const locale of EMAIL_LOCALES) {
      expect(new Set(steps.map((e) => e.content[locale].subject)).size).toBe(steps.length);
      const openings = steps.map((e) => e.content[locale].body(APP).split('\n\n')[1]);
      expect(new Set(openings).size).toBe(steps.length);
    }
  });

  it('FRONTEND_URL com barra no fim não gera barra dupla', () => {
    expect(steps[0].content.en.body(`${APP}/`)).toContain(`${APP}/en/creditos?`);
  });
});

describe('resolveEmailLocale', () => {
  it('mapeia variantes de português pra pt-BR', () => {
    expect(resolveEmailLocale('pt-BR')).toBe('pt-BR');
    expect(resolveEmailLocale('pt-PT')).toBe('pt-BR');
    expect(resolveEmailLocale('pt')).toBe('pt-BR');
  });

  it('mapeia variantes de espanhol pra es', () => {
    expect(resolveEmailLocale('es-ES')).toBe('es');
    expect(resolveEmailLocale('es-MX')).toBe('es');
    expect(resolveEmailLocale('ES')).toBe('es');
  });

  it('cai em inglês pra qualquer outro caso', () => {
    expect(resolveEmailLocale('en-US')).toBe('en');
    expect(resolveEmailLocale('de-DE')).toBe('en');
    expect(resolveEmailLocale('fr-FR')).toBe('en');
    expect(resolveEmailLocale(null)).toBe('en');
    expect(resolveEmailLocale(undefined)).toBe('en');
    expect(resolveEmailLocale('')).toBe('en');
  });
});
