import { PaymentStatus } from '@prisma/client';
import { LifecycleEmailsService } from '../lifecycle-emails.service';
import {
  buildCreditsDepletedEmail,
  buildLowBalanceEmail,
  CREDIT_OFFERS,
  type CreditsDepletedData,
} from '../../email-sequences/lifecycle-templates';
import { EMAIL_LOCALES } from '../../email-sequences/onboarding-sequence-templates';

const APP = 'https://www.theaimodelab.com';
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-11T14:00:00Z');

const SITE = { en: 'en', es: 'es', 'pt-BR': 'pt-br' } as const;
const SIGNATURE = {
  en: 'The AI Model Lab team',
  es: 'El equipo de The AI Model Lab',
  'pt-BR': 'Time The AI Model Lab',
} as const;

/** Texto sem o bloco HTML da Mia. */
const copyOf = (body: string) => body.replace(/<table[\s\S]*<\/table>\s*/, '');

describe('e-mail de créditos esgotados', () => {
  const variants: { name: string; data: Omit<CreditsDepletedData, 'appUrl'> }[] = [
    { name: 'grátis, 1ª compra', data: { freePlan: true, offer: 'mini' } },
    { name: 'grátis que já pagou', data: { freePlan: true, offer: 'plus' } },
    { name: 'pagante', data: { daysUntilRenewal: 17 } },
    { name: 'pagante sem renovação', data: { daysUntilRenewal: null } },
  ];

  for (const v of variants) {
    for (const locale of EMAIL_LOCALES) {
      for (const mia of [true, false]) {
        it(`${v.name} (${locale}, mia=${mia}): 1 oferta, 1 link, sem preço de plano`, () => {
          const { subject, body } = buildCreditsDepletedEmail({ appUrl: APP, ...v.data }, locale, { mia });
          const copy = copyOf(body);
          const offer = v.data.offer ?? 'plus';
          const other = offer === 'mini' ? 'plus' : 'mini';

          expect(subject).toContain(CREDIT_OFFERS[offer].price[locale]);
          expect(copy).toContain(`${CREDIT_OFFERS[offer].price[locale]}.**`);
          expect(`${subject}${copy}`).not.toContain(CREDIT_OFFERS[other].price[locale]);
          expect(copy.match(/\]\(https?:\/\/[^)]+\)/g)).toEqual([
            `](${APP}/${SITE[locale]}/creditos?utm_source=email&utm_medium=lifecycle&utm_campaign=credits-depleted#packages-section)`,
          ]);
          expect(copy).not.toMatch(/\b0 cr|upgrade|\/month|\/mes\b|\/mês|avulso|undefined|null|NaN/i);
          expect(copy.trimEnd().endsWith(SIGNATURE[locale])).toBe(true);
          expect(subject).not.toMatch(/18\+|uncensored|sem censura|sin censura/i);
        });
      }
    }
  }

  it('assuntos decididos, literais', () => {
    const mini = (l: (typeof EMAIL_LOCALES)[number]) =>
      buildCreditsDepletedEmail({ appUrl: APP, freePlan: true, offer: 'mini' }, l).subject;
    expect(mini('en')).toBe("US$ 5 and I'm yours again 😏");
    expect(mini('es')).toBe('US$ 5 y vuelvo a ser tuya 😏');
    expect(mini('pt-BR')).toBe('R$ 21,90 e eu volto a ser sua 😏');
  });

  it('quantas fotos cabem: Mini = 8, Plus = 21 (235 créditos cada)', () => {
    const text = (data: Omit<CreditsDepletedData, 'appUrl'>) => buildCreditsDepletedEmail({ appUrl: APP, ...data }, 'en').body;
    expect(text({ freePlan: true, offer: 'mini' })).toContain('**8 uncensored 2K photos of me**');
    expect(text({})).toContain('**21 uncensored 2K photos of me**');
  });

  for (const locale of EMAIL_LOCALES) {
    it(`(${locale}) conta grátis nunca lê que o crédito renova; pagante lê em quantos dias`, () => {
      const free = buildCreditsDepletedEmail({ appUrl: APP, freePlan: true, offer: 'mini', daysUntilRenewal: 17 }, locale).body;
      const paid = buildCreditsDepletedEmail({ appUrl: APP, daysUntilRenewal: 17 }, locale).body;
      const unknown = buildCreditsDepletedEmail({ appUrl: APP, daysUntilRenewal: null }, locale).body;
      expect(free).not.toMatch(/17/);
      expect(paid).toMatch(/\*\*17 (days|días|dias)\*\*/);
      expect(unknown).not.toMatch(/\d+ (days|días|dias)/);
    });

    it(`(${locale}) outra marca: sem a Mia, sem a fala dela e sem conteúdo adulto`, () => {
      for (const v of variants) {
        const { subject, body } = buildCreditsDepletedEmail({ appUrl: APP, ...v.data }, locale, { mia: false });
        expect(`${subject}${body}`).not.toMatch(/uncensored|sem censura|sin censura|Mia\b|😏|tuya|yours again|volto a ser|<table/i);
      }
    });

    it(`(${locale}) saldo baixo leva utm no link`, () => {
      const { body } = buildLowBalanceEmail({ appUrl: APP, totalCredits: 2100, monthlyCredits: 12000 }, locale);
      expect(body).toContain(`](${APP}/${SITE[locale]}/creditos?utm_source=email&utm_medium=lifecycle&utm_campaign=low-balance#packages-section)`);
    });
  }
});

