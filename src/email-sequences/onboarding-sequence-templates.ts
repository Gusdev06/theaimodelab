/**
 * Templates das sequências automáticas de email.
 *
 * - `onboarding`: cadastrou (email verificado) e ainda não assinou → 7 emails
 *   em 14 dias empurrando pra primeira assinatura. Gatilho: `user.createdAt`.
 * - `post_subscription`: assinatura ativada → 2 emails de ativação.
 *   Gatilho: `subscription.createdAt`.
 *
 * Cada email tem conteúdo em pt-BR, en e es — o cron escolhe pela
 * `resolveEmailLocale(user.locale)` (prefixo pt→pt-BR, es→es, resto→en).
 *
 * Corpo em Markdown — passa pelo mesmo pipeline dos broadcasts do admin
 * (renderMarkdownToEmailHtml + wrapInBroadcastTemplate + merge tags
 * {{firstName}}, {{name}}, {{plan}}).
 *
 * A Mia (personagem da marca, ver mia-email.ts) abre as boas-vindas do cadastro e da assinatura ativa: MIA29 3D,
 * acolhedora. O cron passa `{ mia: false }` para conta de outra marca (Funvmake).
 *
 * Passos 2 a 7 do onboarding (reescritos em 11/12/2026, ver `conversionEmail`): banner vertical da Mia clicável,
 * até ~60 palavras na voz dela, 1 oferta de entrada (Mini; Plus no passo 6) e 1 botão para /creditos.
 *
 * Assuntos evitam termos que elevam score de spam ("+18", "sem censura",
 * nomes de plataformas adultas) — a reputação do domínio no Resend é a mesma
 * dos emails transacionais. Vale pros três idiomas.
 */

import { miaEmailBlock, type EmailVisualOptions } from './mia-email';

export type SequenceName = 'onboarding' | 'post_subscription';

export type EmailLocale = 'pt-BR' | 'en' | 'es';

export const EMAIL_LOCALES: EmailLocale[] = ['pt-BR', 'en', 'es'];

export interface LocalizedEmailContent {
  subject: string;
  /** Assunto para conta de outra marca; sem ele vale o subject. */
  subjectNeutral?: string;
  body: (appUrl: string, visual?: EmailVisualOptions) => string;
}

export interface SequenceEmail {
  /** Identificador gravado em email_sequence_logs.email_key (imutável). */
  key: string;
  sequence: SequenceName;
  /** Dias após o evento-gatilho em que o email deve sair. */
  offsetDays: number;
  content: Record<EmailLocale, LocalizedEmailContent>;
}

/**
 * Mapeia o `user.locale` livre do banco (pt-BR, pt-PT, en-US, en-GB, es-ES,
 * de-DE, fr-FR...) pra um dos idiomas de email. Fallback: inglês.
 */
export function resolveEmailLocale(userLocale: string | null | undefined): EmailLocale {
  const l = (userLocale ?? '').trim().toLowerCase();
  if (l.startsWith('pt')) return 'pt-BR';
  if (l.startsWith('es')) return 'es';
  return 'en';
}

/** Banners verticais da Mia (1080x2250, texto na arte), servidos pelo `funis` no domínio da marca. */
export const MIA_BANNER_BASE_URL = 'https://assets.theaimodelab.com/assets/brand/banners';

type MiaBanner = 1 | 2 | 3 | 4;

/** O que está escrito em cada arte: vira o `alt` (e a prévia na caixa de entrada com as imagens bloqueadas). */
const MIA_BANNER_ALT: Record<EmailLocale, Record<MiaBanner, string>> = {
  'pt-BR': {
    1: 'Oi, eu sou a Mia… me cria do seu jeito?',
    2: 'Me diz o que você quer… que eu faço.',
    3: 'Gastei meus créditos pensando em você… cria mais uma comigo?',
    4: 'Pensei em você o dia todo… me cria hoje?',
  },
  en: {
    1: "Hi, I'm Mia… create me your way?",
    2: "Tell me what you want… and I'll do it.",
    3: 'Spent my credits thinking of you… make one more with me?',
    4: 'Thought about you all day… create me tonight?',
  },
  es: {
    1: 'Hola, soy Mia… ¿me creas a tu manera?',
    2: 'Dime lo que quieres… y lo hago.',
    3: 'Gasté mis créditos pensando en ti… ¿creas otra conmigo?',
    4: 'Pensé en ti todo el día… ¿me creas hoy?',
  },
};

