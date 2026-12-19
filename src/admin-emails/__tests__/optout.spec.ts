import {
  EmailBroadcastDeliveryStatus,
  EmailBroadcastRecipientType,
  EmailBroadcastStatus,
} from '@prisma/client';
import { AdminEmailsService } from '../admin-emails.service';
import {
  BROADCAST_SKIPPED_OPT_OUT,
  EmailBroadcastProcessor,
} from '../queue/email-broadcast.processor';
import { EmailBroadcastJobName } from '../queue/email-broadcast.constants';

type Row = Record<string, any>;

// TKT-138: campanha em massa nunca chega em quem se descadastrou do marketing.

function createService(prisma: Row): AdminEmailsService {
  const configService = { get: jest.fn(() => '') };
  return new AdminEmailsService(
    prisma as any,
    {} as any,
    configService as any,
    { add: jest.fn() } as any,
  );
}

const activeSub = (plan: string) => [{ plan: { name: plan } }];

describe('AdminEmailsService.resolveRecipients · descadastro de marketing (TKT-138)', () => {
  it('ALL filtra marketingOptOut:false no where', async () => {
    const findMany = jest.fn(async () => [
      { id: 'u1', email: 'ana@exemplo.com', name: 'Ana', subscriptions: [] },
    ]);
    const service = createService({ user: { findMany } });

    const recipients = await service.resolveRecipients(
      EmailBroadcastRecipientType.ALL,
    );

    expect(findMany).toHaveBeenCalledTimes(1);
    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where).toMatchObject({
      isActive: true,
      marketingOptOut: false,
      emailVerified: true,
    });
    expect(recipients).toEqual([
      { email: 'ana@exemplo.com', userId: 'u1', name: 'Ana', plan: null },
    ]);
  });

  it('ALL com includeUnverified e locale continua filtrando o descadastro', async () => {
    const findMany = jest.fn(async () => []);
    const service = createService({ user: { findMany } });

    await service.resolveRecipients(EmailBroadcastRecipientType.ALL, {
      includeUnverified: true,
      locale: 'pt-BR',
    });

    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where.marketingOptOut).toBe(false);
    expect(where.emailVerified).toBeUndefined();
    expect(where.locale).toEqual({ startsWith: 'pt', mode: 'insensitive' });
  });

  it('ALL_PAID filtra user.marketingOptOut:false no where', async () => {
    const findMany = jest.fn(async () => [
      {
        user: { id: 'u2', email: 'bia@exemplo.com', name: 'Bia' },
        plan: { name: 'Pro' },
      },
    ]);
    const service = createService({ subscription: { findMany } });

    const recipients = await service.resolveRecipients(
      EmailBroadcastRecipientType.ALL_PAID,
    );

    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where.user).toEqual({
      isActive: true,
      emailVerified: true,
      marketingOptOut: false,
    });
    expect(where.plan).toEqual({ slug: { not: 'free' } });
    expect(recipients).toEqual([
      { email: 'bia@exemplo.com', userId: 'u2', name: 'Bia', plan: 'Pro' },
    ]);
  });

  it('BY_PLAN filtra user.marketingOptOut:false no where', async () => {
    const findMany = jest.fn(async () => []);
    const service = createService({ subscription: { findMany } });

    await service.resolveRecipients(EmailBroadcastRecipientType.BY_PLAN, {
      planSlug: 'creator',
    });

    const where = (findMany.mock.calls[0] as any[])[0].where;
    expect(where.plan).toEqual({ slug: 'creator' });
    expect(where.user).toEqual({
      isActive: true,
      emailVerified: true,
      marketingOptOut: false,
    });
  });

  it('CUSTOM_LIST tira o descadastrado (mesmo colado em maiúsculas) e mantém e-mail sem conta', async () => {
    const findMany = jest.fn(async () => [
      {
        id: 'u3',
        email: 'saiu@exemplo.com',
        name: 'Saiu',
        marketingOptOut: true,
        subscriptions: activeSub('Pro'),
      },
      {
        id: 'u4',
        email: 'fica@exemplo.com',
        name: 'Fica',
        marketingOptOut: false,
        subscriptions: activeSub('Creator'),
      },
    ]);
    const service = createService({ user: { findMany } });

    const recipients = await service.resolveRecipients(
      EmailBroadcastRecipientType.CUSTOM_LIST,
      {
        emails: [
          ' SAIU@Exemplo.com ',
          'fica@exemplo.com',
          'semconta@exemplo.com',
        ],
      },
    );

    const args = (findMany.mock.calls[0] as any[])[0];
    expect(args.select.marketingOptOut).toBe(true);
    expect(recipients).toEqual([
      { email: 'fica@exemplo.com', userId: 'u4', name: 'Fica', plan: 'Creator' },
      { email: 'semconta@exemplo.com', userId: null, name: null, plan: null },
    ]);
    expect(recipients.map((r) => r.email)).not.toContain('saiu@exemplo.com');
  });

  it('SINGLE de conta descadastrada devolve []', async () => {
    const findUnique = jest.fn(async () => ({
      id: 'u5',
      name: 'Saiu',
      marketingOptOut: true,
      subscriptions: activeSub('Pro'),
    }));
    const service = createService({ user: { findUnique } });

    const recipients = await service.resolveRecipients(
      EmailBroadcastRecipientType.SINGLE,
      { email: 'Saiu@Exemplo.com' },
    );

    expect((findUnique.mock.calls[0] as any[])[0].where).toEqual({
      email: 'saiu@exemplo.com',
    });
    expect(recipients).toEqual([]);
  });

  it('SINGLE de conta normal e de e-mail sem conta continuam saindo', async () => {
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'u6',
        name: 'Fica',
        marketingOptOut: false,
        subscriptions: activeSub('Pro'),
      })
      .mockResolvedValueOnce(null);
    const service = createService({ user: { findUnique } });

    await expect(
      service.resolveRecipients(EmailBroadcastRecipientType.SINGLE, {
        email: 'fica@exemplo.com',
      }),
    ).resolves.toEqual([
      { email: 'fica@exemplo.com', userId: 'u6', name: 'Fica', plan: 'Pro' },
    ]);
    await expect(
      service.resolveRecipients(EmailBroadcastRecipientType.SINGLE, {
        email: 'novo@exemplo.com',
      }),
    ).resolves.toEqual([
      { email: 'novo@exemplo.com', userId: null, name: null, plan: null },
    ]);
  });
});