interface SubInput {
  slug?: string;
  credits?: number;
  monthly?: number;
  days?: number;
  interval?: string;
  cancelAtPeriodEnd?: boolean;
  brand?: string | null;
  locale?: string;
  logs?: { emailKey: string; sentAt: Date }[];
}

function run(subs: SubInput[], paidUsers: string[] = []) {
  const rows = subs.map((s, i) => ({
    currentPeriodStart: new Date(NOW.getTime() - 10 * DAY),
    currentPeriodEnd: new Date(NOW.getTime() + (s.days ?? 20) * DAY + 1000),
    cancelAtPeriodEnd: s.cancelAtPeriodEnd ?? false,
    plan: {
      slug: s.slug ?? 'free',
      name: s.slug ?? 'Free',
      creditsPerMonth: s.monthly ?? (s.slug && s.slug !== 'free' ? 12000 : 0),
      billingInterval: s.interval ?? 'month',
    },
    user: {
      id: `u${i}`,
      email: `u${i}@mail.com`,
      name: 'Ana Silva',
      locale: s.locale ?? 'en-US',
      signupBrand: s.brand ?? null,
      creditBalance: { planCreditsRemaining: 0, bonusCreditsRemaining: s.credits ?? 0 },
      emailSequenceLogs: s.logs ?? [],
    },
  }));
  const prisma = {
    subscription: {
      findMany: jest.fn(({ where }) => Promise.resolve(where.status === 'CANCELED' ? [] : rows)),
    },
    payment: {
      findFirst: jest.fn(({ where }) =>
        Promise.resolve(where.status === PaymentStatus.COMPLETED && paidUsers.includes(where.userId) ? { id: 'p' } : null),
      ),
    },
    emailSequenceLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const emailService = { sendRawEmail: jest.fn().mockResolvedValue({ id: 're_1' }) };
  const config = { get: (key: string) => (key === 'LIFECYCLE_EMAILS_ENABLED' ? 'true' : key === 'FRONTEND_URL' ? APP : '') };
  const cronLogger = { wrap: (_: unknown, fn: () => unknown) => fn() };
  const service = new LifecycleEmailsService(prisma as never, emailService as never, config as never, cronLogger as never);
  return service.processLifecycleEmails().then(() => ({
    mails: emailService.sendRawEmail.mock.calls.map(([m]) => m as { to: string; subject: string; html: string }),
    keys: prisma.emailSequenceLog.create.mock.calls.map(([c]) => c.data.emailKey as string),
  }));
}

describe('quem recebe cada e-mail de crédito', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('conta grátis: só com saldo 0 (1 a 99 créditos não recebe nada)', async () => {
    const { mails } = await run([{ credits: 0 }, { credits: 1 }, { credits: 99 }, { credits: 234 }]);
    expect(mails.map((m) => m.to)).toEqual(['u0@mail.com']);
  });

  it('conta grátis: Mini na 1ª compra, Plus para quem já pagou', async () => {
    const { mails } = await run([{}, {}], ['u1']);
    expect(mails[0].subject).toBe("US$ 5 and I'm yours again 😏");
    expect(mails[1].subject).toBe("US$ 11.90 and I'm yours again 😏");
    expect(mails[0].html).not.toMatch(/renew|in <strong[^>]*>\d+ days/);
  });

  it('pagante: abaixo de 235 recebe só o de esgotado; de 235 a 20% da cota, só o de saldo baixo', async () => {
    const { mails, keys } = await run([
      { slug: 'creator', credits: 0 },
      { slug: 'creator', credits: 234 },
      { slug: 'creator', credits: 235 },
      { slug: 'creator', credits: 2400 },
      { slug: 'creator', credits: 2401 },
    ]);
    expect(keys).toEqual([
      'lifecycle-low-balance-u2-2026-12-01',
      'lifecycle-low-balance-u3-2026-12-01',
      'lifecycle-depleted-u0-2026-12-01',
      'lifecycle-depleted-u1-2026-12-01',
    ]);
    expect(mails[3].subject).toContain('US$ 11.90');
    expect(mails[3].html).toContain('20 days');
  });

  it('um por ciclo: quem já recebeu não recebe de novo, nem com a chave antiga', async () => {
    const sentAt = new Date(NOW.getTime() - 5 * DAY);
    const { mails } = await run([
      { logs: [{ emailKey: 'lifecycle-depleted-u0-2026-12-01', sentAt }] },
      { slug: 'pro', credits: 100, logs: [{ emailKey: 'lifecycle-depleted-u1-2026-12-01', sentAt }] },
    ]);
    expect(mails).toHaveLength(0);
  });

  it('faltando menos de 5 dias para renovar não sai', async () => {
    expect((await run([{ slug: 'pro', credits: 100, days: 4 }])).mails).toHaveLength(0);
  });

  it('não promete renovação que não vem: cancelado, pré-pago, série, anual e período maior que um mês', async () => {
    const { mails } = await run([
      { slug: 'pro', cancelAtPeriodEnd: true },
      { slug: 'creator-30d' },
      { slug: 'serie-mensal', monthly: 0 },
      { slug: 'pro-anual', interval: 'year' },
      { slug: 'pro', days: 46 },
    ]);
    expect(mails).toHaveLength(5);
    for (const mail of mails) expect(mail.html).not.toMatch(/\d+ days/);
  });

  it('pt-BR e es saem no idioma e no preço da conta, com o link do site', async () => {
    const { mails } = await run([{ locale: 'pt-BR' }, { locale: 'es-ES' }]);
    expect(mails[0].subject).toBe('R$ 21,90 e eu volto a ser sua 😏');
    expect(mails[0].html).toContain(`${APP}/pt-br/creditos?utm_source=email&amp;utm_medium=lifecycle&amp;utm_campaign=credits-depleted#packages-section`);
    expect(mails[1].subject).toBe('US$ 5 y vuelvo a ser tuya 😏');
    expect(mails[1].html).toContain(`${APP}/es/creditos?`);
  });

  it('conta da Funvmake: sem a Mia e sem conteúdo adulto', async () => {
    const before = process.env.FUNVMAKE_FRONTEND_URL;
    process.env.FUNVMAKE_FRONTEND_URL = 'https://www.funvmake.com';
    try {
      const { mails } = await run([{ brand: 'funvmake' }]);
      expect(mails[0].subject).toBe('2,000 more credits for US$ 5');
      expect(mails[0].html).not.toMatch(/uncensored|yours again|assets\/mia/i);
      expect((mails[0] as unknown as { brand: { key: string } }).brand.key).toBe('funvmake');
    } finally {
      if (before === undefined) delete process.env.FUNVMAKE_FRONTEND_URL;
      else process.env.FUNVMAKE_FRONTEND_URL = before;
    }
  });
});
