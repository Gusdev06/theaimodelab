// os helpers de markdown puxam um pacote ESM que o Jest não transforma; aqui nenhum e-mail é renderizado
jest.mock('../../admin-emails/helpers/markdown.helper', () => ({ renderMarkdownToEmailHtml: jest.fn() }));
jest.mock('../../admin-emails/helpers/email-template.helper', () => ({ wrapInBroadcastTemplate: jest.fn() }));

import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { AdminService } from '../admin.service';
import { MarketingOptOutDto } from '../dto/marketing-opt-out.dto';
import { LifecycleEmailsService } from '../../cron/lifecycle-emails.service';
import { OnboardingSequenceService } from '../../cron/onboarding-sequence.service';

/**
 * Dono 06/12: quem pede para sair da lista de e-mail é descadastrado na hora pelo suporte (cockpit), e o
 * descadastro vale para as sequências de venda da API, não só para o broadcast (TKT-138).
 */
describe('AdminService.setMarketingOptOut', () => {
  function setup(count: number) {
    const updateMany = jest.fn(async () => ({ count }));
    const ServiceCtor = AdminService as unknown as new (...args: unknown[]) => AdminService;
    const service = new ServiceCtor({ user: { updateMany } }, {}, {}, undefined);
    return { service, updateMany };
  }

  it('marca por e-mail normalizado, sem diferenciar maiúsculas, e devolve quantas contas mudaram', async () => {
    const { service, updateMany } = setup(1);
    await expect(service.setMarketingOptOut('  Julian@Example.COM ', true)).resolves.toEqual({ count: 1 });
    expect(updateMany).toHaveBeenCalledWith({
      where: { email: { equals: 'julian@example.com', mode: 'insensitive' } },
      data: { marketingOptOut: true },
    });
  });

  it('e-mail sem conta não estoura: count 0', async () => {
    const { service } = setup(0);
    await expect(service.setMarketingOptOut('ninguem@example.com', true)).resolves.toEqual({ count: 0 });
  });

  it('o DTO exige e-mail válido e aceita optOut opcional', async () => {
    expect(await validate(plainToInstance(MarketingOptOutDto, { email: 'nao-e-email' }))).not.toHaveLength(0);
    expect(await validate(plainToInstance(MarketingOptOutDto, { email: 'a@b.com' }))).toHaveLength(0);
    expect(await validate(plainToInstance(MarketingOptOutDto, { email: 'a@b.com', optOut: 'sim' }))).not.toHaveLength(0);
  });
});

describe('sequências de venda pulam quem se descadastrou', () => {
  it('lifecycle (saldo baixo, créditos zerados, winback) filtra marketingOptOut', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = { subscription: { findMany }, plan: { findMany: jest.fn().mockResolvedValue([]) } };
    const service = new LifecycleEmailsService(prisma as any, {} as any, { get: () => undefined } as any, {} as any) as any;
    await service.processLowBalance('https://app', 'logo');
    await service.processCreditsDepleted('https://app', 'logo');
    await service.processWinback('https://app', 'logo');
    expect(findMany).toHaveBeenCalledTimes(3);
    for (const call of findMany.mock.calls) expect(call[0].where.user.marketingOptOut).toBe(false);
  });

  it('trilha de conversão (cadastrou e não pagou) filtra marketingOptOut, com e sem a env do plano grátis', async () => {
    for (const env of [{}, { CONVERSION_TRACK_FREE_PLAN_SINCE: '2099-01-01T00:00:00Z' }] as Record<string, string>[]) {
      const findMany = jest.fn().mockResolvedValue([]);
      const service = new OnboardingSequenceService({ user: { findMany } } as any, {} as any, { get: (k: string) => env[k] } as any, {} as any, {} as any) as any;
      await service.processConversionTrack('https://app', 'logo');
      expect(findMany.mock.calls[0][0].where.marketingOptOut).toBe(false);
    }
  });
});