/**
 * Prisma falso do processor: 1 lote de destinatários PENDING, depois vazio.
 * user.findMany simula o `mode: 'insensitive'` do Postgres: casa e-mail sem diferenciar maiúsculas.
 */
function createProcessorPrisma(seed: {
  batch: Row[];
  optedOutUsers: Row[];
  /** contas do lote que seguem recebendo (o processor lê o idioma delas) */
  subscribedUsers?: Row[];
  /** descadastro pelo link de quem não tem conta (analytics_events) */
  unsubscribedWithoutAccount?: string[];
}) {
  let served = false;
  const db = {
    emailBroadcast: {
      findUnique: jest.fn(async () => ({
        id: 'b1',
        subject: 'Oi {{name}}',
        bodyHtml: '<p>Oi {{name}}</p>',
        status: EmailBroadcastStatus.PENDING,
      })),
      update: jest.fn(async (_args: Row) => ({})),
    },
    emailBroadcastRecipient: {
      count: jest.fn(async () => 0),
      findMany: jest.fn(async () => {
        if (served) return [];
        served = true;
        return seed.batch;
      }),
      updateMany: jest.fn(async () => ({ count: 0 })),
      update: jest.fn(async (args: Row) => args),
    },
    user: {
      findMany: jest.fn(async (args: Row) => {
        const wanted = (args.where.email.in as string[]).map((e) =>
          e.toLowerCase(),
        );
        return [...seed.optedOutUsers, ...(seed.subscribedUsers ?? [])].filter((u) =>
          wanted.includes(String(u.email).toLowerCase()),
        );
      }),
    },
    analyticsEvent: {
      findMany: jest.fn(async (_args: Row) =>
        (seed.unsubscribedWithoutAccount ?? []).map((email) => ({ payload: { email } })),
      ),
    },
    $transaction: jest.fn(async (ops: unknown[]) => Promise.all(ops)),
  };
  return db;
}

function createProcessor(prisma: Row, sendBatchEmails: jest.Mock) {
  return new EmailBroadcastProcessor(prisma as any, { sendBatchEmails } as any);
}

