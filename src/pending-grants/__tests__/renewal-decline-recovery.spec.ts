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
  isRecoveryLinkStepsEnabled,
  isRecoveryPlanAllowed,
  isPerfectpayApprovedSale,
  isPerfectpaySubscriptionFinal,
  isRecoveryProviderAllowed,
  isRenewalRecoveryEnabled,
  parseRecoveryKey,
  prepaidUrlForProvider,
  recoveryBonusCreditsFor,
  recoveryCampaignKey,
  withCheckoutIdentity,
} from '../renewal-decline-recovery.service';
import { buildRenewalDeclinedEmail, renewalDeclineReasonOf, renewalDeclinedBellText } from '../../email-sequences/retencao-templates';
import { ORIGIN_BRAND_NAME } from '../../brand/brand';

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
  externalSubscriptionId: 'PPSUB1',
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
/** Régua inteira (padrão): D0 + passos com link (D3/D7). RECOVERY_PP_LINK_STEPS=off deixa só o D0. */
const LINK_ON = { RECOVERY_PP_ENABLED: 'on' };
const LINK_OFF = { RECOVERY_PP_ENABLED: 'on', RECOVERY_PP_LINK_STEPS: 'off' };
/** Postback do estado final da PP para o PPSUB da campanha: depois dele a PP não retenta mais. */
const FINAL = [{ payload: { code: 'PPCPMTB5HNKTEST', subscription: { code: 'PPSUB1', status: 'cancelled', status_event: 'subscription_expired' } } }];

/**
 * Passo do D0 sem o rodapé, palavra por palavra da J19 aprovada pelo dono
 * (taml-ops/rotina/depto-vendas/_j19-auto-9f-3011.mjs, linhas 136–139). "outro" não existe na J19: é a frase genérica.
 */
const J19_REPLY = {
  en: {
    saldo: 'If you want to keep Pro with another card, or you have any question, just reply to this email.',
    bloqueio:
      "If you want to keep Pro, you can ask your card issuer to unlock online and international purchases, or use another card. Just reply to this email and we'll help you.",
    nao_autorizado:
      "If you want to keep Pro, the first step is to contact your card issuer. If you'd rather pay with another card, or you have any question, just reply to this email.",
    invalido: "This card can't be used for the renewal. If you want to keep Pro with another card, or you have any question, just reply to this email.",
    outro: 'If you want to keep Pro, check the card with your bank or use another card. Any question, just reply to this email.',
  },
  es: {
    saldo: 'Si quieres seguir con Pro con otra tarjeta, o tienes alguna duda, solo responde este correo.',
    bloqueio:
      'Si quieres seguir con Pro, puedes pedirle a tu banco que libere las compras online e internacionales, o usar otra tarjeta. Solo responde este correo y te ayudamos.',
    nao_autorizado:
      'Si quieres seguir con Pro, el primer paso es hablar con tu banco emisor. Si prefieres pagar con otra tarjeta, o tienes alguna duda, solo responde este correo.',
    invalido: 'Esta tarjeta no sirve para la renovación. Si quieres seguir con Pro con otra tarjeta, o tienes alguna duda, solo responde este correo.',
    outro: 'Si quieres seguir con Pro, revisa la tarjeta con tu banco o usa otra. Cualquier duda, solo responde este correo.',
  },
  'pt-BR': {
    saldo: 'Se quiser manter o Pro com outro cartão, ou tiver qualquer dúvida, é só responder este e-mail.',
    bloqueio:
      'Se quiser manter o Pro, você pode pedir ao banco para liberar compras online e internacionais, ou usar outro cartão. É só responder este e-mail que a gente ajuda.',
    nao_autorizado:
      'Se quiser manter o Pro, o primeiro passo é falar com o banco emissor do cartão. Se preferir pagar com outro cartão, ou tiver qualquer dúvida, é só responder este e-mail.',
    invalido: 'Este cartão não serve para a renovação. Se quiser manter o Pro com outro cartão, ou tiver qualquer dúvida, é só responder este e-mail.',
    outro: 'Se quiser manter o Pro, confira o cartão com o banco ou use outro. Qualquer dúvida, é só responder este e-mail.',
  },
} as const;

type Overrides = {
  paidBefore?: number;
  claimError?: any;
  sub?: any;
  subUnique?: any;
  user?: any;
  refunded?: boolean;
  /** Pagamento de assinatura depois do D0 (o cron fecha a campanha). */
  paid?: any;
  ownD0?: boolean;
  /** 1ª mensagem que a régua já mandou (qualquer conta). Sem ela, a régua nunca mandou nada. */
  reguaStart?: Date;
  earlierLogs?: any[];
  /** Postbacks do PPSUB desde o D0 − 10 min (prova do estado final da PP para o D3/D7), do mais novo ao mais velho. */
  finalLogs?: any[];
  /** Postbacks antigos da MESMA venda (externalId perfectpay-sale-<code>-*): recusa reenviada pela PP. */
  saleLogs?: any[];
  /** Assinatura paga nas últimas 24 h (consulta do D0). */
  justPaid?: any;
  /** Bônus de retorno já creditado pelo mesmo pagamento (outra campanha). */
  bonusAlready?: any;
};

