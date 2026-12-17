import { ownEmailDomain } from '../../referrals/referral-signals';
import { WelcomeCreditsService } from '../welcome-credits.service';
import { welcomeDomainBlock, welcomeDomainMax } from '../welcome-domain-guard';

/** TKT-367: contas em série no mesmo domínio próprio levavam as boas-vindas e nunca pagavam. */
describe('boas-vindas: guarda por domínio de e-mail', () => {
  const lookup = (others: number, payer = false) => ({
    countEarlier: jest.fn(async () => others),
    hasPayer: jest.fn(async () => payer),
  });

  it('provedor público nunca é barrado nem consulta o banco', async () => {
    for (const email of ['a@gmail.com', 'B@Hotmail.com', 'c@yahoo.co.in', 'd@privaterelay.appleid.com', 'e@comcast.net', 'f@yahoo.co.jp', 'g@hotmail.com.tr', 'h@live.se']) {
      const read = lookup(500);
      await expect(welcomeDomainBlock(email, 2, read)).resolves.toBeNull();
      expect(read.countEarlier).not.toHaveBeenCalled();
    }
  });

  it('domínio próprio: a 1ª e a 2ª conta ganham, a 3ª não', async () => {
    await expect(welcomeDomainBlock('x@keyoils.example', 2, lookup(0))).resolves.toBeNull();
    await expect(welcomeDomainBlock('x@keyoils.example', 2, lookup(1))).resolves.toBeNull();
    await expect(welcomeDomainBlock('x@keyoils.example', 2, lookup(2))).resolves.toBe('dominio-em-serie');
  });

  it('domínio com cliente pagante continua ganhando', async () => {
    await expect(welcomeDomainBlock('x@agencia.example', 2, lookup(9, true))).resolves.toBeNull();
  });

  it('caixa temporária conhecida não ganha nem na 1ª conta', async () => {
    await expect(welcomeDomainBlock('x@mailinator.com', 2, lookup(0))).resolves.toBe('caixa-temporaria');
  });

  it('e-mail ausente ou ilegível não é barrado', async () => {
    for (const email of [null, undefined, '', 'sem-arroba']) {
      await expect(welcomeDomainBlock(email, 2, lookup(99))).resolves.toBeNull();
    }
    expect(ownEmailDomain('Fulano@Empresa.Example')).toBe('empresa.example');
    expect(ownEmailDomain('x@hotmail-promo.com')).toBe('hotmail-promo.com');
    expect(ownEmailDomain('x@live.art')).toBe('live.art');
  });

  it('WELCOME_DOMAIN_MAX: vazio ou inválido = 2; 0 desliga', async () => {
    expect([undefined, null, '', ' ', 'abc', '-1'].map((raw) => welcomeDomainMax(raw))).toEqual([2, 2, 2, 2, 2, 2]);
    expect(welcomeDomainMax('5')).toBe(5);
    await expect(welcomeDomainBlock('x@mailinator.com', welcomeDomainMax('0'), lookup(99))).resolves.toBeNull();
  });

  describe('WelcomeCreditsService', () => {
    function setup({ email, others = 0, payer = false, readFails = false }: { email: string; others?: number; payer?: boolean; readFails?: boolean }) {
      const createdAt = new Date('2026-12-15T12:00:00Z');
      const tx = {
        creditTransaction: { findFirst: jest.fn(async () => null), create: jest.fn(async () => ({})) },
        creditBalance: { upsert: jest.fn(async () => ({})) },
      };
      const prisma = {
        creditTransaction: { findFirst: jest.fn(async () => null) },
        user: {
          findUnique: jest.fn(async () => { if (readFails) throw new Error('banco fora'); return { email, createdAt }; }),
          count: jest.fn(async () => others),
          findFirst: jest.fn(async () => (payer ? { id: 'pagante' } : null)),
        },
        $transaction: jest.fn(async (fn: any) => fn(tx)),
      };
      const service = new WelcomeCreditsService(prisma as any, { get: jest.fn() } as any, { getInt: jest.fn(async () => 200) } as any);
      for (const level of ['log', 'warn'] as const) jest.spyOn((service as any).logger, level).mockImplementation(() => undefined);
      return { service, tx, prisma };
    }

    it('conta em série: 0 crédito, 0 lançamento e o e-mail não promete nada', async () => {
      const { service, tx } = setup({ email: 'n7@keyoils.example', others: 40 });
      await expect(service.grantIfEligible('cmuser1')).resolves.toBe(0);
      await expect(service.pendingAmountFor('cmuser1')).resolves.toBe(0);
      expect(tx.creditTransaction.create).not.toHaveBeenCalled();
    });

    it('conta só quem abriu antes dela: conta posterior não tira o crédito de quem chegou primeiro', async () => {
      const { service, prisma } = setup({ email: 'n1@keyoils.example', others: 0 });
      await expect(service.grantIfEligible('cmuser1')).resolves.toBe(200);
      const createdAt = new Date('2026-12-15T12:00:00Z');
      expect((prisma.user.count.mock.calls as any[][])[0][0].where).toEqual({
        email: { endsWith: '@keyoils.example', mode: 'insensitive' },
        OR: [
          { createdAt: { gte: new Date('2026-11-15T12:00:00Z'), lt: createdAt } },
          { createdAt, id: { lt: 'cmuser1' } },
        ],
      });
    });

    it('cliente comum ganha como antes', async () => {
      const { service, tx } = setup({ email: 'ana@gmail.com', others: 900 });
      await expect(service.grantIfEligible('cmuser1')).resolves.toBe(200);
      expect(tx.creditTransaction.create).toHaveBeenCalledTimes(1);
    });

    it('leitura do banco falhou: a conta ganha', async () => {
      const { service } = setup({ email: 'n7@keyoils.example', others: 40, readFails: true });
      await expect(service.grantIfEligible('cmuser1')).resolves.toBe(200);
    });
  });
});
