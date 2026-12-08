// marked é ESM: o Markdown vira o próprio texto no teste (as asserções leem o conteúdo)
jest.mock('../../admin-emails/helpers/markdown.helper', () => ({
  renderMarkdownToEmailHtml: jest.fn(async (md: string) => md),
}));
import { SubscriptionStatus } from '@prisma/client';
import {
  MAX_NUDGES_PER_WEEK,
  MODEL_WAITING_SEQUENCE,
  MODEL_WAITING_TYPE,
  ModelWaitingService,
  PROMPT_URL_ENCODED_MAX,
  creationImageFor,
  dueModelWaitingStep,
  modelWaitingKey,
  promptForUrl,
  studioPathFor,
} from '../model-waiting.service';
import {
  RENEWAL_REMINDER_HOLDOUT_SEQUENCE,
  RENEWAL_REMINDER_SEQUENCE,
  RenewalReminderService,
  isMonthlyRenewal,
  isRenewalReminderHoldout,
  renewalReminderKey,
} from '../renewal-reminder.service';
import { RetencaoService, parsePackCodes, productCodeOf } from '../retencao.service';
import { PROACTIVE_OPT_OUT_KEY, isFlagOn } from '../retencao-flags';
import { billingDescriptorFor, descriptorSentence, sanitizeDescriptor } from '../../payments/billing-descriptor';
import { buildRenewalReminderEmail, withDescriptorLine } from '../../email-sequences/retencao-templates';
import { x1TelegramUrl, x1WhatsAppUrl } from '../../email/x1-footer';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = new Date('2026-11-28T15:00:00.000Z');

function configOf(env: Record<string, string>) {
  return { get: jest.fn((key: string) => env[key]) } as any;
}

describe('flags e descritor (candy-retencao)', () => {
  it('flag só liga com on/true/1; ausente = desligada', () => {
    expect(isFlagOn(undefined)).toBe(false);
    expect(isFlagOn('')).toBe(false);
    expect(isFlagOn('off')).toBe(false);
    expect(isFlagOn('on')).toBe(true);
    expect(isFlagOn('TRUE')).toBe(true);
  });

  it('descritor: sem env = null (nada muda); com env = frase nas 3 línguas', () => {
    expect(billingDescriptorFor('perfectpay', {})).toBeNull();
    expect(billingDescriptorFor('cakto', { BILLING_DESCRIPTOR: 'X' })).toBeNull();
    expect(billingDescriptorFor('perfectpay', { BILLING_DESCRIPTOR: 'PERFECTPAY*TAML' })).toBe('PERFECTPAY*TAML');
    expect(billingDescriptorFor('cakto', { BILLING_DESCRIPTOR_CAKTO: 'CAKTO*AIMODEL' })).toBe('CAKTO*AIMODEL');
    expect(billingDescriptorFor('stripe', { BILLING_DESCRIPTOR: 'X' })).toBeNull();
    expect(sanitizeDescriptor('<script>')).toBeNull();
    expect(descriptorSentence('pt-BR', 'PP*TAML')).toBe('A cobrança aparece na fatura como PP*TAML.');
    expect(descriptorSentence('es', 'PP*TAML')).toBe('El cobro aparece en tu estado de cuenta como PP*TAML.');
    expect(descriptorSentence('en', 'PP*TAML')).toBe('The charge shows on your statement as PP*TAML.');
  });

  it('e-mail de ativação: sem descritor o texto volta idêntico; com descritor, entra antes da assinatura', () => {
    const body = 'Oi\n\nTexto\n\n— Equipe AI Model Lab';
    expect(withDescriptorLine(body, 'pt-BR', null)).toBe(body);
    expect(withDescriptorLine(body, 'pt-BR', 'PP*TAML')).toBe(
      'Oi\n\nTexto\n\n_A cobrança aparece na fatura como PP*TAML._\n\n— Equipe AI Model Lab',
    );
  });
});