function makeService(env: Record<string, string> = { RECOVERY_PP_ENABLED: 'on' }, overrides: Overrides = {}) {
  const tx = {
    emailSequenceLog: { create: jest.fn(async () => ({})) },
    creditBalance: { upsert: jest.fn(async () => ({})) },
    creditTransaction: {
      create: jest.fn(async () => ({})),
      findFirst: jest.fn(async () => overrides.bonusAlready ?? null),
    },
  };
  const prisma = {
    user: { findUnique: jest.fn(async () => overrides.user ?? USER) },
    subscription: {
      findFirst: jest.fn(async () => ('sub' in overrides ? overrides.sub : SUB)),
      findUnique: jest.fn(async () => overrides.subUnique ?? SUB),
    },
    payment: {
      count: jest.fn(async () => overrides.paidBefore ?? 1),
      findFirst: jest.fn(async (args: any) => {
        if (args?.where?.status === 'REFUNDED') return overrides.refunded ? { id: 'pay-refunded' } : null;
        // D0: pago nas últimas 24 h (createdAt.gte) × cron: pago depois do D0 − 1 h (createdAt.gt)
        if (args?.where?.status === 'COMPLETED') return args.where.createdAt?.gte ? overrides.justPaid ?? null : overrides.paid ?? null;
        return null;
      }),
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
      // D0 deste ciclo (where.emailKey) × 1ª mensagem da régua (orderBy sentAt)
      findFirst: jest.fn(async (args: any) => {
        if (args?.where?.emailKey) return overrides.ownD0 ? { id: 'own-d0' } : null;
        return overrides.reguaStart ? { sentAt: overrides.reguaStart } : null;
      }),
    },
    // mesma venda (externalId) × recusa de antes da régua (createdAt com lt) × estado final da PP no ciclo (só gte)
    webhookLog: {
      findMany: jest.fn(async (args: any) => {
        if (args?.where?.externalId) return overrides.saleLogs ?? [];
        return args?.where?.createdAt?.lt ? overrides.earlierLogs ?? [] : overrides.finalLogs ?? [];
      }),
    },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const notifications = { create: jest.fn(async () => ({ id: 'n1' })) };
  const emailService = { sendRawEmail: jest.fn(async () => ({ id: 'resend-1' })) };
  const config = { get: jest.fn((key: string) => env[key]) };
  const service = new RenewalDeclineRecoveryService(prisma as any, notifications as any, emailService as any, config as any);
  return { service, prisma, notifications, emailService, tx };
}

/** Faz o cron achar 1 campanha com o D0 há `ageMs` (e os passos `done` já feitos) e devolve o que ele fez. */
async function runAtAge(made: ReturnType<typeof makeService>, ageMs: number, done: string[] = []) {
  const startedAt = new Date(NOW.getTime() - ageMs);
  const campaign = recoveryCampaignKey('u1', 'sub1', PERIOD_END);
  made.prisma.emailSequenceLog.findMany
    .mockResolvedValueOnce([{ userId: 'u1', emailKey: `${campaign}:d0`, sentAt: startedAt }] as any)
    .mockResolvedValueOnce([`${campaign}:d0`, ...done.map((step) => `${campaign}:${step}`)].map((emailKey) => ({ emailKey })) as any);
  return made.service.runSteps(NOW);
}

/** Pagamento de assinatura `ageMs` depois do D0 do runAtAge, no plano `slug`. */
function paidAfter(startAgeMs: number, afterMs: number, slug: string, basePlanSlug: string | null = null) {
  return {
    id: 'pay-back',
    createdAt: new Date(NOW.getTime() - startAgeMs + afterMs),
    subscription: { plan: { slug, basePlanSlug } },
  };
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
    // rodapé: Telegram em x1_<idioma>; rec_<plano> faria o bot mandar o pré-pago na hora
    expect(mail.x1Options).toBeUndefined();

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
    expect(dueRecoveryStep(3 * DAY + 1000, none, true)).toBeNull();
    expect(dueRecoveryStep(4 * DAY + 1000, none, true)).toBe('d3');
    expect(dueRecoveryStep(7 * DAY + 1000, new Set(['d0', 'd3']), true)).toBe('d7');
    expect(dueRecoveryStep(7 * DAY + 1000, new Set(['d0', 'd3']), false)).toBeNull();
    expect(dueRecoveryStep(4 * DAY + 1000, new Set(['won']), true)).toBeNull();
    // cron perdido não vira rajada retroativa
    expect(dueRecoveryStep(12 * DAY, new Set(['d0']), true)).toBeNull();
  });

  it('RECOVERY_PP_LINK_STEPS=off: só o D0; no 4º e no 7º dia o cron não manda link nenhum, nem com o estado final da PP', async () => {
    // padrão = régua inteira (o dono aprovou D0/D3/D7); a env só desliga
    expect(isRecoveryLinkStepsEnabled({})).toBe(true);
    expect(isRecoveryLinkStepsEnabled({ RECOVERY_PP_LINK_STEPS: 'on' })).toBe(true);
    for (const value of ['off', 'OFF', ' false ', '0']) expect(isRecoveryLinkStepsEnabled({ RECOVERY_PP_LINK_STEPS: value })).toBe(false);

    const day4 = makeService(LINK_OFF, { finalLogs: FINAL });
    await expect(runAtAge(day4, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    const day7 = makeService(LINK_OFF, { finalLogs: FINAL });
    await expect(runAtAge(day7, 7 * DAY + 60_000, ['d3'])).resolves.toEqual({ won: 0, sent: 0 });
    for (const made of [day4, day7]) {
      expect(made.emailService.sendRawEmail).not.toHaveBeenCalled();
      expect(made.notifications.create).not.toHaveBeenCalled();
      expect(made.prisma.plan.findUnique).not.toHaveBeenCalled();
      expect(made.prisma.webhookLog.findMany).not.toHaveBeenCalled();
    }
  });

  it('D3/D7 só depois do estado final da PP no ciclo (postback expired/canceled do mesmo PPSUB): antes disso ela retenta', async () => {
    // 4º dia sem o postback final: a PP ainda pode cobrar sozinha → nada de link (avulso + retentativa = cobrança dupla)
    const retrying = makeService(LINK_ON, {
      finalLogs: [{ payload: { code: 'PPCPMTB5HNKTEST', sale_status_enum_key: 'rejected', subscription: { code: 'PPSUB1', status: 'active' } } }],
    });
    await expect(runAtAge(retrying, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(retrying.emailService.sendRawEmail).not.toHaveBeenCalled();
    expect(retrying.notifications.create).not.toHaveBeenCalled();
    expect(retrying.prisma.emailSequenceLog.create).not.toHaveBeenCalled();
    const guardQuery = (retrying.prisma.webhookLog.findMany.mock.calls[0] as any[])[0];
    // o laço decide pelo mais novo primeiro (aprovado depois do fim = sem link): a ordem faz parte da regra
    expect(guardQuery).toMatchObject({ orderBy: { createdAt: 'desc' }, take: 50 });
    const where = guardQuery.where;
    expect(where.provider).toBe('perfectpay');
    // procura desde o D0 menos 10 min (corrida de segundos), sem teto: o fim de um ciclo anterior não vale
    expect(where.createdAt).toEqual({ gte: new Date(NOW.getTime() - (4 * DAY + 60_000) - 10 * 60 * 1000) });
    expect(where.OR).toEqual([
      { payload: { path: ['subscription', 'code'], equals: 'PPSUB1' } },
      { payload: { path: ['subscription_code'], equals: 'PPSUB1' } },
    ]);

    // D7 também espera o estado final
    const day7 = makeService(LINK_ON);
    await expect(runAtAge(day7, 7 * DAY + 60_000, ['d3'])).resolves.toEqual({ won: 0, sent: 0 });
    expect(day7.emailService.sendRawEmail).not.toHaveBeenCalled();

    // com o estado final: o D7 sai (com o bônus no texto)
    const day7Final = makeService(LINK_ON, { finalLogs: FINAL });
    await expect(runAtAge(day7Final, 7 * DAY + 60_000, ['d3'])).resolves.toEqual({ won: 0, sent: 1 });
    expect(day7Final.prisma.emailSequenceLog.create).toHaveBeenCalledWith({
      data: { userId: 'u1', sequence: RENEWAL_RECOVERY_SEQUENCE, emailKey: `${recoveryCampaignKey('u1', 'sub1', PERIOD_END)}:d7` },
      select: { id: true },
    });

    // a PP deu o fim, mas depois veio venda aprovada do mesmo PPSUB (recompra religou a cobrança mensal) → sem link
    const relit = makeService(LINK_ON, {
      finalLogs: [{ payload: { code: 'PPNOVA', sale_status_enum_key: 'approved', subscription: { code: 'PPSUB1', status: 'active' } } }, ...FINAL],
    });
    await expect(runAtAge(relit, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(relit.emailService.sendRawEmail).not.toHaveBeenCalled();
    // aprovado ANTES do fim (o mais novo é o fim): o fim vale
    const finalAfterApproved = makeService(LINK_ON, {
      finalLogs: [...FINAL, { payload: { code: 'PPVELHA', sale_status_enum_key: 'approved', subscription: { code: 'PPSUB1', status: 'active' } } }],
    });
    await expect(runAtAge(finalAfterApproved, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 1 });

    // assinatura sem código da PP: não há como provar o estado final → sem link
    const noCode = makeService(LINK_ON, { subUnique: { ...SUB, externalSubscriptionId: null }, finalLogs: FINAL });
    await expect(runAtAge(noCode, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(noCode.prisma.webhookLog.findMany).not.toHaveBeenCalled();
    expect(noCode.emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('venda aprovada da PP: approved/completed pela chave; sem chave, enum 2/10 ou o detalhe', () => {
    expect(isPerfectpayApprovedSale({ sale_status_enum_key: 'approved' })).toBe(true);
    expect(isPerfectpayApprovedSale({ sale_status_enum_key: 'Completed' })).toBe(true);
    expect(isPerfectpayApprovedSale({ sale_status_enum_key: 'rejected', sale_status_enum: 2 })).toBe(false);
    expect(isPerfectpayApprovedSale({ sale_status_enum: 2 })).toBe(true);
    expect(isPerfectpayApprovedSale({ sale_status_enum: 10 })).toBe(true);
    expect(isPerfectpayApprovedSale({ sale_status_detail: 'approved' })).toBe(true);
    expect(isPerfectpayApprovedSale({ sale_status_enum: 5, sale_status_detail: 'Request not authorized' })).toBe(false);
    expect(isPerfectpayApprovedSale(null)).toBe(false);
  });

  it('estado final da PP: expired/canceled ou status cancelado/inativo; troca de plano da própria PP e recusa em curso não contam', () => {
    expect(isPerfectpaySubscriptionFinal({ subscription: { status_event: 'subscription_expired' } })).toBe(true);
    expect(isPerfectpaySubscriptionFinal({ subscription: { status_event: 'Subscription_Canceled' } })).toBe(true);
    expect(isPerfectpaySubscriptionFinal({ subscription: { status: 'cancelled' } })).toBe(true);
    expect(isPerfectpaySubscriptionFinal({ subscription_status: 'inactive' })).toBe(true);
    expect(isPerfectpaySubscriptionFinal({ subscription: { status: 'expired' } })).toBe(true);
    // a PP pendura a compra nova no PPSUB antigo com new_subscription_purchased: troca de plano, não fim
    expect(
      isPerfectpaySubscriptionFinal({ sale_status_detail: 'new_subscription_purchased', subscription: { status: 'cancelled', status_event: 'subscription_canceled' } }),
    ).toBe(false);
    expect(isPerfectpaySubscriptionFinal({ sale_status_enum_key: 'rejected', subscription: { status: 'active' } })).toBe(false);
    expect(isPerfectpaySubscriptionFinal({ sale_status_enum_key: 'approved', subscription: { status: 'active', status_event: 'subscription_renewed' } })).toBe(false);
    expect(isPerfectpaySubscriptionFinal({})).toBe(false);
    expect(isPerfectpaySubscriptionFinal(null)).toBe(false);
    expect(isPerfectpaySubscriptionFinal('texto')).toBe(false);
  });

  it('pago até 1 h ANTES do D0 fecha a campanha (recompra + recusa antiga reenviada no mesmo minuto): nada de D3', async () => {
    const age = 4 * DAY + 60_000;
    // a cliente recomprou 30 min antes do D0 ser gravado (a PP reenviou a recusa velha junto)
    const made = makeService(LINK_ON, { finalLogs: FINAL, paid: paidAfter(age, -30 * 60 * 1000, 'pro') });
    await expect(runAtAge(made, age)).resolves.toEqual({ won: 1, sent: 0 });
    expect(made.emailService.sendRawEmail).not.toHaveBeenCalled();
    expect(made.tx.creditBalance.upsert).not.toHaveBeenCalled();
    const paidQuery = (made.prisma.payment.findFirst.mock.calls as any[]).find(([args]) => args.where.status === 'COMPLETED')[0];
    expect(paidQuery.where).toMatchObject({ userId: 'u1', type: 'SUBSCRIPTION', status: 'COMPLETED' });
    expect(paidQuery.where.createdAt).toEqual({ gt: new Date(NOW.getTime() - age - 60 * 60 * 1000) });
  });

  it('padrão: a volta pela retentativa da PP fecha a campanha SEM bônus (ninguém recebeu a oferta do D7)', async () => {
    const age = 3 * DAY;
    const made = makeService(undefined, { paid: paidAfter(age, DAY, 'pro') });
    await expect(runAtAge(made, age)).resolves.toEqual({ won: 1, sent: 0 });
    expect(made.tx.emailSequenceLog.create).toHaveBeenCalledWith({
      data: { userId: 'u1', sequence: RENEWAL_RECOVERY_SEQUENCE, emailKey: `${recoveryCampaignKey('u1', 'sub1', PERIOD_END)}:won` },
    });
    expect(made.tx.creditBalance.upsert).not.toHaveBeenCalled();
    expect(made.tx.creditTransaction.create).not.toHaveBeenCalled();
    expect(made.notifications.create).not.toHaveBeenCalled();
  });

  it('bônus só com o D7 enviado e pelo plano PAGO: avulso do Creator = 2.000; Studio pago = 0; fora do prazo = 0', async () => {
    const age = 8 * DAY;
    const creator = makeService(LINK_ON, { paid: paidAfter(age, 7.5 * DAY, 'creator-30d', 'creator') });
    await expect(runAtAge(creator, age, ['d3', 'd7'])).resolves.toEqual({ won: 1, sent: 0 });
    expect(creator.tx.creditBalance.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { bonusCreditsRemaining: { increment: 2000 } } }),
    );
    expect(creator.tx.creditTransaction.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 2000, paymentId: 'pay-back' }),
    });

    // declinou no Pro e voltou pagando o Studio (margem negativa): sem bônus
    const studio = makeService(LINK_ON, { paid: paidAfter(age, 7.5 * DAY, 'studio') });
    await expect(runAtAge(studio, age, ['d3', 'd7'])).resolves.toEqual({ won: 1, sent: 0 });
    expect(studio.tx.creditBalance.upsert).not.toHaveBeenCalled();

    // sem o D7 (ninguém ofereceu): sem bônus, mesmo no prazo
    const noOffer = makeService(LINK_ON, { paid: paidAfter(age, 5 * DAY, 'pro') });
    await expect(runAtAge(noOffer, age, ['d3'])).resolves.toEqual({ won: 1, sent: 0 });
    expect(noOffer.tx.creditBalance.upsert).not.toHaveBeenCalled();

    // D7 enviado, mas pagou depois dos 10 dias
    const late = makeService(LINK_ON, { paid: paidAfter(12 * DAY, 11 * DAY, 'pro') });
    await expect(runAtAge(late, 12 * DAY, ['d3', 'd7'])).resolves.toEqual({ won: 1, sent: 0 });
    expect(late.tx.creditBalance.upsert).not.toHaveBeenCalled();
  });

  it('padrão, com o estado final da PP: no 3º dia nada; no 4º o D3 com o avulso de 30 d e o Telegram já no plano', async () => {
    const day3 = makeService(LINK_ON, { finalLogs: FINAL });
    await expect(runAtAge(day3, 3 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(day3.emailService.sendRawEmail).not.toHaveBeenCalled();

    const day4 = makeService(LINK_ON, { finalLogs: FINAL });
    await expect(runAtAge(day4, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 1 });
    const mail = (day4.emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.subject).toBe('Your Pro is still waiting, {{firstName}}'.replace('{{firstName}}', 'Carlos'));
    expect(mail.html).toContain('PPU38CQHN67');
    expect(mail.x1Options).toEqual({ recoveryPlan: 'pro' });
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

  it('só Creator, Pro e Advanced (slug exato): Studio, Agency, anual e plano antigo ficam fora; a env só estreita', async () => {
    expect(isRecoveryPlanAllowed({ slug: 'creator' }, {})).toBe(true);
    expect(isRecoveryPlanAllowed({ slug: 'Pro' }, {})).toBe(true);
    expect(isRecoveryPlanAllowed({ slug: 'advanced' }, {})).toBe(true);
    expect(isRecoveryPlanAllowed({ slug: 'studio' }, {})).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'agency' }, {})).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'pro-anual' }, {})).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'ultra-basic' }, {})).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'creator' }, { RECOVERY_PP_PLANS: 'pro' })).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'creator' }, { RECOVERY_PP_PLANS: ' , ' })).toBe(true);
    // env não alarga: Studio (−4,23) e Agency (−8,20) não entram nem pedindo
    expect(isRecoveryPlanAllowed({ slug: 'studio' }, { RECOVERY_PP_PLANS: 'studio,pro' })).toBe(false);
    expect(isRecoveryPlanAllowed({ slug: 'pro' }, { RECOVERY_PP_PLANS: 'studio,pro' })).toBe(true);
    expect(isRecoveryPlanAllowed({ slug: 'agency' }, { RECOVERY_PP_PLANS: 'agency' })).toBe(false);

    for (const slug of ['studio', 'agency', 'pro-anual']) {
      const made = makeService(undefined, { sub: { ...SUB, plan: { ...SUB.plan, slug } } });
      await expect(made.service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('plan_excluded');
      expect(made.prisma.emailSequenceLog.create).not.toHaveBeenCalled();
      expect(made.emailService.sendRawEmail).not.toHaveBeenCalled();
    }
  });

  it('plano ou gateway fora da régua com campanha aberta: o cron não manda mais nada (mesmo com os passos de link)', async () => {
    const studio = makeService(LINK_ON, { finalLogs: FINAL, subUnique: { ...SUB, plan: { ...SUB.plan, slug: 'studio' } } });
    await expect(runAtAge(studio, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(studio.emailService.sendRawEmail).not.toHaveBeenCalled();

    const cakto = makeService(LINK_ON, { finalLogs: FINAL, subUnique: { ...SUB, paymentProvider: 'cakto' } });
    await expect(runAtAge(cakto, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(cakto.emailService.sendRawEmail).not.toHaveBeenCalled();

    const narrowed = makeService({ ...LINK_ON, RECOVERY_PP_PROVIDERS: 'cakto' }, { finalLogs: FINAL });
    await expect(runAtAge(narrowed, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(narrowed.emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('só a Perfect Pay: a Cakto em R$ fica fora e a env não a inclui; sem retentativa, o D0 não fala da PP', async () => {
    expect(isRecoveryProviderAllowed('perfectpay', {})).toBe(true);
    expect(isRecoveryProviderAllowed('cakto', {})).toBe(false);
    expect(isRecoveryProviderAllowed('cakto', { RECOVERY_PP_PROVIDERS: 'perfectpay,cakto' })).toBe(false);
    expect(isRecoveryProviderAllowed('perfectpay', { RECOVERY_PP_PROVIDERS: 'perfectpay,cakto' })).toBe(true);
    // estreitar a nada = desliga pela env
    expect(isRecoveryProviderAllowed('perfectpay', { RECOVERY_PP_PROVIDERS: 'cakto' })).toBe(false);

    const envs: Record<string, string>[] = [{ RECOVERY_PP_ENABLED: 'on' }, { RECOVERY_PP_ENABLED: 'on', RECOVERY_PP_PROVIDERS: 'perfectpay,cakto' }];
    for (const env of envs) {
      const made = makeService(env, { sub: { ...SUB, paymentProvider: 'cakto' } });
      await expect(
        made.service.onRenewalDeclined({ provider: 'cakto', declined: true, email: USER.email, subscriptionCode: 'abc', now: NOW }),
      ).resolves.toBe('provider_excluded');
      expect(made.prisma.user.findUnique).not.toHaveBeenCalled();
      expect(made.emailService.sendRawEmail).not.toHaveBeenCalled();
    }

    const noRetry = buildRenewalDeclinedEmail(
      'd0',
      { planName: 'Pro', savedCredits: 0, payUrl: null, bonusCredits: 0, bonusDeadline: null, gatewayRetries: false, reason: 'saldo', contactX1: true },
      'en',
    );
    expect(noRetry.body).not.toContain('Perfect Pay');
  });

  it('quem pediu para cancelar (cancel_at_period_end) não recebe a recuperação', async () => {
    const made = makeService(undefined, { sub: { ...SUB, cancelAtPeriodEnd: true } });
    await expect(made.service.onPerfectpayPostback(DECLINED, USER.email, 'PPSUB1')).resolves.toBe('canceled_by_user');
    expect(made.emailService.sendRawEmail).not.toHaveBeenCalled();
  });

  it('ciclo que começou antes da régua (recusa do mesmo PPSUB antes da 1ª mensagem dela, sem D0 nosso) fica com a J19', async () => {
    // régua nunca mandou nada: toda recusa anterior (5 d até 2 h atrás) é de antes dela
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
    const firstEver = (made.prisma.emailSequenceLog.findFirst.mock.calls as any[]).find(([args]) => !args.where.emailKey)[0];
    expect(firstEver).toEqual({ where: { sequence: RENEWAL_RECOVERY_SEQUENCE }, orderBy: { sentAt: 'asc' }, select: { sentAt: true } });

    // régua ligada há 1 dia: só conta recusa de ANTES da 1ª mensagem dela
    const recent = makeService(undefined, {
      reguaStart: new Date(NOW.getTime() - DAY),
      earlierLogs: [{ payload: { sale_status_enum_key: 'rejected' } }],
    });
    await expect(
      recent.service.onRenewalDeclined({ provider: 'perfectpay', declined: true, email: USER.email, subscriptionCode: 'PPSUB1', now: NOW }),
    ).resolves.toBe('pre_existing');
    const recentWhere = (recent.prisma.webhookLog.findMany.mock.calls[0] as any[])[0].where;
    expect(recentWhere.createdAt.lt.getTime()).toBe(NOW.getTime() - DAY);

    // régua ligada há mais de 5 dias: recusa anterior sem D0 é deste ciclo e desta régua → D0 (sem consultar o webhook)
    const old = makeService(undefined, {
      reguaStart: new Date(NOW.getTime() - 6 * DAY),
      earlierLogs: [{ payload: { sale_status_enum_key: 'rejected' } }],
    });
    await expect(
      old.service.onRenewalDeclined({ provider: 'perfectpay', declined: true, email: USER.email, subscriptionCode: 'PPSUB1', now: NOW }),
    ).resolves.toBe('created');
    expect(old.prisma.webhookLog.findMany).not.toHaveBeenCalled();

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

    // sem código da assinatura no postback não há como provar: segue o D0 (só a consulta da própria venda roda)
    const noCode = makeService(undefined, { earlierLogs: [{ payload: { sale_status_enum_key: 'rejected' } }] });
    await expect(noCode.service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('created');
    for (const [args] of noCode.prisma.webhookLog.findMany.mock.calls as any[]) expect(args.where.OR).toBeUndefined();
  });

  it('recompra: a recusa ANTIGA reenviada pela PP a segundos do aprovado não abre D0 ("sua renovação não passou" a quem pagou)', async () => {
    // a mesma venda já tinha chegado recusada há 15 h (antes do estado final): é reenvio, não ciclo novo
    const resent = makeService(undefined, {
      saleLogs: [{ payload: { code: 'PPCPMTB5HNKTEST', sale_status_enum_key: 'rejected', subscription: { code: 'PPSUB1', status: 'active' } } }],
    });
    await expect(resent.service.onPerfectpayPostback(DECLINED, USER.email, 'PPSUB1')).resolves.toBe('resent');
    expect(resent.prisma.emailSequenceLog.create).not.toHaveBeenCalled();
    expect(resent.emailService.sendRawEmail).not.toHaveBeenCalled();
    expect(resent.notifications.create).not.toHaveBeenCalled();
    const saleQuery = (resent.prisma.webhookLog.findMany.mock.calls as any[]).find(([args]) => args.where.externalId)[0];
    expect(saleQuery.where.provider).toBe('perfectpay');
    expect(saleQuery.where.externalId).toEqual({ startsWith: 'perfectpay-sale-PPCPMTB5HNKTEST-' });
    expect(saleQuery.where.createdAt.lt.getTime()).toBeLessThanOrEqual(Date.now() - 60 * 60 * 1000);

    // a mesma venda com log só aprovado (ou nenhum): recusa nova de verdade → D0
    const approvedOnly = makeService(undefined, { saleLogs: [{ payload: { code: 'PPCPMTB5HNKTEST', sale_status_enum_key: 'approved' } }] });
    await expect(approvedOnly.service.onPerfectpayPostback(DECLINED, USER.email, 'PPSUB1')).resolves.toBe('created');

    // o aprovado chegou primeiro (assinatura paga há segundos): não abre D0, nem consulta a venda
    const paidFirst = makeService(undefined, { justPaid: { id: 'pay-recompra' } });
    await expect(paidFirst.service.onPerfectpayPostback(DECLINED, USER.email, 'PPSUB1')).resolves.toBe('just_paid');
    expect(paidFirst.prisma.emailSequenceLog.create).not.toHaveBeenCalled();
    expect(paidFirst.emailService.sendRawEmail).not.toHaveBeenCalled();
    const justPaidQuery = (paidFirst.prisma.payment.findFirst.mock.calls as any[]).find(([args]) => args.where.createdAt?.gte)[0];
    expect(justPaidQuery.where).toMatchObject({ userId: 'u1', type: 'SUBSCRIPTION', status: 'COMPLETED' });
    expect(Date.now() - justPaidQuery.where.createdAt.gte.getTime()).toBeGreaterThanOrEqual(DAY - 60_000);
    expect(Date.now() - justPaidQuery.where.createdAt.gte.getTime()).toBeLessThanOrEqual(DAY + 60_000);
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

  it('sem rodapé (Funvmake): o D0 é a J19 palavra por palavra ("é só responder este e-mail"), sem prometer link', async () => {
    const noFooter = { planName: 'Pro', savedCredits: 0, payUrl: null, bonusCredits: 2000, bonusDeadline: null, gatewayRetries: true, contactX1: false };
    for (const locale of ['en', 'es', 'pt-BR'] as const) {
      for (const reason of ['saldo', 'bloqueio', 'nao_autorizado', 'invalido', 'outro'] as const) {
        // Funvmake: sem a Mia (showMiaFor) e sem o rodapé
        const { body } = buildRenewalDeclinedEmail('d0', { ...noFooter, reason }, locale, { mia: false });
        expect(body).not.toMatch(/whatsapp|telegram/i);
        expect(body).not.toMatch(/link|enlace/i);
        expect(body).toContain(J19_REPLY[locale][reason]);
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
      expect(mail.html).toContain(J19_REPLY.en.nao_autorizado);
    } finally {
      if (before === undefined) delete process.env.FUNVMAKE_FRONTEND_URL;
      else process.env.FUNVMAKE_FRONTEND_URL = before;
    }

    // sino sem retentativa (cartão inválido): aponta o e-mail, nas 2 marcas, sem prometer link
    for (const contactX1 of [true, false]) {
      const pt = renewalDeclinedBellText('d0', { ...noFooter, contactX1, gatewayRetries: false, reason: 'saldo' }, 'pt-BR');
      expect(pt).toContain('Te mandamos por e-mail o que fazer.');
      expect(pt).not.toMatch(/whatsapp|telegram|link/i);
    }
    expect(renewalDeclinedBellText('d0', { ...noFooter, gatewayRetries: false }, 'en')).toContain('We emailed you what to do.');
    expect(renewalDeclinedBellText('d0', { ...noFooter, gatewayRetries: false }, 'es')).toContain('Te enviamos por correo qué hacer.');
  });

  it('EMAIL_X1_LINKS=off tira o rodapé: o D0 da TAML vai com o "responda" da J19 (a linha da Mia segue com o WhatsApp dela)', async () => {
    const made = makeService({ RECOVERY_PP_ENABLED: 'on', EMAIL_X1_LINKS: 'off' });
    await expect(made.service.onPerfectpayPostback(DECLINED, USER.email, null)).resolves.toBe('created');
    const mail = (made.emailService.sendRawEmail.mock.calls[0] as any[])[0];
    expect(mail.html).not.toContain('WhatsApp or Telegram below');
    expect(mail.html).toContain(J19_REPLY.en.nao_autorizado);
  });

  it('assinaturas com "The AI Model Lab" inteiro: a troca de marca (Funvmake) reconhece em todos os passos e idiomas', () => {
    const data = { planName: 'Pro', savedCredits: 0, payUrl: 'https://x.com/pay/A', bonusCredits: 2000, bonusDeadline: NOW, gatewayRetries: true, contactX1: false };
    for (const step of ['d0', 'd3', 'd7'] as const) {
      for (const locale of ['en', 'es', 'pt-BR'] as const) {
        const { body } = buildRenewalDeclinedEmail(step, data, locale, { mia: false });
        const signature = body.trim().split('\n').pop() ?? '';
        expect(signature).toContain(ORIGIN_BRAND_NAME);
        expect(body).not.toMatch(/Equip[eo] AI Model Lab/);
      }
    }
    const sign = (locale: 'en' | 'es' | 'pt-BR') => buildRenewalDeclinedEmail('d0', data, locale, { mia: false }).body.trim().split('\n').pop();
    // as da J19
    expect(sign('en')).toBe('— The AI Model Lab team');
    expect(sign('es')).toBe('— Equipo de The AI Model Lab');
    expect(sign('pt-BR')).toBe('— Time The AI Model Lab');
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
    const made = makeService(LINK_ON, { finalLogs: FINAL, user: { ...USER, name: 'Carlos Souza' } });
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
      const made = makeService(LINK_ON, { finalLogs: FINAL, user: { ...USER, signupBrand: 'funvmake' } });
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
    const made = makeService(LINK_ON, { finalLogs: FINAL, refunded: true });
    await expect(runAtAge(made, 4 * DAY + 60_000)).resolves.toEqual({ won: 0, sent: 0 });
    expect(made.emailService.sendRawEmail).not.toHaveBeenCalled();
    expect(made.prisma.$transaction).toHaveBeenCalled();
    expect(made.tx.creditBalance.upsert).not.toHaveBeenCalled();
  });

  it('1 bônus de volta por pagamento: o mesmo pago fechando outra campanha da conta fecha sem creditar de novo', async () => {
    const age = 8 * DAY;
    const made = makeService(LINK_ON, { paid: paidAfter(age, 7.5 * DAY, 'pro'), bonusAlready: { id: 'ct-bonus-1' } });
    await expect(runAtAge(made, age, ['d3', 'd7'])).resolves.toEqual({ won: 1, sent: 0 });
    expect(made.tx.emailSequenceLog.create).toHaveBeenCalledWith({
      data: { userId: 'u1', sequence: RENEWAL_RECOVERY_SEQUENCE, emailKey: `${recoveryCampaignKey('u1', 'sub1', PERIOD_END)}:won` },
    });
    expect(made.tx.creditTransaction.findFirst).toHaveBeenCalledWith({
      where: { userId: 'u1', paymentId: 'pay-back', type: 'REFERRAL_BONUS', description: { startsWith: 'Bônus de retorno' } },
      select: { id: true },
    });
    expect(made.tx.creditBalance.upsert).not.toHaveBeenCalled();
    expect(made.tx.creditTransaction.create).not.toHaveBeenCalled();
    // sem o sino de "+2.000" (nada foi creditado)
    expect(made.notifications.create).not.toHaveBeenCalled();
  });

  it('env do bônus só baixa o da tabela: pro:500 vira 500; studio:2000 continua 0; plano sem conta = 0', () => {
    expect(recoveryBonusCreditsFor({ slug: 'studio' }, { RECOVERY_PP_BONUS_CREDITS: 'studio:2000' })).toBe(0);
    expect(recoveryBonusCreditsFor({ slug: 'pro' }, { RECOVERY_PP_BONUS_CREDITS: 'pro:500' })).toBe(500);
    expect(recoveryBonusCreditsFor({ slug: 'creator' }, { RECOVERY_PP_BONUS_CREDITS: 'pro:500' })).toBe(2000);
    expect(recoveryBonusCreditsFor({ slug: 'ultra-basic' }, { RECOVERY_PP_BONUS_CREDITS: 'ultra-basic:500' })).toBe(0);
  });
});