const sendJob = { name: EmailBroadcastJobName.SEND, data: { broadcastId: 'b1' } } as any;

describe('EmailBroadcastProcessor · descadastro conferido na hora do envio (TKT-138)', () => {
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('lote com 1 descadastrado (e-mail com maiúsculas) e 1 normal: envia só o normal e marca o outro FAILED com o motivo', async () => {
    const prisma = createProcessorPrisma({
      batch: [
        { id: 'r1', email: 'Saiu@Exemplo.com', name: 'Saiu', plan: 'Pro' },
        { id: 'r2', email: 'fica@exemplo.com', name: 'Fica', plan: 'Pro' },
      ],
      // No banco o e-mail está em minúsculas; o destinatário foi gravado com maiúsculas.
      optedOutUsers: [{ email: 'saiu@exemplo.com', marketingOptOut: true }],
    });
    const sendBatchEmails = jest.fn(async (payload: Row[]) =>
      payload.map((_, i) => ({ id: `resend-${i}` })),
    );
    const processor = createProcessor(prisma, sendBatchEmails);

    await processor.process(sendJob);

    // A consulta de descadastro pede comparação sem diferenciar maiúsculas.
    const userWhere = (prisma.user.findMany.mock.calls[0] as any[])[0].where;
    expect(userWhere.email.mode).toBe('insensitive');

    expect(sendBatchEmails).toHaveBeenCalledTimes(1);
    const payload = (sendBatchEmails.mock.calls[0] as any[])[0] as Row[];
    expect(payload).toHaveLength(1);
    expect(payload[0].to).toBe('fica@exemplo.com');
    expect(payload[0].subject).toBe('Oi Fica');

    expect(prisma.emailBroadcastRecipient.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['r1'] } },
      data: {
        status: EmailBroadcastDeliveryStatus.FAILED,
        errorMessage: BROADCAST_SKIPPED_OPT_OUT,
      },
    });
    expect(BROADCAST_SKIPPED_OPT_OUT).toBe('skipped: marketing opt-out');

    // O normal é marcado SENT com o id do Resend; o descadastrado nunca passa pelo update de envio.
    const perRecipient = prisma.emailBroadcastRecipient.update.mock.calls.map(
      (c: any[]) => c[0],
    );
    expect(perRecipient).toEqual([
      {
        where: { id: 'r2' },
        data: {
          status: EmailBroadcastDeliveryStatus.SENT,
          resendEmailId: 'resend-0',
        },
      },
    ]);

    const finalUpdate = (prisma.emailBroadcast.update.mock.calls.at(-1) as any[])[0] as Row;
    expect(finalUpdate.data).toMatchObject({
      status: EmailBroadcastStatus.COMPLETED,
      sentCount: 1,
      failedCount: 0,
    });
  });

  it('lote só de descadastrados não chama sendBatchEmails', async () => {
    const prisma = createProcessorPrisma({
      batch: [
        { id: 'r1', email: 'saiu1@exemplo.com', name: null, plan: null },
        { id: 'r2', email: 'SAIU2@EXEMPLO.COM', name: null, plan: null },
      ],
      optedOutUsers: [
        { email: 'saiu1@exemplo.com', marketingOptOut: true },
        { email: 'saiu2@exemplo.com', marketingOptOut: true },
      ],
    });
    const sendBatchEmails = jest.fn(async () => []);
    const processor = createProcessor(prisma, sendBatchEmails);

    await processor.process(sendJob);

    expect(sendBatchEmails).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.emailBroadcastRecipient.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['r1', 'r2'] } },
      data: {
        status: EmailBroadcastDeliveryStatus.FAILED,
        errorMessage: BROADCAST_SKIPPED_OPT_OUT,
      },
    });
    // Saiu do laço (2ª busca vazia) e fechou o broadcast sem crash.
    expect(prisma.emailBroadcastRecipient.findMany).toHaveBeenCalledTimes(2);
    const finalUpdate = (prisma.emailBroadcast.update.mock.calls.at(-1) as any[])[0] as Row;
    expect(finalUpdate.data.status).not.toBe(EmailBroadcastStatus.PROCESSING);
    expect(finalUpdate.data).toMatchObject({ sentCount: 0, failedCount: 0 });
  });

  it('lote sem descadastrado não chama updateMany e envia todos', async () => {
    const prisma = createProcessorPrisma({
      batch: [
        { id: 'r1', email: 'a@exemplo.com', name: 'A', plan: null },
        { id: 'r2', email: 'b@exemplo.com', name: 'B', plan: null },
      ],
      optedOutUsers: [],
    });
    const sendBatchEmails = jest.fn(async (payload: Row[]) =>
      payload.map((_, i) => ({ id: `resend-${i}` })),
    );
    const processor = createProcessor(prisma, sendBatchEmails);

    await processor.process(sendJob);

    expect(prisma.emailBroadcastRecipient.updateMany).not.toHaveBeenCalled();
    const payload = (sendBatchEmails.mock.calls[0] as any[])[0] as Row[];
    expect(payload.map((p) => p.to)).toEqual(['a@exemplo.com', 'b@exemplo.com']);
  });

  it('campanha leva o descadastro no idioma da conta (inglês para quem não tem conta)', async () => {
    const prisma = createProcessorPrisma({
      batch: [
        { id: 'r1', email: 'Pt@exemplo.com', name: 'P', plan: null },
        { id: 'r2', email: 'es@exemplo.com', name: 'E', plan: null },
        { id: 'r3', email: 'sem-conta@exemplo.com', name: 'S', plan: null },
      ],
      optedOutUsers: [],
      subscribedUsers: [
        { email: 'pt@exemplo.com', marketingOptOut: false, locale: 'pt-BR' },
        { email: 'es@exemplo.com', marketingOptOut: false, locale: 'es-ES' },
      ],
    });
    const sendBatchEmails = jest.fn(async (payload: Row[]) => payload.map((_, i) => ({ id: `resend-${i}` })));

    await createProcessor(prisma, sendBatchEmails).process(sendJob);

    const payload = (sendBatchEmails.mock.calls[0] as any[])[0] as Row[];
    expect(payload.map((p) => [p.to, p.marketing])).toEqual([
      ['Pt@exemplo.com', { locale: 'pt' }],
      ['es@exemplo.com', { locale: 'es' }],
      ['sem-conta@exemplo.com', { locale: 'en' }],
    ]);
  });

  it('quem saiu pelo link e não tem conta também fica fora', async () => {
    const prisma = createProcessorPrisma({
      batch: [
        { id: 'r1', email: 'Saiu@exemplo.com', name: null, plan: null },
        { id: 'r2', email: 'fica@exemplo.com', name: null, plan: null },
      ],
      optedOutUsers: [],
      unsubscribedWithoutAccount: ['saiu@exemplo.com'],
    });
    const sendBatchEmails = jest.fn(async (payload: Row[]) => payload.map((_, i) => ({ id: `resend-${i}` })));

    await createProcessor(prisma, sendBatchEmails).process(sendJob);

    expect(prisma.analyticsEvent.findMany).toHaveBeenCalledWith({ where: { eventName: 'email_unsubscribe' }, select: { payload: true } });
    const payload = (sendBatchEmails.mock.calls[0] as any[])[0] as Row[];
    expect(payload.map((p) => p.to)).toEqual(['fica@exemplo.com']);
  });
});

describe('EmailBroadcastProcessor · rodapé de contato (TKT-491)', () => {
  it.each([
    ['<p>Olá</p>', { x1Locale: 'en' }],
    ['<a href="https://t.me/heaimodelab_bot?start=x1_pt">Telegram</a>', { x1Locale: 'en' }],
    ['<a href="https://assets.theaimodelab.com/wa?text=oi">WhatsApp</a> <a href="https://t.me/heaimodelab_bot?start=x1_pt">Telegram</a>', {}],
  ])('corpo %p → opções %p', async (bodyHtml, expected) => {
    const prisma = createProcessorPrisma({ batch: [{ id: 'r1', email: 'a@exemplo.com', name: null, plan: null }], optedOutUsers: [] });
    prisma.emailBroadcast.findUnique.mockResolvedValue({ id: 'b1', subject: 'Oi', bodyHtml, status: EmailBroadcastStatus.PENDING });
    const sendBatchEmails = jest.fn(async (payload: Row[]) => payload.map(() => ({ id: 'resend-0' })));

    await createProcessor(prisma, sendBatchEmails).process(sendJob);

    expect((sendBatchEmails.mock.calls[0] as any[])[1]).toEqual(expected);
  });
});
