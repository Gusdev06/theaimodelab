import { resolveBrand } from '../../brand/brand';
import { EmailService } from '../../email/email.service';
import { EmailPreferencesController } from '../email-preferences.controller';
import { EMAIL_UNSUBSCRIBE_EVENT, EmailPreferencesService } from '../email-preferences.service';
import { signUnsubscribe, unsubscribeUrl, verifyUnsubscribe } from '../unsubscribe-token.util';

type Env = Record<string, string>;
const BASE_ENV: Env = {
  RESEND_API_KEY: 're_teste',
  RESEND_FROM_EMAIL: 'The AI Model Lab <noreply@exemplo.com>',
  FRONTEND_URL: 'https://www.theaimodelab.com',
  JWT_ACCESS_SECRET: 'segredo-de-teste',
};
const config = (env: Env) => ({ get: (key: string) => env[key] }) as never;

function mailer(env: Env = BASE_ENV) {
  const service = new EmailService(config(env));
  service.onModuleInit();
  const send = jest.fn(async (_message: any) => ({ data: { id: 'resend-1' }, error: null }));
  const batchSend = jest.fn(async (messages: any[]) => ({ data: { data: messages.map((_, i) => ({ id: `resend-${i}` })) }, error: null }));
  (service as any).client = { emails: { send }, batch: { send: batchSend } };
  return { service, send, batchSend };
}

function preferences(accountsFound = 1, env: Env = BASE_ENV) {
  const prisma = {
    user: { updateMany: jest.fn(async (_args: any) => ({ count: accountsFound })) },
    analyticsEvent: { create: jest.fn(async (_args: any) => ({})) },
  };
  const service = new EmailPreferencesService(prisma as never, config(env));
  return { prisma, service, controller: new EmailPreferencesController(service) };
}

/** e, t, l do link que saiu no e-mail */
const linkParams = (url: string) => {
  const query = new URL(url).searchParams;
  return { e: query.get('e') as string, t: query.get('t') as string, l: query.get('l') as string };
};
const response = () => ({ type: jest.fn() }) as any;

describe('link de descadastro', () => {
  it('assina o e-mail normalizado e só aceita o token daquele e-mail', () => {
    const token = signUnsubscribe(' Ana@Exemplo.com ', 's');
    expect(verifyUnsubscribe('ana@exemplo.com', token, 's')).toBe(true);
    expect(verifyUnsubscribe('bia@exemplo.com', token, 's')).toBe(false);
    expect(verifyUnsubscribe('ana@exemplo.com', token, 'outro')).toBe(false);
    expect(verifyUnsubscribe('ana@exemplo.com', '', 's')).toBe(false);
  });

  it('sem segredo no ambiente não há link e nenhum token é aceito', () => {
    expect(unsubscribeUrl('ana@exemplo.com', 'pt', () => undefined)).toBeNull();
    expect(verifyUnsubscribe('ana@exemplo.com', signUnsubscribe('ana@exemplo.com', ''), '')).toBe(false);
  });
});

