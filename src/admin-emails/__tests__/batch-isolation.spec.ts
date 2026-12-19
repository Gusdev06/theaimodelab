import { EmailBroadcastDeliveryStatus, EmailBroadcastStatus } from '@prisma/client';
import { EmailService } from '../../email/email.service';
import { isBatchRejectedByAddress, isReservedEmailAddress } from '../../email/undeliverable-address';
import { EmailBroadcastJobName } from '../queue/email-broadcast.constants';
import { BROADCAST_SKIPPED_RESERVED, EmailBroadcastProcessor } from '../queue/email-broadcast.processor';

type Message = { to: string[] };
type Recipient = { id: string; email: string; status: string; resendEmailId?: string; errorMessage?: string };
const INVALID = { name: 'validation_error', statusCode: 422, message: 'Invalid `to` field.' };

/** Campanha com banco em memória e um Resend que, como o de verdade, recusa o lote inteiro por 1 endereço "ruim". */
function campaign(emails: string[], send?: (messages: Message[]) => Promise<unknown>) {
  const recipients: Recipient[] = emails.map((email, i) => ({ id: `r${String(i).padStart(4, '0')}`, email, status: 'PENDING' }));
  const delivered: string[] = [];
  const batchSend = jest.fn(send ?? (async (messages: Message[]) => {
    if (messages.some((message) => message.to[0].includes('ruim'))) return { data: null, error: INVALID };
    delivered.push(...messages.map((message) => message.to[0]));
    return { data: { data: messages.map((message) => ({ id: `id-${message.to[0]}` })) }, error: null };
  }));
  const apply = (ids: string[], data: Partial<Recipient>) => recipients.filter((r) => ids.includes(r.id)).forEach((r) => Object.assign(r, data));
  const broadcastUpdate = jest.fn(async (_args: any) => ({}));
  const prisma = {
    emailBroadcast: {
      findUnique: jest.fn(async () => ({ id: 'b1', subject: 'Oi', bodyHtml: '<p>oi</p>', status: EmailBroadcastStatus.PROCESSING })),
      update: broadcastUpdate,
    },
    emailBroadcastRecipient: {
      findMany: jest.fn(async ({ where, take }: any) =>
        recipients.filter((r) => r.status === 'PENDING' && (!where.id || r.id > where.id.gt)).slice(0, take).map((r) => ({ ...r, name: null, plan: null }))),
      count: jest.fn(async ({ where }: any) => recipients.filter((r) =>
        where.resendEmailId?.not === null
          ? !!r.resendEmailId
          : r.status === where.status && !r.resendEmailId && !r.errorMessage?.startsWith('skipped:')).length),
      update: jest.fn(async ({ where, data }: any) => apply([where.id], data)),
      updateMany: jest.fn(async ({ where, data }: any) => apply(where.id.in, data)),
    },
    user: { findMany: jest.fn(async () => []) },
    analyticsEvent: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(async (ops: unknown[]) => Promise.all(ops)),
  };
  const env: Record<string, string> = { RESEND_API_KEY: 'x', RESEND_FROM_EMAIL: 'a@exemplo.com', EMAIL_UNSUBSCRIBE_LINKS: 'off' };
  const emailService = new EmailService({ get: (key: string, fallback?: string) => env[key] ?? fallback } as never);
  emailService.onModuleInit();
  (emailService as any).client = { batch: { send: batchSend } };
  const processor = new EmailBroadcastProcessor(prisma as never, emailService);
  const pause = jest.fn(async () => undefined);
  (processor as any).pauseBetweenChunks = pause;
  const run = () => processor.process({ name: EmailBroadcastJobName.SEND, data: { broadcastId: 'b1' } } as never);
  return { recipients, delivered, batchSend, broadcastUpdate, pause, run };
}
const people = (count: number) => Array.from({ length: count }, (_, i) => `p${i}@exemplo.com`);