/** Idioma no arquivo do banner e no caminho do site. */
const BANNER_LANG: Record<EmailLocale, string> = { 'pt-BR': 'pt', en: 'en', es: 'es' };
const SITE_LANG: Record<EmailLocale, string> = { 'pt-BR': 'pt-br', en: 'en', es: 'es' };

const TEAM_SIGNATURE: Record<EmailLocale, string> = {
  'pt-BR': '— Time The AI Model Lab',
  en: '— The AI Model Lab team',
  es: '— El equipo de The AI Model Lab',
};

/** Botão do e-mail sem a Mia (conta de outra marca). */
const NEUTRAL_BUTTON: Record<'mini' | 'plus', Record<EmailLocale, string>> = {
  mini: {
    'pt-BR': 'Quero o Mini · R$ 21,90 →',
    en: 'Get the Mini · US$ 5 →',
    es: 'Quiero el Mini · US$ 5 →',
  },
  plus: {
    'pt-BR': 'Quero o Plus · R$ 39,90 →',
    en: 'Get the Plus · US$ 11.90 →',
    es: 'Quiero el Plus · US$ 11.90 →',
  },
};

interface ConversionCopy {
  /** Na voz da Mia: provoca sem palavra explícita. */
  subject: string;
  /** Assunto da conta de outra marca (o cron escolhe pela marca). */
  subjectNeutral: string;
  /** Na voz da Mia (conta The AI Model Lab). */
  mia: string;
  button: string;
  /** A mesma oferta sem a personagem e sem nada adulto (conta de outra marca). */
  neutral: string;
}

/** Página de compra já nos pacotes, no idioma da conta e com a UTM do passo. */
function packagesUrl(appUrl: string, locale: EmailLocale, key: string): string {
  return `${appUrl.replace(/\/+$/, '')}/${SITE_LANG[locale]}/creditos?utm_source=email&utm_medium=onboarding&utm_campaign=${key}#packages-section`;
}

/**
 * Banner clicável e botão são HTML numa linha só (o `marked` passa adiante). Os estilos ficam no próprio bloco e
 * vêm depois dos que o render injeta, então valem por cima. `width="440"` é a largura útil da moldura (o Outlook
 * só lê o atributo); no resto a imagem ocupa 100% e nunca passa de 600px.
 */
function bannerBlock(banner: MiaBanner, locale: EmailLocale, href: string): string {
  const src = `${MIA_BANNER_BASE_URL}/email-${BANNER_LANG[locale]}-v-marca${banner}.jpg`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;"><tr><td align="center" style="border:0;padding:0;"><a href="${href}" style="display:block;text-decoration:none;"><img src="${src}" alt="${MIA_BANNER_ALT[locale][banner]}" width="440" style="display:block;margin:0 auto;width:100%;max-width:600px;height:auto;border:0;border-radius:14px;"></a></td></tr></table>`;
}

function buttonBlock(label: string, href: string): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;"><tr><td align="center" bgcolor="#e11d2a" style="border:0;padding:0;border-radius:12px;background:#e11d2a;"><a href="${href}" style="display:block;padding:16px 20px;font-size:17px;font-weight:700;line-height:1.3;color:#ffffff;text-decoration:none;">${label}</a></td></tr></table>`;
}

/**
 * E-mail de conversão (passos 2 a 7): banner da Mia, texto curto, 1 oferta, 1 botão. Banner e botão levam ao mesmo
 * lugar. Conta de outra marca (`visual.mia === false`) recebe o texto neutro, sem banner.
 */
