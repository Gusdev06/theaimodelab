// os helpers de markdown puxam um pacote ESM que o Jest não transforma; aqui nenhum e-mail é renderizado
jest.mock('../../admin-emails/helpers/markdown.helper', () => ({ renderMarkdownToEmailHtml: jest.fn().mockResolvedValue('<p>oi</p>') }));
jest.mock('../../admin-emails/helpers/email-template.helper', () => ({ wrapInBroadcastTemplate: jest.fn((html: string) => html) }));

import { ONBOARDING_EMAILS } from '../../email-sequences/onboarding-sequence-templates';
import { OnboardingSequenceService, assertSequenceDelivered } from '../onboarding-sequence.service';

/** Um dia inteiro sem envio (provedor recusando tudo) terminava em SUCCESS com zero e ninguém ficava sabendo (TKT-422). */
function setup(people: number, sendRawEmail: jest.Mock) {
  const createdAt = new Date(Date.now() - ONBOARDING_EMAILS[0].offsetDays * 86_400_000 - 60_000);
  const users = Array.from({ length: people }, (_, i) => ({
    id: `u${i}`,
    email: `u${i}@example.com`,
    name: null,
    locale: 'en',
    signupBrand: null,
    createdAt,
    emailSequenceLogs: [],
  }));
  const prisma = {
    user: { findMany: jest.fn().mockResolvedValue(users) },
    subscription: { findMany: jest.fn().mockResolvedValue([]) },
    emailSequenceLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const outcome: { status?: string; error?: string } = {};
  const cronLogger = {
    wrap: async (_opts: unknown, fn: () => Promise<unknown>) => {
      try {
        const result = await fn();
        outcome.status = 'SUCCESS';
        return result;
      } catch (error) {
        outcome.status = 'ERROR';
        outcome.error = (error as Error).message;
        throw error;
      }
    },
  };
  const service = new OnboardingSequenceService(
    prisma as any,
    { sendRawEmail } as any,
    { get: () => undefined } as any,
    { getBool: jest.fn().mockResolvedValue(true) } as any,
    cronLogger as any,
  );
  for (const level of ['log', 'warn', 'error']) jest.spyOn((service as any).logger, level as never).mockImplementation();
  return { service: service as any, outcome };
}

describe('assertSequenceDelivered', () => {
  it('ninguém na vez, ou pouca gente, não é falha', () => {
    expect(() => assertSequenceDelivered([{ due: 0, sent: 0 }, { due: 0, sent: 0 }])).not.toThrow();
    expect(() => assertSequenceDelivered([{ due: 3, sent: 0 }, { due: 1, sent: 0 }])).not.toThrow();
  });
  it('saiu ao menos um, não é falha', () => {
    expect(() => assertSequenceDelivered([{ due: 300, sent: 0 }, { due: 1, sent: 1 }])).not.toThrow();
  });
  it('havia gente na vez e nada saiu: erro com a conta', () => {
    expect(() => assertSequenceDelivered([{ due: 3, sent: 0 }, { due: 2, sent: 0 }])).toThrow('5 pessoas');
  });
});

describe('processSequences', () => {
  it('provedor recusando tudo: a execução do dia fica ERROR, sem derrubar o processo', async () => {
    const { service, outcome } = setup(8, jest.fn().mockRejectedValue(new Error('429')));
    await expect(service.processSequences()).resolves.toBeUndefined();
    expect(outcome.status).toBe('ERROR');
    expect(outcome.error).toContain('8 pessoas');
  });

  it('envio normal: a execução fica SUCCESS', async () => {
    const { service, outcome } = setup(8, jest.fn().mockResolvedValue({ id: 'r1' }));
    await service.processSequences();
    expect(outcome.status).toBe('SUCCESS');
  });

  it('ninguém na janela: a execução fica SUCCESS', async () => {
    const { service, outcome } = setup(0, jest.fn());
    await service.processSequences();
    expect(outcome.status).toBe('SUCCESS');
  });
});