describe('campanha · um endereço recusado não derruba o lote', () => {
  it('100 com 1 ruim: 99 saem uma única vez e só o ruim fica com erro', async () => {
    const emails = people(100);
    emails[37] = 'ruim@exemplo.com';
    const c = campaign(emails);
    await c.run();
    expect(c.delivered).toHaveLength(99);
    expect(new Set(c.delivered).size).toBe(99);
    c.recipients.forEach((r) => {
      if (r.email.startsWith('ruim')) expect(r).toMatchObject({ status: 'FAILED', errorMessage: JSON.stringify(INVALID) });
      else expect(r).toMatchObject({ status: 'SENT', resendEmailId: `id-${r.email}` });
    });
    expect(c.batchSend.mock.calls.length).toBeLessThanOrEqual(15);
    expect(c.broadcastUpdate.mock.calls.at(-1)![0].data).toMatchObject({
      status: EmailBroadcastStatus.PARTIAL_FAILURE, sentCount: 99, failedCount: 1,
    });
  });

  it('reinício no meio da divisão: quem já recebeu não recebe de novo', async () => {
    const emails = people(100);
    emails[0] = 'ruim@exemplo.com';
    const c = campaign(emails);
    c.pause.mockImplementation(async () => {
      if (c.delivered.length > 20) throw new Error('processo caiu');
    });
    await expect(c.run()).rejects.toThrow('processo caiu');
    const beforeRestart = c.delivered.length;
    expect(beforeRestart).toBeGreaterThan(0);
    expect(beforeRestart).toBeLessThan(99);
    c.pause.mockImplementation(async () => undefined);
    await c.run();
    expect(c.delivered).toHaveLength(99);
    expect(new Set(c.delivered).size).toBe(99);
    expect(c.broadcastUpdate.mock.calls.at(-1)![0].data).toMatchObject({
      status: EmailBroadcastStatus.PARTIAL_FAILURE, sentCount: 99, failedCount: 1,
    });
  });

  it('lote sem problema: uma chamada só', async () => {
    const c = campaign(people(100));
    await c.run();
    expect(c.batchSend).toHaveBeenCalledTimes(1);
  });

  it('queda de rede, cota, domínio, conteúdo e erro do servidor nunca são repetidos', async () => {
    const failures: Array<() => Promise<unknown>> = [
      async () => { throw new Error('socket hang up'); },
      async () => ({ data: null, error: { name: 'application_error', statusCode: null, message: 'fetch failed' } }),
      async () => ({ data: null, error: { name: 'validation_error', statusCode: 403, message: 'domain is not verified' } }),
      async () => ({ data: null, error: { name: 'validation_error', statusCode: 422, message: 'Invalid `subject` field.' } }),
      async () => ({ data: null, error: { name: 'monthly_quota_exceeded', statusCode: 429, message: 'quota' } }),
      async () => ({ data: null, error: { name: 'internal_server_error', statusCode: 500, message: 'x' } }),
    ];
    for (const send of failures) {
      const c = campaign(people(4), send);
      await c.run();
      expect(c.batchSend).toHaveBeenCalledTimes(1);
      expect(c.recipients.every((r) => r.status === 'FAILED' && !!r.errorMessage)).toBe(true);
    }
  });
});

describe('endereço reservado', () => {
  it('reconhece só os domínios de teste', () => {
    for (const email of ['a@example.com', 'A@Example.ORG', 'a@mail.example.net', 'a@x.test', 'a@localhost', 'a@foo.invalid'])
      expect(isReservedEmailAddress(email)).toBe(true);
    for (const email of ['a@exemplo.com', 'a@myexample.com', 'a@example.com.br', 'example.com@gmail.com', 'a@latest', 'a@contest.com'])
      expect(isReservedEmailAddress(email)).toBe(false);
  });

  it('a campanha pula o endereço de teste, anota o motivo e termina COMPLETED', async () => {
    const c = campaign(['teste@example.com', 'ana@exemplo.com']);
    await c.run();
    expect(c.delivered).toEqual(['ana@exemplo.com']);
    expect(c.recipients[0]).toMatchObject({ status: EmailBroadcastDeliveryStatus.FAILED, errorMessage: BROADCAST_SKIPPED_RESERVED });
    expect(c.broadcastUpdate.mock.calls.at(-1)![0].data).toMatchObject({
      status: EmailBroadcastStatus.COMPLETED, sentCount: 1, failedCount: 0,
    });
  });

  it('lê o erro exatamente como o Resend devolve em produção', () => {
    expect(isBatchRejectedByAddress('{"message":"Invalid `to` field. Please use our testing email address instead of domains like `example.com`. See our documentation for more information.","name":"validation_error","statusCode":422}')).toBe(true);
    for (const error of [null, undefined, '', 'socket hang up', 'null', '{"name":"validation_error","statusCode":403,"message":"`to`"}'])
      expect(isBatchRejectedByAddress(error)).toBe(false);
  });
});