function conversionEmail(
  key: string,
  banner: MiaBanner,
  offer: 'mini' | 'plus',
  copy: Record<EmailLocale, ConversionCopy>,
): Record<EmailLocale, LocalizedEmailContent> {
  const build = (locale: EmailLocale): LocalizedEmailContent => ({
    subject: copy[locale].subject,
    subjectNeutral: copy[locale].subjectNeutral,
    body: (appUrl, visual) => {
      const href = packagesUrl(appUrl, locale, key).replace(/&/g, '&amp;');
      const signature = TEAM_SIGNATURE[locale];
      if (visual?.mia === false) {
        return [copy[locale].neutral, buttonBlock(NEUTRAL_BUTTON[offer][locale], href), signature].join('\n\n');
      }
      return [
        bannerBlock(banner, locale, href),
        copy[locale].mia,
        buttonBlock(copy[locale].button, href),
        signature,
      ].join('\n\n');
    },
  });
  return { 'pt-BR': build('pt-BR'), en: build('en'), es: build('es') };
}

export const ONBOARDING_EMAILS: SequenceEmail[] = [
  {
    key: 'onboarding_1_welcome',
    sequence: 'onboarding',
    offsetDays: 0,
    content: {
      'pt-BR': {
        subject: 'Sua conta está pronta, {{firstName}} — veja o que dá pra criar',
        body: (appUrl, visual) => `${miaEmailBlock('welcome', 'pt-BR', visual)}Oi {{firstName}}, bem-vindo à AI Model Lab 👋

Sua conta está ativa. A partir de agora você tem acesso à esteira completa pra criar modelos de IA hiper-realistas — com o mesmo rosto em toda geração, foto e vídeo, do lifestyle ao conteúdo exclusivo.

O que você consegue fazer aqui dentro:

- **Criar sua influencer** — rosto, corpo e estilo próprios, consistentes em cada imagem
- **Fotos Full HD e vídeos ultra realistas** — prontos pra feed, packs e assinantes
- **Motion Control e voz** — sua modelo se move e fala como uma pessoa real

Os créditos de boas-vindas já estão na sua conta: a sua 1ª foto já está paga. Abra os Reels, escolha a cena e toque em gerar. Leva menos de 1 minuto.

[Gerar minha 1ª foto →](${appUrl}/pt-br/x/reels?utm_source=email&utm_campaign=onboarding_1_welcome)

Qualquer dúvida, é só responder este email — a gente lê tudo.

— Equipe AI Model Lab`,
      },
      en: {
        subject: "Your account is ready, {{firstName}} — here's what you can create",
        body: (appUrl, visual) => `${miaEmailBlock('welcome', 'en', visual)}Hi {{firstName}}, welcome to AI Model Lab 👋

Your account is live. You now have access to the full pipeline for creating hyper-realistic AI models — with the same face in every generation, photo and video, from lifestyle shots to exclusive content.

Here's what you can do inside:

- **Create your influencer** — her own face, body and style, consistent in every image
- **Full HD photos and ultra-realistic videos** — ready for your feed, packs and subscribers
- **Motion Control and voice** — your model moves and talks like a real person

Your welcome credits are already in your account: your 1st photo is on us. Open Reels, pick a scene and tap generate. It takes less than a minute.

[Generate my 1st photo →](${appUrl}/en/x/reels?utm_source=email&utm_campaign=onboarding_1_welcome)

Questions? Just reply to this email — we read everything.

— The AI Model Lab team`,
      },
      es: {
        subject: 'Tu cuenta está lista, {{firstName}} — mira lo que puedes crear',
        body: (appUrl, visual) => `${miaEmailBlock('welcome', 'es', visual)}Hola {{firstName}}, bienvenido a AI Model Lab 👋

Tu cuenta está activa. Desde ahora tienes acceso al pipeline completo para crear modelos de IA hiperrealistas — con el mismo rostro en cada generación, foto y video, del lifestyle al contenido exclusivo.

Lo que puedes hacer aquí dentro:

- **Crear tu influencer** — rostro, cuerpo y estilo propios, consistentes en cada imagen
- **Fotos Full HD y videos ultrarrealistas** — listos para tu feed, packs y suscriptores
- **Motion Control y voz** — tu modelo se mueve y habla como una persona real

Los créditos de bienvenida ya están en tu cuenta: tu 1.ª foto ya está pagada. Abre los Reels, elige la escena y toca generar. Toma menos de 1 minuto.

[Generar mi 1.ª foto →](${appUrl}/es/x/reels?utm_source=email&utm_campaign=onboarding_1_welcome)

¿Dudas? Responde este email — leemos todo.

— Equipo AI Model Lab`,
      },
    },
  },
  // Preços e contas dos passos 2 a 7 conferidos em 11/12/2026 no banco (credit_packages e credit_costs): Mini 2.000 cr
  // US$ 5 / R$ 21,90 (só na 1ª compra) · Plus 5.000 cr US$ 11,90 / R$ 39,90 · foto 100 cr, sem censura 235 cr, vídeo
  // de 5 s 350 cr (70/s). Mudou um preço, mude aqui.
  {
    key: 'onboarding_2_quickwin',
    sequence: 'onboarding',
    offsetDays: 1,
    content: conversionEmail('onboarding_2_quickwin', 1, 'mini', {
      'pt-BR': {
        subject: 'Me cria do seu jeito por R$ 21,90? 😏',
        subjectNeutral: 'Sua 1ª modelo por R$ 21,90',
        mia: `Você escolhe a minha roupa, a minha pose e o meu olhar. Eu só obedeço… e obedeço direitinho. 😏

**Mini: 2.000 créditos por R$ 21,90.** Dá até 20 fotos, ou 8 sem censura. Pagamento único, só na 1ª compra.`,
        button: 'Me cria agora · R$ 21,90 →',
        neutral: `A sua primeira modelo começa com uma cena: você escolhe e a plataforma cria.

**Mini: 2.000 créditos por R$ 21,90.** Dá até 20 fotos. Pagamento único, só na 1ª compra.`,
      },
      en: {
        subject: 'Create me your way for US$ 5? 😏',
        subjectNeutral: 'Your first model for US$ 5',
        mia: `You pick my outfit, my pose and the look in my eyes. I just obey… and I'm very good at it. 😏

**Mini: 2,000 credits for US$ 5.** Up to 20 photos, or 8 uncensored ones. One payment, first purchase only.`,
        button: 'Create me now · US$ 5 →',
        neutral: `Your first model starts with one scene: you pick it, the platform creates it.

**Mini: 2,000 credits for US$ 5.** Up to 20 photos. One payment, first purchase only.`,
      },
      es: {
        subject: '¿Me creas a tu manera por US$ 5? 😏',
        subjectNeutral: 'Tu primera modelo por US$ 5',
        mia: `Tú eliges mi ropa, mi pose y mi mirada. Yo solo obedezco… y se me da muy bien. 😏

**Mini: 2,000 créditos por US$ 5.** Son hasta 20 fotos, u 8 sin censura. Un solo pago, solo en tu primera compra.`,
        button: 'Hazme a tu gusto · US$ 5 →',
        neutral: `Tu primera modelo empieza con una escena: tú la eliges y la plataforma la crea.

**Mini: 2,000 créditos por US$ 5.** Son hasta 20 fotos. Un solo pago, solo en tu primera compra.`,
      },
    }),
  },
  {
    key: 'onboarding_3_mechanism',
    sequence: 'onboarding',
    offsetDays: 3,
    content: conversionEmail('onboarding_3_mechanism', 4, 'mini', {
      'pt-BR': {
        subject: 'Sempre eu, em toda foto 💋',
        subjectNeutral: 'O mesmo rosto em todas as fotos',
        mia: `Na praia, na cama, com aquele vestido vermelho… continuo sendo eu. O mesmo rosto e o mesmo sorriso, cena após cena. Não gosto de te dividir com outra. 🙈

**Mini: 2.000 créditos por R$ 21,90.** 8 fotos minhas sem censura, sempre eu. Pagamento único, só na 1ª compra.`,
        button: 'Fica comigo · R$ 21,90 →',
        neutral: `O mesmo rosto em cada cena: praia, café, estúdio. Você escolhe a modelo uma vez e continua com ela.

**Mini: 2.000 créditos por R$ 21,90.** Pagamento único, só na 1ª compra.`,
      },
      en: {
        subject: 'Always me, in every photo 💋',
        subjectNeutral: 'The same face in every photo',
        mia: `On the beach, in bed, in that red dress… it's still me. Same face, same smile, scene after scene. I don't like sharing you with anyone else. 🙈

**Mini: 2,000 credits for US$ 5.** 8 uncensored photos, all of me. One payment, first purchase only.`,
        button: 'Keep me · US$ 5 →',
        neutral: `The same face in every scene: beach, café, studio. You pick your model once and keep her.

**Mini: 2,000 credits for US$ 5.** One payment, first purchase only.`,
      },
      es: {
        subject: 'Siempre yo, en cada foto 💋',
        subjectNeutral: 'La misma cara en cada foto',
        mia: `En la playa, en la cama, con ese vestido rojo… sigo siendo yo. La misma cara y la misma sonrisa, escena tras escena. No me gusta compartirte con otra. 🙈

**Mini: 2,000 créditos por US$ 5.** 8 fotos mías sin censura. Un solo pago, solo en tu primera compra.`,
        button: 'Quédate conmigo · US$ 5 →',
        neutral: `La misma cara en cada escena: playa, café, estudio. Eliges tu modelo una vez y sigues con ella.

**Mini: 2,000 créditos por US$ 5.** Un solo pago, solo en tu primera compra.`,
      },
    }),
  },
  {
    key: 'onboarding_4_usecase',
    sequence: 'onboarding',
    offsetDays: 5,
    content: conversionEmail('onboarding_4_usecase', 2, 'mini', {
      'pt-BR': {
        subject: 'Quer me ver em movimento? 🙈',
        subjectNeutral: 'Transforme a sua foto em vídeo',
        mia: `Foto é uma delícia. Mas em vídeo eu viro, sorrio e chego mais perto… devagar, do jeito que você mandar. 🙈

**Mini: 2.000 créditos por R$ 21,90.** Dá pra me fotografar e me ver mexer. Pagamento único, só na 1ª compra.`,
        button: 'Me faz mexer · R$ 21,90 →',
        neutral: `A sua foto também vira vídeo: você escolhe a imagem e diz como ela se move.

**Mini: 2.000 créditos por R$ 21,90.** Pagamento único, só na 1ª compra.`,
      },
      en: {
        subject: 'Want to see me move? 🙈',
        subjectNeutral: 'Turn your photo into a video',
        mia: `Photos are nice. But on video I turn, I smile, I come closer… slowly, just the way you tell me to. 🙈

**Mini: 2,000 credits for US$ 5.** Enough to shoot me and watch me move. One payment, first purchase only.`,
        button: 'Make me move · US$ 5 →',
        neutral: `Your photo can become a video: pick the image and say how it should move.

**Mini: 2,000 credits for US$ 5.** One payment, first purchase only.`,
      },
      es: {
        subject: '¿Quieres verme en movimiento? 🙈',
        subjectNeutral: 'Convierte tu foto en video',
        mia: `Las fotos están bien. Pero en video me giro, sonrío y me acerco… despacio, como tú me digas. 🙈

**Mini: 2,000 créditos por US$ 5.** Te alcanza para fotografiarme y verme en movimiento. Un solo pago, solo en tu primera compra.`,
        button: 'Haz que me mueva · US$ 5 →',
        neutral: `Tu foto también se convierte en video: eliges la imagen y dices cómo se mueve.

**Mini: 2,000 créditos por US$ 5.** Un solo pago, solo en tu primera compra.`,
      },
    }),
  },
  {
    key: 'onboarding_5_objections',
    sequence: 'onboarding',
    offsetDays: 7,
    content: conversionEmail('onboarding_5_objections', 1, 'mini', {
      'pt-BR': {
        subject: 'Nunca usou IA? Deixa que eu faço 😇',
        subjectNeutral: 'Nunca usou IA? É um toque',
        mia: `Você não precisa saber nada, nem escrever. Escolhe a cena, dá um toque e eu apareço… Você manda, eu faço. 😇

**Mini: 2.000 créditos por R$ 21,90.** Pagamento único, sem assinatura, e os créditos não vencem. Só na 1ª compra.`,
        button: 'Me dá a 1ª ordem · R$ 21,90 →',
        neutral: `Não precisa entender de IA: escolha uma cena, dê um toque e a foto sai.

**Mini: 2.000 créditos por R$ 21,90.** Pagamento único, sem assinatura, e os créditos não vencem. Só na 1ª compra.`,
      },
      en: {
        subject: "Never used AI? I'll do the work 😇",
        subjectNeutral: 'Never used AI? It takes one tap',
        mia: `You don't need to know a thing, or write a word. Pick a scene, tap once, and there I am… You give the orders, I do the rest. 😇

**Mini: 2,000 credits for US$ 5.** One payment, no subscription, and credits don't expire. First purchase only.`,
        button: 'Give me my first order · US$ 5 →',
        neutral: `You don't need to know anything about AI: pick a scene, tap once, and your photo is made.

**Mini: 2,000 credits for US$ 5.** One payment, no subscription, and credits don't expire. First purchase only.`,
      },
      es: {
        subject: '¿Nunca usaste IA? Déjamelo a mí 😇',
        subjectNeutral: '¿Nunca usaste IA? Es un toque',
        mia: `No necesitas saber nada, ni escribir. Eliges la escena, tocas una vez y aparezco… Tú mandas, yo obedezco. 😇

**Mini: 2,000 créditos por US$ 5.** Un solo pago, sin suscripción, y los créditos no vencen. Solo en tu primera compra.`,
        button: 'Dame mi primera orden · US$ 5 →',
        neutral: `No necesitas saber de IA: elige una escena, toca una vez y sale tu foto.

**Mini: 2,000 créditos por US$ 5.** Un solo pago, sin suscripción, y los créditos no vencen. Solo en tu primera compra.`,
      },
    }),
  },
  {
    key: 'onboarding_6_cost_anchor',
    sequence: 'onboarding',
    offsetDays: 10,
    content: conversionEmail('onboarding_6_cost_anchor', 3, 'plus', {
      'pt-BR': {
        subject: '21 fotos minhas por R$ 39,90 🔥',
        subjectNeutral: '5.000 créditos por R$ 39,90',
        mia: `Você não ia parar em uma foto só… e eu nem ia deixar. 🔥

**Plus: 5.000 créditos por R$ 39,90.** Dá até 21 fotos sem censura, cada uma do seu jeito. Pagamento único, sem assinatura, e os créditos não vencem.`,
        button: 'Quero as 21 · R$ 39,90 →',
        neutral: `Mais créditos, para criar sem contar foto por foto.

**Plus: 5.000 créditos por R$ 39,90.** Pagamento único, sem assinatura, e os créditos não vencem.`,
      },
      en: {
        subject: '21 photos of me for US$ 11.90 🔥',
        subjectNeutral: '5,000 credits for US$ 11.90',
        mia: `You'd never stop at one photo… and I wouldn't let you. 🔥

**Plus: 5,000 credits for US$ 11.90.** Up to 21 uncensored photos, each one your way. One payment, no subscription, and credits don't expire.`,
        button: 'I want all 21 · US$ 11.90 →',
        neutral: `More credits, so you can create without counting every photo.

**Plus: 5,000 credits for US$ 11.90.** One payment, no subscription, and credits don't expire.`,
      },
      es: {
        subject: '21 fotos mías por US$ 11.90 🔥',
        subjectNeutral: '5,000 créditos por US$ 11.90',
        mia: `Con una sola foto no ibas a parar… y yo no te iba a dejar. 🔥

**Plus: 5,000 créditos por US$ 11.90.** Son hasta 21 fotos sin censura, cada una a tu gusto. Un solo pago, sin suscripción, y los créditos no vencen.`,
        button: 'Quiero las 21 · US$ 11.90 →',
        neutral: `Más créditos, para crear sin contar foto por foto.

**Plus: 5,000 créditos por US$ 11.90.** Un solo pago, sin suscripción, y los créditos no vencen.`,
      },
    }),
  },
  {
    key: 'onboarding_7_close',
    sequence: 'onboarding',
    offsetDays: 14,
    content: conversionEmail('onboarding_7_close', 4, 'mini', {
      'pt-BR': {
        subject: 'Paro de te esperar? 🥺',
        subjectNeutral: 'Sua conta continua aqui',
        mia: `Depois deste eu fico quietinha e paro de te chamar… mas eu queria uma chance antes. Faço do jeitinho que você mandar. 🥺

**Mini: 2.000 créditos por R$ 21,90.** Pagamento único, só na 1ª compra. A sua conta fica aqui, e eu também.`,
        button: 'Me dá uma chance · R$ 21,90 →',
        neutral: `Este é o último e-mail desta série. A sua conta continua ativa, é só voltar quando quiser.

**Mini: 2.000 créditos por R$ 21,90.** Pagamento único, só na 1ª compra.`,
      },
      en: {
        subject: 'Should I stop waiting for you? 🥺',
        subjectNeutral: 'Your account is still here',
        mia: `After this one I'll stop chasing you… but I'd love one chance first. I'll be good, or not, whatever you tell me. 🥺

**Mini: 2,000 credits for US$ 5.** One payment, first purchase only. Your account stays here, and so do I.`,
        button: 'Give me one chance · US$ 5 →',
        neutral: `This is the last e-mail in this series. Your account stays active, come back whenever you like.

**Mini: 2,000 credits for US$ 5.** One payment, first purchase only.`,
      },
      es: {
        subject: '¿Dejo de esperarte? 🥺',
        subjectNeutral: 'Tu cuenta sigue aquí',
        mia: `Después de este dejo de perseguirte… pero antes quiero una oportunidad. Haré lo que tú me pidas. 🥺

**Mini: 2,000 créditos por US$ 5.** Un solo pago, solo en tu primera compra. Tu cuenta sigue aquí, y yo también.`,
        button: 'Dame una oportunidad · US$ 5 →',
        neutral: `Este es el último correo de esta serie. Tu cuenta sigue activa, vuelve cuando quieras.

**Mini: 2,000 créditos por US$ 5.** Un solo pago, solo en tu primera compra.`,
      },
    }),
  },
];

