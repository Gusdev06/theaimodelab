import { EmailBroadcastDeliveryStatus, EmailBroadcastStatus } from '@prisma/client';
import { EmailBroadcastJobName } from '../../admin-emails/queue/email-broadcast.constants';
import { BROADCAST_SKIPPED_RESERVED, EmailBroadcastProcessor } from '../../admin-emails/queue/email-broadcast.processor';
import { EmailService } from '../email.service';
import { isReservedEmailAddress } from '../undeliverable-address';

type Message = { to: string[] };
const INVALID = { name: 'validation_error', statusCode: 422, message: 'Invalid `to` field.' };

/** Resend de mentira: 1 endereço com "ruim" no lote recusa o lote inteiro, como o de verdade. */
function mailer(send?: jest.Mock) {
  const delivered: string[] = [];
  const batchSend = send ?? jest.fn(async (messages: Message[]) => {
    if (messages.some((message) => message.to[0].includes('ruim'))) return { data: null, error: INVALID };
    delivered.push(...messages.map((message) => message.to[0]));
    return { data: { data: messages.map((message) => ({ id: `id-${message.to[0]}` })) }, error: null };
  });
  const env: Record<string, string> = { RESEND_API_KEY: 'x', RESEND_FROM_EMAIL: 'a@exemplo.com', EMAIL_UNSUBSCRIBE_LINKS: 'off' };
  const service = new EmailService({ get: (key: string, fallback?: string) => env[key] ?? fallback } as never);
  service.onModuleInit();
  (service as any).client = { batch: { send: batchSend } };
  (service as any).pauseBetweenBatches = jest.fn(async () => undefined);
  return { service, batchSend, delivered };
}
const message = (to: string) => ({ to, subject: 'Oi', html: '<p>oi</p>' });
const people = (count: number) => Array.from({ length: count }, (_, i) => `p${i}@exemplo.com`);

describe('sendBatchEmails · um endereço recusado não derruba o lote', () => {
  it('100 com 1 ruim: 99 saem uma única vez, na ordem, e só o ruim fica com erro', async () => {
    const list = people(100);
    list[37] = 'ruim@exemplo.com';
    const h = mailer();
    const results = await h.service.sendBatchEmails(list.map(message));
    expect(results).toHaveLength(100);
    results.forEach((result, i) => {
      if (i === 37) expect(result).toEqual({ id: null, error: JSON.stringify(INVALID) });
      else expect(result).toEqual({ id: `id-${list[i]}`, error: null });
    });
    expect(h.delivered).toHaveLength(99);
    expect(new Set(h.delivered).size).toBe(99);
    expect(h.batchSend.mock.calls.length).toBeLessThanOrEqual(15);
  });

  it('lote sem problema: uma chamada só', async () => {
    const h = mailer();
    await h.service.sendBatchEmails(people(100).map(message));
    expect(h.batchSend).toHaveBeenCalledTimes(1);
  });

  it('queda de rede, cota, domínio e erro do servidor nunca são repetidos', async () => {
    const failures = [
      jest.fn(async () => { throw new Error('socket hang up'); }),
      jest.fn(async () => ({ data: null, error: { name: 'application_error', statusCode: null, message: 'fetch failed' } })),
      jest.fn(async () => ({ data: null, error: { name: 'validation_error', statusCode: 403, message: 'domain is not verified' } })),
      jest.fn(async () => ({ data: null, error: { name: 'monthly_quota_exceeded', statusCode: 429, message: 'quota' } })),
      jest.fn(async () => ({ data: null, error: { name: 'internal_server_error', statusCode: 500, message: 'x' } })),
    ];
    for (const send of failures) {
      const results = await mailer(send).service.sendBatchEmails(people(4).map(message));
      expect(send).toHaveBeenCalledTimes(1);
      expect(results.every((result) => result.id === null && !!result.error)).toBe(true);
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
    const recipients = [
      { id: 'r1', email: 'teste@example.com', name: 'T', plan: null },
      { id: 'r2', email: 'ana@exemplo.com', name: 'Ana', plan: null },
    ];
    const pages = [recipients, []];
    const prisma = {
      emailBroadcast: {
        findUnique: jest.fn(async () => ({ id: 'b1', subject: 'Oi', bodyHtml: '<p>oi</p>', status: EmailBroadcastStatus.PENDING })),
        update: jest.fn(async (_args: any) => ({})),
      },
      emailBroadcastRecipient: {
        findMany: jest.fn(async () => pages.shift() ?? []),
        update: jest.fn(async (_args: any) => ({})),
        updateMany: jest.fn(async (_args: any) => ({ count: 1 })),
      },
      user: { findMany: jest.fn(async () => []) },
      analyticsEvent: { findMany: jest.fn(async () => []) },
      $transaction: jest.fn(async (ops: unknown[]) => Promise.all(ops)),
    };
    const h = mailer();
    await new EmailBroadcastProcessor(prisma as never, h.service).process({
      name: EmailBroadcastJobName.SEND, data: { broadcastId: 'b1' },
    } as never);
    expect(h.delivered).toEqual(['ana@exemplo.com']);
    expect(prisma.emailBroadcastRecipient.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['r1'] } },
      data: { status: EmailBroadcastDeliveryStatus.FAILED, errorMessage: BROADCAST_SKIPPED_RESERVED },
    });
    expect(prisma.emailBroadcast.update.mock.calls.at(-1)![0].data).toMatchObject({
      status: EmailBroadcastStatus.COMPLETED, sentCount: 1, failedCount: 0,
    });
  });
});