describe('EmailService · e-mail de marketing', () => {
  const message = { to: 'Ana@exemplo.com', subject: 'Oi', html: '<html><body><p>oi</p></body></html>' };

  it('ganha a linha de descadastro e os cabeçalhos do um clique', async () => {
    const { service, send } = mailer();
    await service.sendRawEmail({ ...message, x1Locale: 'pt', marketing: { locale: 'pt' } });
    const sent = send.mock.calls[0][0];
    const url = /<(.+)>/.exec(sent.headers['List-Unsubscribe'])![1];
    expect(url.startsWith('https://api.theaimodelab.com/api/v1/email/unsubscribe?')).toBe(true);
    expect(sent.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(sent.html).toContain('>Descadastrar</a>');
    expect(sent.html).toContain(url.replace(/&/g, '&amp;'));
    expect(sent.html.indexOf('data-unsubscribe-footer')).toBeLessThan(sent.html.indexOf('</body>'));
    expect(preferences().service.isValidLink(linkParams(url).e, linkParams(url).t)).toBe(true);
  });

  it('sem `marketing` (senha, recibo, cobrança) sai igual a antes', async () => {
    const { service, send } = mailer();
    await service.sendRawEmail(message);
    expect(send.mock.calls[0][0]).toEqual({ from: BASE_ENV.RESEND_FROM_EMAIL, to: [message.to], subject: 'Oi', html: message.html });
  });

  it('conta da outra marca leva só os cabeçalhos', async () => {
    const env = { ...BASE_ENV, FUNVMAKE_FRONTEND_URL: 'https://funvmake.exemplo' };
    const { service, send } = mailer(env);
    await service.sendRawEmail({ ...message, brand: resolveBrand('funvmake', (key) => env[key as keyof typeof env]), marketing: { locale: 'en' } });
    expect(send.mock.calls[0][0].html).not.toContain('data-unsubscribe-footer');
    expect(send.mock.calls[0][0].headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('EMAIL_UNSUBSCRIBE_LINKS=off desliga', async () => {
    const { service, send } = mailer({ ...BASE_ENV, EMAIL_UNSUBSCRIBE_LINKS: 'off' });
    await service.sendRawEmail({ ...message, marketing: { locale: 'en' } });
    expect(send.mock.calls[0][0]).not.toHaveProperty('headers');
    expect(send.mock.calls[0][0].html).toBe(message.html);
  });

  it('em lote, cada pessoa recebe o próprio link', async () => {
    const { service, batchSend } = mailer();
    const results = await service.sendBatchEmails([
      { ...message, to: 'ana@exemplo.com', marketing: { locale: 'es' } },
      { ...message, to: 'bia@exemplo.com', marketing: { locale: 'en' } },
      { ...message, to: 'sem@exemplo.com' },
    ]);
    const [ana, bia, plain] = batchSend.mock.calls[0][0];
    expect(linkParams(/<(.+)>/.exec(ana.headers['List-Unsubscribe'])![1]).e).toBe('ana@exemplo.com');
    expect(linkParams(/<(.+)>/.exec(bia.headers['List-Unsubscribe'])![1]).e).toBe('bia@exemplo.com');
    expect(ana.html).toContain('Darte de baja');
    expect(plain).not.toHaveProperty('headers');
    expect(results.map((r) => r.id)).toEqual(['resend-0', 'resend-1', 'resend-2']);
  });
});

describe('rota de descadastro', () => {
  const link = () => linkParams(unsubscribeUrl('ana@exemplo.com', 'pt', (key) => BASE_ENV[key])!);

  it('abrir o link só pergunta: não descadastra (antivírus abre links sozinho)', () => {
    const { controller, prisma } = preferences();
    const { e, t, l } = link();
    const html = controller.unsubscribeGet(e, t, l);
    expect(html).toContain('Sair dos e-mails de marketing?');
    expect(html).toContain(`<form method="post" action="?e=ana%40exemplo.com&amp;t=${t}&amp;l=pt-BR&amp;page=1"`);
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it('link inválido não mostra o botão', () => {
    const { controller } = preferences();
    const html = controller.unsubscribeGet('ana@exemplo.com', 'x', 'en');
    expect(html).toContain('invalid or expired');
    expect(html).not.toContain('<form');
  });

  it('botão da página descadastra e responde em HTML', async () => {
    const { controller, prisma } = preferences();
    const { e, t } = link();
    const res = response();
    const body = await controller.unsubscribePost(e, t, res, 'es', '1');
    expect(body).toContain('Te diste de baja');
    expect(res.type).toHaveBeenCalledWith('html');
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { email: { equals: 'ana@exemplo.com', mode: 'insensitive' } },
      data: { marketingOptOut: true },
    });
    expect(prisma.analyticsEvent.create).not.toHaveBeenCalled();
  });

  it('um clique do Gmail (POST sem página) descadastra e responde JSON', async () => {
    const { controller, prisma } = preferences();
    const { e, t } = link();
    await expect(controller.unsubscribePost(e, t, response())).resolves.toEqual({ success: true });
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
  });

  it('e-mail sem conta fica guardado para a próxima campanha', async () => {
    const { controller, prisma } = preferences(0);
    const { e, t } = link();
    await controller.unsubscribePost(e, t, response());
    expect(prisma.analyticsEvent.create).toHaveBeenCalledWith({
      data: { eventName: EMAIL_UNSUBSCRIBE_EVENT, payload: { email: 'ana@exemplo.com' } },
    });
  });

  it('parâmetro ausente ou repetido na URL é link inválido, não erro', () => {
    const { service } = preferences();
    const { t } = link();
    expect(service.isValidLink(undefined as never, t)).toBe(false);
    expect(service.isValidLink(['ana@exemplo.com', 'bia@exemplo.com'] as never, t)).toBe(false);
    expect(service.isValidLink('ana@exemplo.com', [t, t] as never)).toBe(false);
  });

  it('token errado não mexe em nada', async () => {
    const { controller, prisma } = preferences();
    await expect(controller.unsubscribePost('ana@exemplo.com', 'x', response())).resolves.toEqual({ success: false });
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
    expect(prisma.analyticsEvent.create).not.toHaveBeenCalled();
  });
});