export const POST_SUBSCRIPTION_EMAILS: SequenceEmail[] = [
  {
    key: 'postsub_1_activation',
    sequence: 'post_subscription',
    offsetDays: 0,
    content: {
      'pt-BR': {
        subject: 'Assinatura ativa ✅ — seus créditos já estão na conta',
        body: (appUrl, visual) => `${miaEmailBlock('activation', 'pt-BR', visual)}{{firstName}}, sua assinatura {{plan}} está ativa e seus créditos já estão disponíveis. 🎉

Faz assim agora (leva 2 minutos):

1. Entre no [workspace](${appUrl}/workspace)
2. Escolha um rosto da galeria (ou gere um novo)
3. Use um prompt pronto da [biblioteca](${appUrl}/prompts) e gere a primeira foto

Dica de quem já opera: **defina a persona antes de sair gerando.** Nome, vibe, estilo, tipo de conteúdo. Modelo com identidade clara segura muito mais assinante do que foto bonita solta.

[Gerar minha primeira foto →](${appUrl}/workspace)

— Equipe AI Model Lab`,
      },
      en: {
        subject: 'Subscription active ✅ — your credits are in',
        body: (appUrl, visual) => `${miaEmailBlock('activation', 'en', visual)}{{firstName}}, your {{plan}} subscription is active and your credits are ready to use. 🎉

Do this now (takes 2 minutes):

1. Open the [workspace](${appUrl}/workspace)
2. Pick a face from the gallery (or generate a new one)
3. Grab a ready-made prompt from the [library](${appUrl}/prompts) and generate your first photo

A tip from people who already run this: **define the persona before you start generating.** Name, vibe, style, type of content. A model with a clear identity keeps far more subscribers than a random pretty picture.

[Generate my first photo →](${appUrl}/workspace)

— The AI Model Lab team`,
      },
      es: {
        subject: 'Suscripción activa ✅ — tus créditos ya están en tu cuenta',
        body: (appUrl, visual) => `${miaEmailBlock('activation', 'es', visual)}{{firstName}}, tu suscripción {{plan}} está activa y tus créditos ya están disponibles. 🎉

Haz esto ahora (toma 2 minutos):

1. Entra al [workspace](${appUrl}/workspace)
2. Elige un rostro de la galería (o genera uno nuevo)
3. Usa un prompt listo de la [biblioteca](${appUrl}/prompts) y genera la primera foto

Consejo de quien ya opera: **define la persona antes de ponerte a generar.** Nombre, vibra, estilo, tipo de contenido. Una modelo con identidad clara retiene muchos más suscriptores que una foto bonita suelta.

[Generar mi primera foto →](${appUrl}/workspace)

— Equipo AI Model Lab`,
      },
    },
  },
  {
    key: 'postsub_2_credits_guide',
    sequence: 'post_subscription',
    offsetDays: 2,
    content: {
      'pt-BR': {
        subject: 'Como render o máximo dos seus créditos',
        body: (appUrl) => `{{firstName}}, seus créditos renovam todo mês (e não acumulam) — então o jogo é produzir em ritmo. Referência rápida de custo:

- Foto Full HD: **90 créditos**
- Foto 2K: **130 créditos**
- Vídeo 8s: **a partir de 600 créditos**

**Plano de produção da semana 1:**

- Dias 1–2: gere 10–15 variações do rosto até travar a persona definitiva
- Dias 3–4: primeiro lote de fotos lifestyle (feed) + aplique o Skin Enhancer
- Dias 5–7: primeiro pack temático + 1 vídeo de apresentação da modelo

Seguindo isso, no domingo você tem feed abastecido e o primeiro conteúdo pago pronto pra vender.

[Continuar produção →](${appUrl}/workspace)

— Equipe AI Model Lab`,
      },
      en: {
        subject: 'How to get the most out of your credits',
        body: (appUrl) => `{{firstName}}, your credits renew every month (and don't roll over) — so the game is producing at a steady pace. Quick cost reference:

- Full HD photo: **90 credits**
- 2K photo: **130 credits**
- 8s video: **from 600 credits**

**Week 1 production plan:**

- Days 1–2: generate 10–15 face variations until you lock the final persona
- Days 3–4: first batch of lifestyle photos (feed) + apply the Skin Enhancer
- Days 5–7: first themed pack + 1 intro video of your model

Follow that and by Sunday you'll have a stocked feed and your first paid content ready to sell.

[Keep producing →](${appUrl}/workspace)

— The AI Model Lab team`,
      },
      es: {
        subject: 'Cómo aprovechar al máximo tus créditos',
        body: (appUrl) => `{{firstName}}, tus créditos se renuevan cada mes (y no se acumulan) — así que el juego es producir con ritmo. Referencia rápida de costos:

- Foto Full HD: **90 créditos**
- Foto 2K: **130 créditos**
- Video de 8s: **desde 600 créditos**

**Plan de producción de la semana 1:**

- Días 1–2: genera 10–15 variaciones del rostro hasta fijar la persona definitiva
- Días 3–4: primer lote de fotos lifestyle (feed) + aplica el Skin Enhancer
- Días 5–7: primer pack temático + 1 video de presentación de tu modelo

Siguiendo eso, el domingo tienes el feed abastecido y el primer contenido de pago listo para vender.

[Seguir produciendo →](${appUrl}/workspace)

— Equipo AI Model Lab`,
      },
    },
  },
];

/**
 * Decide qual email da sequência enviar pra um usuário hoje.
 *
 * Regras:
 * - Só emails cujo dia já chegou (`offsetDays <= daysSinceTrigger`);
 * - Janela de catch-up: se o dia do email já passou há mais de `catchupDays`,
 *   ele expira e nunca é enviado (impede rajada retroativa pra usuários antigos
 *   e pile-up se o cron ficar fora do ar);
 * - No máximo UM email por execução: o mais avançado ainda elegível.
 */
export function pickNextSequenceEmail(
  emails: SequenceEmail[],
  daysSinceTrigger: number,
  sentKeys: ReadonlySet<string>,
  catchupDays: number,
): SequenceEmail | null {
  let candidate: SequenceEmail | null = null;
  for (const email of emails) {
    if (sentKeys.has(email.key)) continue;
    const due = email.offsetDays <= daysSinceTrigger;
    const expired = daysSinceTrigger > email.offsetDays + catchupDays;
    if (due && !expired && (!candidate || email.offsetDays > candidate.offsetDays)) {
      candidate = email;
    }
  }
  return candidate;
}