describe('ModelWaitingService (L10)', () => {
  const USER = {
    id: 'u1',
    email: 'cliente@example.com',
    name: 'Ana',
    locale: 'pt-BR',
    country: 'BR',
    signupBrand: null,
    isActive: true,
    marketingOptOut: false,
  };
  const CREATION = {
    id: 'gen1',
    type: 'TEXT_TO_IMAGE',
    prompt: 'praia, biquíni vermelho',
    creditsConsumed: 40,
    influencer_id: 'inf1',
    influencers: { id: 'inf1', name: 'Luna', is_deleted: false },
    outputs: [{ url: 'https://cdn.example.com/out.jpg', thumbnailUrl: null, mimeType: 'image/jpeg' }],
  };

  function setup(env: Record<string, string> = { PROACTIVE_MODEL_NUDGE: 'on' }, over: Record<string, any> = {}) {
    const prisma = {
      generation: {
        groupBy: jest.fn(async () => [{ userId: 'u1', _max: { createdAt: new Date(NOW.getTime() - 50 * HOUR) } }]),
        findFirst: jest.fn(async () => ('creation' in over ? over.creation : CREATION)),
      },
      user: { findUnique: jest.fn(async () => over.user ?? USER) },
      influencers: { findFirst: jest.fn(async () => ('influencer' in over ? over.influencer : { id: 'inf1', name: 'Luna' })) },
      emailSequenceLog: {
        findUnique: jest.fn(async () => over.optOut ?? null),
        count: jest.fn(async () => over.sentThisWeek ?? 0),
        findMany: jest.fn(async () => over.weekLogs ?? []),
        create: jest.fn(async () => {
          if (over.claimError) throw over.claimError;
          return { id: 'claim1' };
        }),
        update: jest.fn(async () => ({})),
        delete: jest.fn(async () => ({})),
      },
    };
    const notifications = { create: jest.fn(async () => ({ id: 'n1' })) };
    const emailService = { sendRawEmail: jest.fn(async () => ({ id: 'resend-1' })) };
    const service = new ModelWaitingService(prisma as any, notifications as any, emailService as any, configOf(env));
    return { service, prisma, notifications, emailService };
  }

  it('flag desligada (padrão): não lê o banco nem envia', async () => {
    const { service, prisma, notifications, emailService } = setup({});
    await expect(service.run(NOW)).resolves.toEqual({ candidates: 0, sent: 0 });
    expect(prisma.generation.groupBy).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
    expect(emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('flag ligada: reserva antes de enviar e manda a ÚLTIMA criação dela no e-mail e no sino com botão', async () => {
    const { service, prisma, notifications, emailService } = setup();
    await expect(service.run(NOW)).resolves.toEqual({ candidates: 1, sent: 1 });

    const lastActivity = new Date(NOW.getTime() - 50 * HOUR);
    expect(prisma.emailSequenceLog.create).toHaveBeenCalledWith({
      data: { userId: 'u1', sequence: MODEL_WAITING_SEQUENCE, emailKey: modelWaitingKey('u1', lastActivity, 'h48') },
      select: { id: true },
    });
    expect(prisma.emailSequenceLog.create.mock.invocationCallOrder[0]).toBeLessThan(
      emailService.sendRawEmail.mock.invocationCallOrder[0],
    );
    const mail = (emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.subject).toBe('Luna está esperando você · Quer mais como esta?');
    expect(mail.html).toContain('https://cdn.example.com/out.jpg');
    expect(mail.html).toContain('Gerar mais como esta · 40 créditos');

    const [, type, data] = notifications.create.mock.calls[0] as any[];
    expect(type).toBe(MODEL_WAITING_TYPE);
    expect(data).toMatchObject({ imageUrl: 'https://cdn.example.com/out.jpg', modelName: 'Luna', cost: 40, step: 'h48' });
    expect(data.ctaPath).toContain('/x?mode=image');
    expect(data.ctaPath).toContain('pin=inf1');
  });

  it('chave "Receber fotos da minha modelo" desligada, descadastro, teto semanal e sem modelo: nada sai', async () => {
    for (const over of [
      { optOut: { id: 'x' } },
      { user: { ...USER, marketingOptOut: true } },
      { sentThisWeek: MAX_NUDGES_PER_WEEK },
      { influencer: null },
      { creation: null },
    ]) {
      const { service, emailService, notifications } = setup(undefined, over);
      await expect(service.run(NOW)).resolves.toMatchObject({ sent: 0 });
      expect(emailService.sendRawEmail).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    }
  });

  it('reserva já existe: não envia 2×; erro no envio apaga a reserva', async () => {
    const dup = setup(undefined, { claimError: Object.assign(new Error('unique'), { code: 'P2002' }) });
    await expect(dup.service.run(NOW)).resolves.toMatchObject({ sent: 0 });
    expect(dup.emailService.sendRawEmail).not.toHaveBeenCalled();

    const fail = setup();
    fail.emailService.sendRawEmail.mockRejectedValueOnce(new Error('resend down'));
    await expect(fail.service.run(NOW)).resolves.toMatchObject({ sent: 0 });
    expect(fail.prisma.emailSequenceLog.delete).toHaveBeenCalledWith({ where: { id: 'claim1' } });
  });

  it('passos: 48 h e 5º dia; parada há 7+ dias não entra (sem rajada ao ligar)', () => {
    expect(dueModelWaitingStep(47 * HOUR)).toBeNull();
    expect(dueModelWaitingStep(49 * HOUR)).toBe('h48');
    expect(dueModelWaitingStep(5 * DAY + HOUR)).toBe('d5');
    expect(dueModelWaitingStep(7 * DAY)).toBeNull();
    expect(studioPathFor('a b', 'inf1', true)).toBe('/x?mode=video&pin=inf1&prompt=a+b');
    expect(studioPathFor(null, null, false)).toBe('/x?mode=image');
  });
});

describe('ModelWaitingService · varredura, foto e link (revisão 28/11)', () => {
  const LAST = new Date(NOW.getTime() - 50 * HOUR);
  function scanSetup(over: Record<string, any> = {}) {
    const prisma = {
      generation: {
        groupBy: jest.fn(async () => over.rows ?? [{ userId: 'u1', _max: { createdAt: LAST } }, { userId: 'u2', _max: { createdAt: LAST } }]),
      },
      emailSequenceLog: { findMany: jest.fn(async () => over.logs ?? []) },
    };
    const service = new ModelWaitingService(prisma as any, {} as any, {} as any, configOf({ PROACTIVE_MODEL_NUDGE: 'on' }));
    return { service, prisma };
  }

  it('filtra no banco antes de fatiar (TAML, modelo, chave, descadastro) e ordena pela mais antiga', async () => {
    const { service, prisma } = scanSetup();
    await expect(service.findDueAccounts(NOW)).resolves.toHaveLength(2);
    const args = (prisma.generation.groupBy.mock.calls[0] as any[])[0];
    expect(args.where.user).toMatchObject({
      isActive: true,
      marketingOptOut: false,
      influencers: { some: { is_deleted: false } },
      emailSequenceLogs: { none: { emailKey: PROACTIVE_OPT_OUT_KEY } },
    });
    expect(args.where.user.OR).toEqual([{ signupBrand: null }, { signupBrand: { not: 'funvmake' } }]);
    expect(args.having).toEqual({ createdAt: { _max: { lte: new Date(NOW.getTime() - 48 * HOUR) } } });
    expect(args.orderBy).toEqual({ _max: { createdAt: 'asc' } });
  });

  it('quem já recebeu este passo do ciclo ou levou 2 na semana não ocupa vaga', async () => {
    const { service } = scanSetup({
      logs: [
        { userId: 'u1', emailKey: modelWaitingKey('u1', LAST, 'h48') },
        { userId: 'u2', emailKey: 'model_waiting:u2:1:h48' },
        { userId: 'u2', emailKey: 'model_waiting:u2:1:d5' },
      ],
    });
    await expect(service.findDueAccounts(NOW)).resolves.toEqual([]);
  });

  it('foto: áudio e vídeo sem capa ficam de fora; sem mimeType só com extensão de imagem', () => {
    const out = (url: string | null, thumbnailUrl: string | null, mimeType: string | null) => ({ url, thumbnailUrl, mimeType });
    expect(creationImageFor('VOICE_CLONE' as any, out('https://c.example/a.mp3', null, null))).toBeNull();
    expect(creationImageFor('FACE_SWAP' as any, out('https://c.example/v.mp4', null, null))).toBeNull();
    expect(creationImageFor('FACE_SWAP' as any, out('https://c.example/v.mp4', 'https://c.example/v.jpg', 'video/mp4'))).toEqual({
      imageUrl: 'https://c.example/v.jpg',
      isVideo: true,
    });
    expect(creationImageFor('TEXT_TO_IMAGE' as any, out('https://c.example/i.webp?x=1', null, null))).toEqual({
      imageUrl: 'https://c.example/i.webp?x=1',
      isVideo: false,
    });
    expect(creationImageFor('TEXT_TO_VIDEO' as any, out('https://c.example/v.mp4', null, 'video/mp4'))).toBeNull();
  });

  it('prompt com acento cabe codificado no limite e a modelo (pin) vem antes do prompt', () => {
    const long = 'é'.repeat(900);
    const cut = promptForUrl(long);
    expect(new URLSearchParams({ p: cut }).toString().length - 2).toBeLessThanOrEqual(PROMPT_URL_ENCODED_MAX);
    expect(cut.length).toBeGreaterThan(100);
    const path = studioPathFor(long, 'inf1', false);
    expect(path.indexOf('pin=inf1')).toBeLessThan(path.indexOf('prompt='));
    expect(path.length).toBeLessThan(1200);
    expect(promptForUrl('curto')).toBe('curto');
  });

  it('sino falhou depois do e-mail sair: a reserva fica; conta Funvmake não entra', async () => {
    const prisma = {
      user: { findUnique: jest.fn(async () => ({ id: 'u1', email: 'a@example.com', name: 'Ana', locale: 'pt-BR', country: 'BR', signupBrand: null as string | null, isActive: true, marketingOptOut: false })) },
      emailSequenceLog: {
        findUnique: jest.fn(async () => null),
        count: jest.fn(async () => 0),
        create: jest.fn(async () => ({ id: 'claim1' })),
        update: jest.fn(async () => ({})),
        delete: jest.fn(async () => ({})),
      },
      influencers: { findFirst: jest.fn(async () => ({ id: 'inf1', name: 'Luna' })) },
      generation: {
        findFirst: jest.fn(async () => ({
          id: 'g1', type: 'TEXT_TO_IMAGE', prompt: 'x', creditsConsumed: 40, influencer_id: 'inf1',
          influencers: { id: 'inf1', name: 'Luna', is_deleted: false },
          outputs: [{ url: 'https://cdn.example.com/o.jpg', thumbnailUrl: null, mimeType: 'image/jpeg' }],
        })),
      },
    };
    const notifications = { create: jest.fn(async () => { throw new Error('db timeout'); }) };
    const emailService = { sendRawEmail: jest.fn(async () => ({ id: 'resend-1' })) };
    const service = new ModelWaitingService(prisma as any, notifications as any, emailService as any, configOf({ PROACTIVE_MODEL_NUDGE: 'on' }));
    await expect(service.nudge('u1', LAST, NOW)).resolves.toBe(true);
    expect(prisma.emailSequenceLog.delete).not.toHaveBeenCalled();

    const before = process.env.FUNVMAKE_FRONTEND_URL;
    process.env.FUNVMAKE_FRONTEND_URL = 'https://funvmake.example.com';
    try {
      prisma.user.findUnique.mockResolvedValueOnce({ id: 'u1', email: 'a@example.com', name: 'Ana', locale: 'pt-BR', country: 'BR', signupBrand: 'funvmake', isActive: true, marketingOptOut: false });
      await expect(service.nudge('u1', LAST, NOW)).resolves.toBe(false);
    } finally {
      if (before === undefined) delete process.env.FUNVMAKE_FRONTEND_URL;
      else process.env.FUNVMAKE_FRONTEND_URL = before;
    }
  });
});

describe('RenewalReminderService (L17)', () => {
  const SUB = {
    id: 'sub1',
    userId: 'u1',
    currentPeriodStart: new Date(NOW.getTime() + 2.5 * DAY - 30 * DAY),
    currentPeriodEnd: new Date(NOW.getTime() + 2.5 * DAY),
    paymentProvider: 'perfectpay',
    plan: { slug: 'pro', name: 'Plan Pro', basePlanSlug: null as string | null },
    user: { id: 'u1', email: 'c@example.com', name: 'Carlos', locale: 'en', country: 'US', signupBrand: null as string | null },
  };

  function setup(env: Record<string, string> = { RENEWAL_REMINDER_EMAIL: 'on' }, over: Record<string, any> = {}) {
    const prisma = {
      subscription: { findMany: jest.fn(async () => over.subs ?? [SUB]) },
      payment: { findFirst: jest.fn(async () => ('payment' in over ? over.payment : { amountCents: 2490, currency: 'USD', createdAt: new Date(NOW.getTime() - 27 * DAY) })) },
      creditBalance: { findUnique: jest.fn(async () => ({ planCreditsUsed: 1234 })) },
      planPrice: { findFirst: jest.fn(async () => ('planPrice' in over ? over.planPrice : null)) },
      emailSequenceLog: {
        create: jest.fn(async () => ({ id: 'claim1' })),
        update: jest.fn(async () => ({})),
        delete: jest.fn(async () => ({})),
      },
    };
    const emailService = { sendRawEmail: jest.fn(async () => ({ id: 'resend-1' })) };
    const service = new RenewalReminderService(prisma as any, emailService as any, configOf(env));
    return { service, prisma, emailService };
  }

  it('flag desligada (padrão): não lê o banco nem envia', async () => {
    const { service, prisma, emailService } = setup({});
    await expect(service.run(NOW)).resolves.toEqual({ due: 0, sent: 0, holdout: 0 });
    expect(prisma.subscription.findMany).not.toHaveBeenCalled();
    expect(emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('flag ligada: D-3 com plano, valor real da última cobrança, créditos usados e o nome na fatura', async () => {
    const { service, prisma, emailService } = setup({ RENEWAL_REMINDER_EMAIL: 'on', BILLING_DESCRIPTOR: 'PERFECTPAY*TAML' });
    await expect(service.run(NOW)).resolves.toEqual({ due: 1, sent: 1, holdout: 0 });
    const where = (prisma.subscription.findMany.mock.calls[0] as any[])[0].where;
    expect(where).toMatchObject({ status: SubscriptionStatus.ACTIVE, cancelAtPeriodEnd: false });
    expect(prisma.emailSequenceLog.create).toHaveBeenCalledWith({
      data: { userId: 'u1', sequence: RENEWAL_REMINDER_SEQUENCE, emailKey: renewalReminderKey('sub1', SUB.currentPeriodEnd) },
      select: { id: true },
    });
    const mail = (emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.html).toContain('$24.90');
    expect(mail.html).toContain('PERFECTPAY*TAML');
    expect(mail.html).toContain('1,234 credits');
    expect(mail.html).toContain('Manage subscription');
  });

  it('1º mês de entrada: o D-3 diz o preço e o nome do plano CHEIO (a PP renova a 19,90, não aos 14,90 da entrada)', async () => {
    const entrada = { ...SUB, plan: { slug: 'creator-entrada', name: 'Creator 1st month', basePlanSlug: 'creator' } };
    const { service, prisma, emailService } = setup(undefined, {
      subs: [entrada],
      payment: { amountCents: 1490, currency: 'USD', createdAt: new Date(NOW.getTime() - 27 * DAY) },
      planPrice: { priceCents: 1990, plan: { name: 'Creator' } },
    });
    await expect(service.run(NOW)).resolves.toEqual({ due: 1, sent: 1, holdout: 0 });
    expect(prisma.planPrice.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { currency: 'USD', isActive: true, plan: { slug: 'creator' } } }),
    );
    const mail = (emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.html).toContain('$19.90');
    expect(mail.html).not.toContain('$14.90');
  });

  it('1º mês de entrada sem o preço do plano cheio: pula (nunca diz um valor errado)', async () => {
    const entrada = { ...SUB, plan: { slug: 'creator-entrada', name: 'Creator 1st month', basePlanSlug: 'creator' } };
    const { service, emailService } = setup(undefined, { subs: [entrada], planPrice: null });
    await expect(service.run(NOW)).resolves.toEqual({ due: 1, sent: 0, holdout: 0 });
    expect(emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('só mensal: anual, ciclo longo e cobrança de outro ciclo ficam de fora (o texto diz "este mês")', async () => {
    const annual = setup(undefined, { subs: [{ ...SUB, plan: { slug: 'pro-anual', name: 'Pro anual', basePlanSlug: 'pro' } }] });
    await expect(annual.service.run(NOW)).resolves.toEqual({ due: 0, sent: 0, holdout: 0 });
    const longCycle = setup(undefined, { subs: [{ ...SUB, currentPeriodStart: new Date(SUB.currentPeriodEnd.getTime() - 365 * DAY) }] });
    await expect(longCycle.service.run(NOW)).resolves.toEqual({ due: 0, sent: 0, holdout: 0 });
    const oldPayment = setup(undefined, { payment: { amountCents: 2490, currency: 'USD', createdAt: new Date(NOW.getTime() - 60 * DAY) } });
    await expect(oldPayment.service.run(NOW)).resolves.toEqual({ due: 1, sent: 0, holdout: 0 });
    expect(oldPayment.emailService.sendRawEmail).not.toHaveBeenCalled();
    expect(isMonthlyRenewal(SUB)).toBe(true);
  });

  it('conta da Funvmake: "Gerenciar assinatura" aponta para o site dela', async () => {
    const before = process.env.FUNVMAKE_FRONTEND_URL;
    process.env.FUNVMAKE_FRONTEND_URL = 'https://funvmake.example.com';
    try {
      const { service, emailService } = setup(undefined, { subs: [{ ...SUB, user: { ...SUB.user, signupBrand: 'funvmake' } }] });
      await expect(service.run(NOW)).resolves.toEqual({ due: 1, sent: 1, holdout: 0 });
      const mail = (emailService.sendRawEmail.mock.calls[0] as any[])[0];
      expect(mail.html).toContain('https://funvmake.example.com/en/perfil');
      expect(mail.html).not.toContain('theaimodelab.com/en/perfil');
      // a Mia e o bot são da TAML: na Funvmake a frase do banco pede para responder o e-mail
      expect(mail.html).toContain('or just reply to this email.');
      expect(mail.html).not.toContain('t.me/');
    } finally {
      if (before === undefined) delete process.env.FUNVMAKE_FRONTEND_URL;
      else process.env.FUNVMAKE_FRONTEND_URL = before;
    }
  });

  it('pré-pago e assinatura sem cobrança concluída ficam de fora', async () => {
    const prepaid = setup(undefined, { subs: [{ ...SUB, plan: { slug: 'pro-30d', name: 'Pro 30 dias', basePlanSlug: null } }] });
    await expect(prepaid.service.run(NOW)).resolves.toEqual({ due: 0, sent: 0, holdout: 0 });
    const noPayment = setup(undefined, { payment: null });
    await expect(noPayment.service.run(NOW)).resolves.toEqual({ due: 1, sent: 0, holdout: 0 });
    expect(noPayment.emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  // 07/12/2026: frase do banco nas 3 línguas + holdout de 20% (sha256 do subscriptionId)
  // 'sub1' cai no tratado e 'sub12' no controle (1º byte do sha256: 154 e 100)
  const CONTROL_SUB = { ...SUB, id: 'sub12' };

  it('holdout: determinístico por subscriptionId, ~20% no controle', () => {
    expect(isRenewalReminderHoldout('sub1')).toBe(false);
    expect(isRenewalReminderHoldout('sub12')).toBe(true);
    expect(isRenewalReminderHoldout('sub12')).toBe(isRenewalReminderHoldout('sub12'));
    let control = 0;
    for (let i = 0; i < 10000; i++) if (isRenewalReminderHoldout(`sub-${i}`)) control++;
    expect(control / 10000).toBeGreaterThan(0.18);
    expect(control / 10000).toBeLessThan(0.22);
  });

  it('controle: não envia e grava a mesma linha de log (mesma emailKey) marcada como holdout', async () => {
    const { service, prisma, emailService } = setup(undefined, { subs: [CONTROL_SUB] });
    await expect(service.run(NOW)).resolves.toEqual({ due: 1, sent: 0, holdout: 1 });
    expect(emailService.sendRawEmail).not.toHaveBeenCalled();
    expect(prisma.emailSequenceLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.emailSequenceLog.create).toHaveBeenCalledWith({
      data: {
        userId: 'u1',
        sequence: RENEWAL_REMINDER_HOLDOUT_SEQUENCE,
        emailKey: renewalReminderKey('sub12', SUB.currentPeriodEnd),
      },
      select: { id: true },
    });
    expect(prisma.emailSequenceLog.delete).not.toHaveBeenCalled();
    expect(prisma.emailSequenceLog.update).not.toHaveBeenCalled();
  });

  it('controle: mesma elegibilidade do tratado (sem cobrança do ciclo = nem grava) e dedupe por ciclo', async () => {
    const noPayment = setup(undefined, { subs: [CONTROL_SUB], payment: null });
    await expect(noPayment.service.run(NOW)).resolves.toEqual({ due: 1, sent: 0, holdout: 0 });
    expect(noPayment.prisma.emailSequenceLog.create).not.toHaveBeenCalled();

    const dup = setup(undefined, { subs: [CONTROL_SUB] });
    dup.prisma.emailSequenceLog.create.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(dup.service.run(NOW)).resolves.toEqual({ due: 1, sent: 0, holdout: 0 });
    expect(dup.emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('tratado e controle juntos: só o tratado recebe, os dois ficam no log com o rótulo do grupo', async () => {
    const { service, prisma, emailService } = setup(undefined, { subs: [SUB, CONTROL_SUB] });
    await expect(service.run(NOW)).resolves.toEqual({ due: 2, sent: 1, holdout: 1 });
    expect(emailService.sendRawEmail).toHaveBeenCalledTimes(1);
    const sequences = (prisma.emailSequenceLog.create.mock.calls as any[]).map((call) => call[0].data.sequence);
    expect(sequences.sort()).toEqual([RENEWAL_REMINDER_SEQUENCE, RENEWAL_REMINDER_HOLDOUT_SEQUENCE].sort());
  });

  it('tratado (EN): frase do banco com os links de WhatsApp e Telegram do rodapé x1, sem oferta', async () => {
    const { service, emailService } = setup();
    await expect(service.run(NOW)).resolves.toEqual({ due: 1, sent: 1, holdout: 0 });
    const mail = (emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.html).toContain("If your bank blocks online or international purchases, unlock them in your bank's app before");
    expect(mail.html).toContain(`[WhatsApp](${x1WhatsAppUrl('en')})`);
    expect(mail.html).toContain(`[Telegram](${x1TelegramUrl('en')})`);
    expect(mail.html).not.toMatch(/bonus|discount|free|\+\d+ credits/i);
  });

  it('língua certa: PT (BR) e ES (MX) com a frase e os links no idioma da conta', async () => {
    const pt = setup(undefined, { subs: [{ ...SUB, user: { ...SUB.user, locale: 'pt-BR', country: 'BR' } }] });
    await pt.service.run(NOW);
    const ptMail = (pt.emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(ptMail.html).toContain('Se o seu banco bloquear compra online ou internacional, libere no app do banco antes de');
    expect(ptMail.html).toContain(`chame a gente no [WhatsApp](${x1WhatsAppUrl('pt')}) ou no [Telegram](${x1TelegramUrl('pt')})`);
    expect(ptMail.html).not.toContain('If your bank');

    const es = setup(undefined, { subs: [{ ...SUB, user: { ...SUB.user, locale: 'es', country: 'MX' } }] });
    await es.service.run(NOW);
    const esMail = (es.emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(esMail.html).toContain('Si tu banco bloquea compras online o internacionales, libéralas en la app del banco antes del');
    expect(esMail.html).toContain(`escríbenos por [WhatsApp](${x1WhatsAppUrl('es')}) o [Telegram](${x1TelegramUrl('es')})`);
    expect(esMail.html).not.toContain('If your bank');
  });

  it('Funvmake ou EMAIL_X1_LINKS=off: a frase do banco sai sem os links da Mia ("responda este e-mail")', async () => {
    const off = setup({ RENEWAL_REMINDER_EMAIL: 'on', EMAIL_X1_LINKS: 'off' });
    await off.service.run(NOW);
    const offMail = (off.emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(offMail.html).toContain('unlock them in your bank');
    expect(offMail.html).toContain('or just reply to this email.');
    expect(offMail.html).not.toContain('t.me/');

    const pt = buildRenewalReminderEmail(
      { planName: 'Pro', renewAt: SUB.currentPeriodEnd, amountCents: 4990, currency: 'BRL', descriptor: null, creditsUsed: 0, manageUrl: 'https://x.test/p', contact: null },
      'pt-BR',
      { mia: false },
    );
    expect(pt.body).toContain('ou é só responder este e-mail.');
    expect(pt.body).not.toContain('WhatsApp');
  });

  it('flag desligada: nem o tratado nem o controle gravam ou recebem nada', async () => {
    const { service, prisma, emailService } = setup({}, { subs: [SUB, CONTROL_SUB] });
    await expect(service.run(NOW)).resolves.toEqual({ due: 0, sent: 0, holdout: 0 });
    expect(prisma.subscription.findMany).not.toHaveBeenCalled();
    expect(prisma.emailSequenceLog.create).not.toHaveBeenCalled();
    expect(emailService.sendRawEmail).not.toHaveBeenCalled();
  });
});

describe('RetencaoService (L10 chave + L27 compra do Pack)', () => {
  function setup(env: Record<string, string> = {}, over: Record<string, any> = {}) {
    const prisma = {
      emailSequenceLog: {
        findUnique: jest.fn(async () => over.optOut ?? null),
        create: jest.fn(async () => {
          if (over.createError) throw over.createError;
          return { id: 'x' };
        }),
        deleteMany: jest.fn(async () => ({ count: 1 })),
      },
      pendingFreeGenerationGrant: {
        findMany: jest.fn(async () => over.grants ?? [{ externalEventId: 'PPCPMT1', createdAt: new Date('2026-11-20T10:00:00Z') }]),
      },
      webhookLog: { findFirst: jest.fn(async () => over.log ?? { payload: { product: { code: 'PPPBFJAQ' } } }) },
    };
    return { service: new RetencaoService(prisma as any, configOf(env)), prisma };
  }

  it('status: chave indisponível com a flag off; compra do Pack com origem e data', async () => {
    const { service } = setup();
    await expect(service.status('u1', NOW)).resolves.toEqual({
      proactiveMedia: { available: false, optedIn: true },
      packPurchase: { origin: 'pack', productCode: 'PPPBFJAQ', purchasedAt: '2026-11-20T10:00:00.000Z' },
    });
  });

  it('produto que não é Pack ou sem compra: packPurchase null (o cartão não aparece)', async () => {
    await expect(setup({}, { log: { payload: { product: { code: 'PPU38CQDTOD' } } } }).service.packPurchase('u1', NOW)).resolves.toBeNull();
    await expect(setup({}, { grants: [] }).service.packPurchase('u1', NOW)).resolves.toBeNull();
    expect(parsePackCodes('')).toEqual(new Set(['PPPBFJAQ', 'PPPBFJAR', 'PPPBFM1J', 'PPPBFHBE', 'PPPBFHC5']));
    expect(parsePackCodes(' abc ,DEF')).toEqual(new Set(['ABC', 'DEF']));
    expect(productCodeOf(null)).toBeNull();
  });

  it('L27: só a compra que o job paga (04/11 a 01/12 00h BRT), a mais antiga da conta (1 bônus por pessoa)', async () => {
    const { service, prisma } = setup();
    await service.packPurchase('u1', NOW);
    const args = (prisma.pendingFreeGenerationGrant.findMany.mock.calls[0] as any[])[0];
    expect(args.where.createdAt).toEqual({
      gte: new Date('2026-11-04T03:00:00.000Z'),
      lt: new Date('2026-12-01T03:00:00.000Z'),
    });
    expect(args.orderBy).toEqual({ createdAt: 'asc' });
    // antes da janela abrir, nada é lido
    const early = setup();
    await expect(early.service.packPurchase('u1', new Date('2026-11-01T00:00:00Z'))).resolves.toBeNull();
    expect(early.prisma.pendingFreeGenerationGrant.findMany).not.toHaveBeenCalled();
  });

  it('chave "Receber fotos da minha modelo": desligar grava 1 linha (idempotente), ligar apaga', async () => {
    const { service, prisma } = setup({ PROACTIVE_MODEL_NUDGE: 'on' });
    await expect(service.setProactiveMedia('u1', false)).resolves.toEqual({ optedIn: false });
    expect(prisma.emailSequenceLog.create).toHaveBeenCalledWith({
      data: { userId: 'u1', sequence: 'proactive_media_pref', emailKey: PROACTIVE_OPT_OUT_KEY },
    });
    const again = setup({}, { createError: Object.assign(new Error('dup'), { code: 'P2002' }) });
    await expect(again.service.setProactiveMedia('u1', false)).resolves.toEqual({ optedIn: false });
    await expect(service.setProactiveMedia('u1', true)).resolves.toEqual({ optedIn: true });
    expect(prisma.emailSequenceLog.deleteMany).toHaveBeenCalled();

    const optedOut = setup({ PROACTIVE_MODEL_NUDGE: 'on' }, { optOut: { id: 'x' } });
    await expect(optedOut.service.status('u1', NOW)).resolves.toMatchObject({
      proactiveMedia: { available: true, optedIn: false },
    });
  });
});
