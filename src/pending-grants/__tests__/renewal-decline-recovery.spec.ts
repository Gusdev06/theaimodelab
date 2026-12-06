// marked é ESM: o Markdown vira o próprio texto no teste (as asserções leem o conteúdo)
jest.mock('../../admin-emails/helpers/markdown.helper', () => ({ renderMarkdownToEmailHtml: jest.fn(async (md: string) => md) }));
import { SubscriptionStatus } from '@prisma/client';
import {
  RECOVERY_LINK_AFTER_MS,
  RENEWAL_DECLINED_TYPE,
  RENEWAL_RECOVERY_SEQUENCE,
  RenewalDeclineRecoveryService,
  basePlanSlugOf,
  dueRecoveryStep,
  isRecoveryPlanAllowed,
  isRecoveryProviderAllowed,
  isRenewalRecoveryEnabled,
  parseRecoveryKey,
  prepaidUrlForProvider,
  recoveryBonusCreditsFor,
  recoveryCampaignKey,
  withCheckoutIdentity,
} from '../renewal-decline-recovery.service';
import { buildRenewalDeclinedEmail, renewalDeclineReasonOf, renewalDeclinedBellText } from '../../email-sequences/retencao-templates';

/** candy-retencao L04: régua D0/D3/D7 da renovação recusada (Perfect Pay/Cakto) + travas do PLANO-1K-DIA A2 (05/12). */
const NOW = new Date('2026-11-24T15:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const PERIOD_END = new Date('2026-11-24T00:00:00.000Z');
const SUB = {
  id: 'sub1',
  userId: 'u1',
  status: SubscriptionStatus.ACTIVE,
  currentPeriodEnd: PERIOD_END,
  cancelAtPeriodEnd: false,
  paymentProvider: 'perfectpay',
  plan: { id: 'plan-pro', slug: 'pro', name: 'Pro', basePlanSlug: null, checkoutUrl: 'https://checkout.centerpag.com/pay/PPU38CQDTOD' },
};
const USER = {
  id: 'u1',
  email: 'cliente@example.com',
  name: 'Carlos',
  locale: 'en',
  country: 'US',
  signupBrand: null,
  isActive: true,
  marketingOptOut: false,
};
const DECLINED = { code: 'PPCPMTB5HNKTEST', sale_status_enum: 5, sale_status_detail: 'Request not authorized' };

type Overrides = {
  paidBefore?: number;
  claimError?: any;
  sub?: any;
  subUnique?: any;
  user?: any;
  refunded?: boolean;
  ownD0?: boolean;
  earlierLogs?: any[];
};

function makeService(env: Record<string, string> = { RECOVERY_PP_ENABLED: 'on' }, overrides: Overrides = {}) {
  const prisma = {
    user: { findUnique: jest.fn(async () => overrides.user ?? USER) },
    subscription: {
      findFirst: jest.fn(async () => ('sub' in overrides ? overrides.sub : SUB)),
      findUnique: jest.fn(async () => overrides.subUnique ?? SUB),
    },
    payment: {
      count: jest.fn(async () => overrides.paidBefore ?? 1),
      findFirst: jest.fn(async (args: any) => (overrides.refunded && args?.where?.status === 'REFUNDED' ? { id: 'pay-refunded' } : null)),
    },
    creditBalance: { findUnique: jest.fn(async () => ({ planCreditsRemaining: 1200, bonusCreditsRemaining: 300 })) },
    plan: {
      findFirst: jest.fn(async () => null),
      findUnique: jest.fn(async () => ({ checkoutUrl: SUB.plan.checkoutUrl, prices: [] })),
    },
    emailSequenceLog: {
      create: jest.fn(async () => {
        if (overrides.claimError) throw overrides.claimError;
        return { id: 'claim1' };
      }),
      update: jest.fn(async () => ({})),
      delete: jest.fn(async () => ({})),
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(async () => (overrides.ownD0 ? { id: 'own-d0' } : null)),
    },
    webhookLog: { findMany: jest.fn(async () => overrides.earlierLogs ?? []) },
    $transaction: jest.fn(async (fn: any) => fn({ emailSequenceLog: { create: jest.fn(async () => ({})) } })),
  };
  const notifications = { create: jest.fn(async () => ({ id: 'n1' })) };
  const emailService = { sendRawEmail: jest.fn(async () => ({ id: 'resend-1' })) };
  const config = { get: jest.fn((key: string) => env[key]) };
  const service = new RenewalDeclineRecoveryService(prisma as any, notifications as any, emailService as any, config as any);
  return { service, prisma, notifications, emailService };
}

/** Faz o cron achar 1 campanha com o D0 há `ageMs` e devolve o que ele fez. */
async function runAtAge(made: ReturnType<typeof makeService>, ageMs: number) {
  const startedAt = new Date(NOW.getTime() - ageMs);
  const campaign = recoveryCampaignKey('u1', 'sub1', PERIOD_END);
  made.prisma.emailSequenceLog.findMany
    .mockResolvedValueOnce([{ userId: 'u1', emailKey: `${campaign}:d0`, sentAt: startedAt }] as any)
    .mockResolvedValueOnce([{ emailKey: `${campaign}:d0` }] as any);
  return made.service.runSteps(NOW);
}

describe('RenewalDeclineRecoveryService (L04)', () => {
  it('flag desligada (padrão): não lê o banco, não manda nada', async () => {
    const { service, prisma, notifications, emailService } = makeService({});
    await expect(service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('disabled');
    await expect(service.runSteps(NOW)).resolves.toEqual({ won: 0, sent: 0 });
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.emailSequenceLog.findMany).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
    expect(emailService.sendRawEmail).not.toHaveBeenCalled();
    expect(isRenewalRecoveryEnabled({})).toBe(false);
  });

  it('D0 reserva ANTES de enviar e sai SEM link: motivo do banco + a PP tenta de novo 1×/dia; sino sem botão', async () => {
    const { service, prisma, notifications, emailService } = makeService();
    await expect(service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('created');

    const campaign = recoveryCampaignKey('u1', 'sub1', PERIOD_END);
    expect(prisma.emailSequenceLog.create).toHaveBeenCalledWith({
      data: { userId: 'u1', sequence: RENEWAL_RECOVERY_SEQUENCE, emailKey: `${campaign}:d0` },
      select: { id: true },
    });
    expect(prisma.emailSequenceLog.create.mock.invocationCallOrder[0]).toBeLessThan(
      emailService.sendRawEmail.mock.invocationCallOrder[0],
    );
    const mail = (emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.subject).toBe("Your Pro renewal didn't go through");
    expect(mail.html).toContain('1,500 credits');
    expect(mail.html).toContain('because the bank did not authorize the transaction');
    expect(mail.html).toContain('Perfect Pay, retries the charge once a day');
    // marca TAML: o contato é o rodapé WhatsApp + Telegram que o EmailService põe
    expect(mail.html).toContain('just message us on WhatsApp or Telegram below');
    expect(mail.html).toContain('mia30-leva1.jpg');
    // a fala da Mia no D0 não pede "pague em 1 toque" (não há botão)
    expect(mail.html).toContain('Sort out the card and stay with me?');
    expect(mail.html).not.toMatch(/Pay in 1 tap/i);
    // nenhum link de pagamento enquanto a PP retenta (cobrança dupla)
    expect(mail.html).not.toContain('PPU38CQHN67');
    expect(mail.html).not.toContain('checkout.centerpag.com');
    expect(mail.html).not.toContain('Renew now');
    expect(prisma.plan.findUnique).not.toHaveBeenCalled();

    const [, type, data] = notifications.create.mock.calls[0] as any[];
    expect(type).toBe(RENEWAL_DECLINED_TYPE);
    expect(data).toMatchObject({ step: 'd0' });
    expect(data).not.toHaveProperty('ctaUrl');
    expect(data).not.toHaveProperty('checkoutUrl');
    expect(data).not.toHaveProperty('ctaLabel');
    expect(data.reason).toContain('Perfect Pay tries again once a day');
    expect(data.imageUrl).toContain('/mia/');
  });

  it('1ª compra (nunca pagou esta assinatura) fica com o DeclineFallbackService', async () => {
    const { service, emailService } = makeService(undefined, { paidBefore: 0 });
    await expect(service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('first_purchase');
    expect(emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('postback que não é recusa ou retentativa no mesmo ciclo: nada sai em dobro', async () => {
    const notDeclined = makeService();
    await expect(notDeclined.service.onPerfectpayPostback({ sale_status_enum: 1 }, USER.email, null)).resolves.toBe('not_declined');

    const dup = makeService(undefined, { claimError: Object.assign(new Error('unique'), { code: 'P2002' }) });
    await expect(dup.service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('duplicate');
    expect(dup.emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('erro no envio apaga a reserva e não derruba o webhook', async () => {
    const { service, prisma, emailService } = makeService();
    emailService.sendRawEmail.mockRejectedValueOnce(new Error('resend down'));
    await expect(service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('error');
    expect(prisma.emailSequenceLog.delete).toHaveBeenCalledWith({ where: { id: 'claim1' } });
  });

  it('passos pela idade da campanha: o 1º com link só a partir do 4º dia; D7 só com bônus; ganhou = fim', () => {
    const none = new Set<string>();
    expect(RECOVERY_LINK_AFTER_MS).toBe(4 * DAY);
    expect(dueRecoveryStep(1 * DAY, none, true)).toBeNull();
    // dia 3: a PP ainda pode fazer a última retentativa (D+3) → nada de link ainda
    expect(dueRecoveryStep(3 * DAY + 1000, none, true)).toBeNull();
    expect(dueRecoveryStep(4 * DAY + 1000, none, true)).toBe('d3');
    expect(dueRecoveryStep(7 * DAY + 1000, new Set(['d0', 'd3']), true)).toBe('d7');
    expect(dueRecoveryStep(7 * DAY + 1000, new Set(['d0', 'd3']), false)).toBeNull();
    expect(dueRecoveryStep(4 * DAY + 1000, new Set(['won']), true)).toBeNull();
    // cron perdido não vira rajada retroativa
    expect(dueRecoveryStep(12 * DAY, new Set(['d0']), true)).toBeNull();
  });

  it('cron: no 3º dia não manda nada; no 4º manda o D3 com o avulso de 30 d', async () => {
    const day3 = makeService();
    await expect(runAtAge(day3, 3 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(day3.emailService.sendRawEmail).not.toHaveBeenCalled();

    const day4 = makeService();
    await expect(runAtAge(day4, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 1 });
    const mail = (day4.emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.subject).toBe('Your Pro is still waiting, {{firstName}}'.replace('{{firstName}}', 'Carlos'));
    expect(mail.html).toContain('PPU38CQHN67');
    const [, , data] = day4.notifications.create.mock.calls[0] as any[];
    expect(data).toMatchObject({ step: 'd3', ctaLabel: 'Renew now', ctaUrl: 'https://checkout.centerpag.com/pay/PPU38CQHN67' });
  });

  it('bônus de prejuízo zero: 2.000 no Creator/Pro/Advanced, 0 no Studio (−4,23 no pior caso) e em plano sem conta', () => {
    expect(recoveryBonusCreditsFor({ slug: 'pro' }, {})).toBe(2000);
    expect(recoveryBonusCreditsFor({ slug: 'advanced' }, {})).toBe(2000);
    expect(recoveryBonusCreditsFor({ slug: 'studio' }, {})).toBe(0);
    expect(recoveryBonusCreditsFor({ slug: 'studio-anual' }, {})).toBe(0);
    expect(recoveryBonusCreditsFor({ slug: 'ultra-basic' }, {})).toBe(0);
    expect(recoveryBonusCreditsFor({ slug: 'pro' }, { RECOVERY_PP_BONUS_CREDITS: 'pro:9000' })).toBe(2000);
    expect(basePlanSlugOf({ slug: 'creator-30d' })).toBe('creator');
  });

  it('só Creator, Pro e Advanced (slug exato): Studio, Agency, anual e plano antigo ficam fora; a env pode estreitar', async () => {
    expect(isRecoveryPlanAllowed({ slug: 'creator' }, {})).toBe(true);
    expect(isRecoveryPlanAllowed({ slug: 'Pro' }, {})).toBe(true);
    expect(isRecoveryPlanAllowed({ slug: 'advanced' }, {})).toBe(true);
    expect(isRecoveryPlanAllowed({ slug: 'studio' }, {})).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'agency' }, {})).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'pro-anual' }, {})).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'ultra-basic' }, {})).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'creator' }, { RECOVERY_PP_PLANS: 'pro' })).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'creator' }, { RECOVERY_PP_PLANS: ' , ' })).toBe(true);

    for (const slug of ['studio', 'agency', 'pro-anual']) {
      const made = makeService(undefined, { sub: { ...SUB, plan: { ...SUB.plan, slug } } });
      await expect(made.service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('plan_excluded');
      expect(made.prisma.emailSequenceLog.create).not.toHaveBeenCalled();
      expect(made.emailService.sendRawEmail).not.toHaveBeenCalled();
    }
  });

  it('plano fora da régua com campanha aberta: o cron não manda mais nada', async () => {
    const made = makeService(undefined, { subUnique: { ...SUB, plan: { ...SUB.plan, slug: 'studio' } } });
    await expect(runAtAge(made, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(made.emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('só a Perfect Pay por padrão: a Cakto em R$ fica fora até a env incluir; na Cakto o D0 não promete retentativa', async () => {
    expect(isRecoveryProviderAllowed('perfectpay', {})).toBe(true);
    expect(isRecoveryProviderAllowed('cakto', {})).toBe(false);
    expect(isRecoveryProviderAllowed('cakto', { RECOVERY_PP_PROVIDERS: 'perfectpay,cakto' })).toBe(true);

    const off = makeService();
    await expect(
      off.service.onRenewalDeclined({ provider: 'cakto', declined: true, email: USER.email, subscriptionCode: null, now: NOW }),
    ).resolves.toBe('provider_excluded');
    expect(off.prisma.user.findUnique).not.toHaveBeenCalled();

    const on = makeService({ RECOVERY_PP_ENABLED: 'on', RECOVERY_PP_PROVIDERS: 'perfectpay,cakto' }, { sub: { ...SUB, paymentProvider: 'cakto' } });
    await expect(
      on.service.onRenewalDeclined({ provider: 'cakto', declined: true, email: USER.email, subscriptionCode: 'abc', now: NOW }),
    ).resolves.toBe('created');
    // Cakto: sem a consulta de ciclo anterior (só PP) e sem a frase de retentativa
    expect(on.prisma.webhookLog.findMany).not.toHaveBeenCalled();
    const mail = (on.emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.html).not.toContain('Perfect Pay');
  });

  it('quem pediu para cancelar (cancel_at_period_end) não recebe a recuperação', async () => {
    const made = makeService(undefined, { sub: { ...SUB, cancelAtPeriodEnd: true } });
    await expect(made.service.onPerfectpayPostback(DECLINED, USER.email, 'PPSUB1')).resolves.toBe('canceled_by_user');
    expect(made.emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('ciclo que começou antes da régua (recusa do mesmo PPSUB há mais de 2 h, sem D0 nosso) fica com a J19', async () => {
    const made = makeService(undefined, { earlierLogs: [{ payload: { sale_status_enum_key: 'rejected' } }] });
    await expect(made.service.onRenewalDeclined({ provider: 'perfectpay', declined: true, email: USER.email, subscriptionCode: 'PPSUB1', now: NOW })).resolves.toBe(
      'pre_existing',
    );
    expect(made.prisma.emailSequenceLog.create).not.toHaveBeenCalled();
    const where = (made.prisma.webhookLog.findMany.mock.calls[0] as any[])[0].where;
    expect(where.provider).toBe('perfectpay');
    expect(where.createdAt.lt.getTime()).toBe(NOW.getTime() - 2 * 60 * 60 * 1000);
    expect(where.createdAt.gte.getTime()).toBe(NOW.getTime() - 5 * DAY);
    expect(where.OR).toEqual([
      { payload: { path: ['subscription', 'code'], equals: 'PPSUB1' } },
      { payload: { path: ['subscription_code'], equals: 'PPSUB1' } },
    ]);

    // log anterior que não é recusa (ex.: aprovado do mês passado) não conta
    const approvedBefore = makeService(undefined, { earlierLogs: [{ payload: { sale_status_enum_key: 'approved' } }] });
    await expect(
      approvedBefore.service.onRenewalDeclined({ provider: 'perfectpay', declined: true, email: USER.email, subscriptionCode: 'PPSUB1', now: NOW }),
    ).resolves.toBe('created');

    // D0 nosso já existe no ciclo: não consulta o webhook e o claim responde duplicate
    const ours = makeService(undefined, {
      ownD0: true,
      earlierLogs: [{ payload: { sale_status_enum_key: 'rejected' } }],
      claimError: Object.assign(new Error('unique'), { code: 'P2002' }),
    });
    await expect(ours.service.onRenewalDeclined({ provider: 'perfectpay', declined: true, email: USER.email, subscriptionCode: 'PPSUB1', now: NOW })).resolves.toBe(
      'duplicate',
    );
    expect(ours.prisma.webhookLog.findMany).not.toHaveBeenCalled();

    // sem código da assinatura no postback não há como provar: segue o D0
    const noCode = makeService(undefined, { earlierLogs: [{ payload: { sale_status_enum_key: 'rejected' } }] });
    await expect(noCode.service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('created');
    expect(noCode.prisma.webhookLog.findMany).not.toHaveBeenCalled();
  });

  it('motivo do banco → categoria da J19 (roubado vira inválido e nunca é citado)', () => {
    expect(renewalDeclineReasonOf('Credit card has no balance.')).toBe('saldo');
    expect(renewalDeclineReasonOf('Card restricted for international or online purchases, contact the card administrator and request unlocking. ECOM 62')).toBe(
      'bloqueio',
    );
    expect(renewalDeclineReasonOf('Transaction not authorized. Please check the entered data')).toBe('nao_autorizado');
    expect(renewalDeclineReasonOf('Invalid card')).toBe('invalido');
    expect(renewalDeclineReasonOf('Stolen card')).toBe('invalido');
    expect(renewalDeclineReasonOf('Do not honor')).toBe('outro');
    expect(renewalDeclineReasonOf(null)).toBe('outro');
  });

  it('textos do D0 nos 3 idiomas: sem botão, 1 passo por motivo; cartão inválido não fala de retentativa', () => {
    const base = { planName: 'Pro', savedCredits: 0, payUrl: null, bonusCredits: 2000, bonusDeadline: null, gatewayRetries: true, contactX1: true };
    const pt = buildRenewalDeclinedEmail('d0', { ...base, reason: 'bloqueio' }, 'pt-BR');
    expect(pt.subject).toBe('A renovação do seu Pro não passou');
    expect(pt.body).toContain('porque o cartão está restrito para compras online e internacionais');
    // textos da J19 aprovados pelo dono, palavra por palavra
    expect(pt.body).toContain('você pode pedir ao banco para liberar compras online e internacionais, ou usar outro cartão');
    expect(pt.body).toContain(
      'O processador de pagamento, a Perfect Pay, tenta de novo uma vez por dia; se você resolver o cartão antes da próxima tentativa, o Pro renova sozinho.',
    );
    expect(pt.body).toContain('WhatsApp ou no Telegram aqui embaixo');
    expect(pt.body).not.toContain('→](');

    const es = buildRenewalDeclinedEmail('d0', { ...base, reason: 'saldo' }, 'es');
    expect(es.subject).toBe('La renovación de tu Pro no se completó');
    expect(es.body).toContain('Perfect Pay, reintenta el cobro una vez al día');
    expect(es.body).not.toMatch(/saldo|balance/i);

    const invalid = buildRenewalDeclinedEmail('d0', { ...base, reason: 'invalido' }, 'en');
    expect(invalid.body).toContain("This card can't be used for the renewal.");
    expect(invalid.body).not.toContain('Perfect Pay');
    expect(invalid.body).not.toMatch(/stolen/i);
  });

  it('marca sem rodapé (Funvmake): o D0 não aponta para WhatsApp/Telegram "aqui embaixo"; avisa do link que o D3 manda', async () => {
    const noFooter = { planName: 'Pro', savedCredits: 0, payUrl: null, bonusCredits: 2000, bonusDeadline: null, gatewayRetries: true, contactX1: false };
    for (const [locale, later] of [
      ['en', "If you'd rather use another card, we'll email you a link to pay for Pro in a few days."],
      ['es', 'Si prefieres usar otra tarjeta, en unos días te enviamos por correo un enlace para pagar tu Pro.'],
      ['pt-BR', 'Se preferir usar outro cartão, em alguns dias a gente manda por e-mail um link para pagar o Pro.'],
    ] as const) {
      for (const reason of ['saldo', 'bloqueio', 'nao_autorizado', 'invalido', 'outro'] as const) {
        // Funvmake: sem a Mia (showMiaFor) e sem o rodapé
        const { body } = buildRenewalDeclinedEmail('d0', { ...noFooter, reason }, locale, { mia: false });
        expect(body).not.toMatch(/whatsapp|telegram/i);
        expect(body).toContain(later);
      }
    }

    const before = process.env.FUNVMAKE_FRONTEND_URL;
    process.env.FUNVMAKE_FRONTEND_URL = 'https://funvmake.example.com';
    try {
      const made = makeService(undefined, { user: { ...USER, signupBrand: 'funvmake' } });
      await expect(made.service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('created');
      const mail = (made.emailService.sendRawEmail.mock.calls[0] as any[])[0];
      expect(mail.html).not.toMatch(/whatsapp|telegram/i);
      expect(mail.html).not.toContain('mia30-leva1.jpg');
      expect(mail.html).toContain("we'll email you a link to pay for Pro in a few days");
    } finally {
      if (before === undefined) delete process.env.FUNVMAKE_FRONTEND_URL;
      else process.env.FUNVMAKE_FRONTEND_URL = before;
    }

    // sino sem retentativa (Cakto ou cartão inválido): TAML chama no WhatsApp; Funvmake recebe o aviso do link
    const bell = (contactX1: boolean) =>
      renewalDeclinedBellText('d0', { ...noFooter, contactX1, gatewayRetries: false, reason: 'saldo' }, 'pt-BR');
    expect(bell(true)).toContain('WhatsApp ou no Telegram');
    expect(bell(false)).not.toMatch(/whatsapp|telegram/i);
    expect(bell(false)).toContain('em alguns dias a gente manda um link');
  });

  it('EMAIL_X1_LINKS=off tira o rodapé: o D0 da TAML também não aponta para ele (a linha da Mia segue com o WhatsApp dela)', async () => {
    const made = makeService({ RECOVERY_PP_ENABLED: 'on', EMAIL_X1_LINKS: 'off' });
    await expect(made.service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('created');
    const mail = (made.emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.html).not.toContain('WhatsApp or Telegram below');
    expect(mail.html).toContain("we'll email you a link to pay for Pro in a few days");
  });

  it('link do avulso 30 d: troca só o código da assinatura pelo do pré-pago do mesmo gateway', () => {
    expect(prepaidUrlForProvider('https://checkout.centerpag.com/pay/PPU38CQDTOD?x=1', 'perfectpay')).toBe(
      'https://checkout.centerpag.com/pay/PPU38CQHN67',
    );
    expect(prepaidUrlForProvider('https://checkout.centerpag.com/pay/NADA', 'perfectpay')).toBeNull();
    expect(prepaidUrlForProvider(null, 'perfectpay')).toBeNull();
  });

  it('chave da campanha volta inteira no parse', () => {
    const key = `${recoveryCampaignKey('u1', 'sub1', PERIOD_END)}:d3`;
    expect(parseRecoveryKey(key)).toEqual({
      campaign: recoveryCampaignKey('u1', 'sub1', PERIOD_END),
      userId: 'u1',
      subscriptionId: 'sub1',
      step: 'd3',
    });
    expect(parseRecoveryKey('outra:coisa')).toBeNull();
  });

  it('D3: o e-mail leva o checkout com o e-mail e o primeiro nome da conta; o sino leva a URL limpa', async () => {
    const made = makeService(undefined, { user: { ...USER, name: 'Carlos Souza' } });
    await expect(runAtAge(made, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 1 });
    const mail = (made.emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.html).toContain('https://checkout.centerpag.com/pay/PPU38CQHN67?email=cliente%40example.com&name=Carlos');
    const [, , data] = made.notifications.create.mock.calls[0] as any[];
    expect(data.ctaUrl).toBe('https://checkout.centerpag.com/pay/PPU38CQHN67');
    expect(withCheckoutIdentity('nao-e-url', 'a@b.c', 'X')).toBe('nao-e-url');
    expect(withCheckoutIdentity('https://x.com/pay/A', null, 'X')).toBe('https://x.com/pay/A');
  });

  it('D3: vitrine (fallback /pricing) não leva identidade; conta Funvmake vai à vitrine do site dela', async () => {
    const before = process.env.FUNVMAKE_FRONTEND_URL;
    process.env.FUNVMAKE_FRONTEND_URL = 'https://funvmake.example.com';
    try {
      const made = makeService(undefined, { user: { ...USER, signupBrand: 'funvmake' } });
      await expect(runAtAge(made, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 1 });
      const mail = (made.emailService.sendRawEmail.mock.calls[0] as any[])[0];
      expect(mail.html).toContain('https://funvmake.example.com/en/pricing');
      expect(mail.html).not.toContain('email=cliente');
      expect(mail.html).not.toContain('theaimodelab.com/en/pricing');
      const [, , data] = made.notifications.create.mock.calls[0] as any[];
      expect(data.ctaUrl).toBe('https://funvmake.example.com/en/pricing');
    } finally {
      if (before === undefined) delete process.env.FUNVMAKE_FRONTEND_URL;
      else process.env.FUNVMAKE_FRONTEND_URL = before;
    }
  });

  it('sino falhou depois do e-mail sair: a reserva fica (sem reenvio em loop); sem e-mail, a reserva sai', async () => {
    const sent = makeService();
    sent.notifications.create.mockRejectedValueOnce(new Error('db timeout'));
    await expect(sent.service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('created');
    expect(sent.prisma.emailSequenceLog.delete).not.toHaveBeenCalled();

    const noMail = makeService();
    noMail.emailService.sendRawEmail.mockResolvedValueOnce({ id: null } as any);
    noMail.notifications.create.mockRejectedValueOnce(new Error('db timeout'));
    await expect(noMail.service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('error');
    expect(noMail.prisma.emailSequenceLog.delete).toHaveBeenCalledWith({ where: { id: 'claim1' } });
  });

  it('reembolso/chargeback depois do D0: D3 não sai e a campanha fecha sem bônus', async () => {
    const made = makeService(undefined, { refunded: true });
    await expect(runAtAge(made, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(made.emailService.sendRawEmail).not.toHaveBeenCalled();
    expect(made.prisma.$transaction).toHaveBeenCalled();
  });

  it('env do bônus só baixa o da tabela: pro:500 vira 500; studio:2000 continua 0; plano sem conta = 0', () => {
    expect(recoveryBonusCreditsFor({ slug: 'studio' }, { RECOVERY_PP_BONUS_CREDITS: 'studio:2000' })).toBe(0);
    expect(recoveryBonusCreditsFor({ slug: 'pro' }, { RECOVERY_PP_BONUS_CREDITS: 'pro:500' })).toBe(500);
    expect(recoveryBonusCreditsFor({ slug: 'creator' }, { RECOVERY_PP_BONUS_CREDITS: 'pro:500' })).toBe(2000);
    expect(recoveryBonusCreditsFor({ slug: 'ultra-basic' }, { RECOVERY_PP_BONUS_CREDITS: 'ultra-basic:500' })).toBe(0);
  });
});
