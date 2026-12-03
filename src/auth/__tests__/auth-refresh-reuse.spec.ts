import { UnauthorizedException } from '@nestjs/common';
import { createHash } from 'crypto';
import { AuthService, REFRESH_MAX_CHILDREN, REFRESH_REUSE_WINDOW_MS } from '../auth.service';

interface RefreshRow {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  revoked: boolean;
  parentId: string | null;
  familyId: string | null;
}

const USER = {
  id: 'user-1',
  email: 'cliente@exemplo.com',
  name: 'Cliente',
  passwordHash: 'hash',
  avatarUrl: null,
  role: 'USER',
  emailVerified: true,
  isActive: true,
  termsAcceptedAt: null,
  termsVersion: null,
  imageDeclarationAt: null,
  hasCompletedOnboarding: true,
  createdAt: new Date('2026-10-01T00:00:00.000Z'),
};

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

/** Tabela refresh_tokens em memória com a mesma semântica dos filtros que o AuthService usa. */
function setup() {
  const rows: RefreshRow[] = [];
  let nextId = 1;
  const fieldMatches = (value: unknown, condition: unknown): boolean => {
    if (condition && typeof condition === 'object' && !(condition instanceof Date)) {
      const ops = condition as { gt?: Date; lte?: Date; in?: unknown[] };
      if (ops.gt && !((value as Date).getTime() > ops.gt.getTime())) return false;
      if (ops.lte && !((value as Date).getTime() <= ops.lte.getTime())) return false;
      if (ops.in && !ops.in.includes(value)) return false;
      return true;
    }
    return (value ?? null) === (condition ?? null);
  };
  const matches = (row: RefreshRow, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([key, condition]) => {
      if (key === 'OR') {
        return (condition as Record<string, unknown>[]).some((branch) => matches(row, branch));
      }
      return fieldMatches(row[key as keyof RefreshRow], condition);
    });

  const prisma = {
    user: { findUnique: jest.fn(async () => USER) },
    refreshToken: {
      findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((row) => matches(row, where)) ?? null,
      ),
      findMany: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows.filter((row) => matches(row, where)),
      ),
      create: jest.fn(
        async ({ data }: { data: Omit<RefreshRow, 'id' | 'revoked' | 'parentId' | 'familyId'> & Partial<RefreshRow> }) => {
        const row: RefreshRow = { id: `rt-${nextId++}`, revoked: false, parentId: null, familyId: null, ...data };
        rows.push(row);
        return row;
      }),
      update: jest.fn(),
      updateMany: jest.fn(
        async ({ where, data }: { where: Record<string, unknown>; data: Partial<RefreshRow> }) => {
          const hit = rows.filter((row) => matches(row, where));
          hit.forEach((row) => Object.assign(row, data));
          return { count: hit.length };
        },
      ),
    },
  };

  const service = new AuthService(
    prisma as never,
    { signAsync: jest.fn(async () => 'access-token') } as never,
    { get: jest.fn(() => undefined), getOrThrow: jest.fn(() => 'segredo') } as never,
    {} as never,
    { consumeForUser: jest.fn(async () => undefined) } as never,
    {} as never,
    {} as never,
    {} as never,
  );

  const seed = (token: string, expiresInMs = SEVEN_DAYS_MS) => {
    const row: RefreshRow = {
      id: `rt-${nextId++}`,
      userId: USER.id,
      tokenHash: hashOf(token),
      expiresAt: new Date(Date.now() + expiresInMs),
      revoked: false,
      parentId: null,
      familyId: null,
    };
    rows.push(row);
    return row;
  };

  return { service, prisma, rows, seed };
}

/**
 * Rotação do refresh token com janela de reuso (molde: Supabase Auth REFRESH_TOKEN_REUSE_INTERVAL). Antes, o token
 * usado morria na hora: duas abas renovando juntas (ou a resposta perdida numa troca de página) davam 401 na
 * segunda chamada e o site apagava a sessão de todas as abas, com a porta de idade de volta.
 */
describe('AuthService.refreshTokens: janela de reuso', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-01T15:00:00.000Z') });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('duas abas com o mesmo refresh token, ao mesmo tempo: as duas saem com sessão nova', async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    const [first, second] = await Promise.all([
      service.refreshTokens('token-da-cliente'),
      service.refreshTokens('token-da-cliente'),
    ]);

    expect(first.refreshToken).toEqual(expect.any(String));
    expect(second.refreshToken).toEqual(expect.any(String));
    expect(first.refreshToken).not.toBe(second.refreshToken);
    // os dois tokens novos valem 7 dias cada
    await expect(service.refreshTokens(first.refreshToken)).resolves.toBeDefined();
    await expect(service.refreshTokens(second.refreshToken)).resolves.toBeDefined();
  });

  it('o token usado vence em 30 s e a 2ª renovação dentro da janela não estica o prazo', async () => {
    const { service, seed } = setup();
    const used = seed('token-da-cliente');
    const usedAt = Date.now();

    await service.refreshTokens('token-da-cliente');
    expect(used.expiresAt.getTime()).toBe(usedAt + REFRESH_REUSE_WINDOW_MS);
    expect(used.revoked).toBe(false);

    jest.advanceTimersByTime(20_000);
    await service.refreshTokens('token-da-cliente');
    expect(used.expiresAt.getTime()).toBe(usedAt + REFRESH_REUSE_WINDOW_MS);
  });

  it('depois da janela, o token usado é recusado (401) quando o token novo já foi usado', async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    const renewed = await service.refreshTokens('token-da-cliente');
    await service.refreshTokens(renewed.refreshToken);
    jest.advanceTimersByTime(REFRESH_REUSE_WINDOW_MS + 1);

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('logout revoga na hora, mesmo o token que está dentro da janela', async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    await service.refreshTokens('token-da-cliente');
    await service.logout('token-da-cliente');

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('"Sair" com o token novo também derruba o anterior que ainda estava na janela', async () => {
    const { service, seed, rows } = setup();
    seed('token-da-cliente');
    const other = seed('token-de-outro-aparelho');

    const renewed = await service.refreshTokens('token-da-cliente');
    await service.logout(renewed.refreshToken);

    await expect(service.refreshTokens(renewed.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
    // o aparelho que não renovou (fora de qualquer janela) segue conectado
    expect(rows.find((row) => row.id === other.id)?.revoked).toBe(false);
  });

  it('logout de token que não existe não quebra', async () => {
    const { service } = setup();
    await expect(service.logout('token-inventado')).resolves.toEqual({ message: 'Logout realizado com sucesso' });
  });

  it('revogar todos da conta (suspensão, troca de senha) pega o token que está dentro da janela', async () => {
    const { service, prisma, seed } = setup();
    seed('token-da-cliente');

    const renewed = await service.refreshTokens('token-da-cliente');
    // mesmo filtro do admin.service e do content-safety.service
    await prisma.refreshToken.updateMany({ where: { userId: USER.id, revoked: false }, data: { revoked: true } });

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service.refreshTokens(renewed.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('token já perto de vencer (menos de 30 s) não ganha prazo novo', async () => {
    const { service, seed } = setup();
    const nearlyExpired = seed('token-da-cliente', 10_000);
    const originalExpiry = nearlyExpired.expiresAt.getTime();

    await service.refreshTokens('token-da-cliente');

    expect(nearlyExpired.expiresAt.getTime()).toBe(originalExpiry);
  });

  it('token desconhecido continua 401', async () => {
    const { service } = setup();
    await expect(service.refreshTokens('token-inventado')).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

/**
 * TKT-457: a API girou o token, mas a resposta nunca chegou ao navegador (rede caindo, saída para o checkout, app em
 * segundo plano). O cookie ficou com o token velho e a nova tentativa veio depois da janela de 30 s. Molde: Supabase
 * Auth (token que é pai do token ativo volta a valer; reuso depois que o filho foi usado não passa; "Sair" revoga a
 * sessão inteira).
 */
describe('AuthService.refreshTokens: linhagem (resposta perdida)', () => {
  const FIVE_MINUTES_MS = 5 * 60 * 1000;
  const rowOf = (rows: RefreshRow[], token: string) => rows.find((row) => row.tokenHash === hashOf(token));

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-03T15:00:00.000Z') });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('resposta perdida e nova tentativa 5 min depois: sessão mantida', async () => {
    const { service, seed, rows } = setup();
    const lost = seed('token-da-cliente');

    const neverArrived = await service.refreshTokens('token-da-cliente');
    expect(rowOf(rows, neverArrived.refreshToken)).toMatchObject({ parentId: lost.id, familyId: lost.id });

    jest.advanceTimersByTime(FIVE_MINUTES_MS);
    const recovered = await service.refreshTokens('token-da-cliente');

    expect(rowOf(rows, recovered.refreshToken)).toMatchObject({ parentId: lost.id, familyId: lost.id });
    await expect(service.refreshTokens(recovered.refreshToken)).resolves.toBeDefined();
  });

  it('token velho atrasado (ou reenviado) não derruba quem já recebeu o token novo', async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    const delivered = await service.refreshTokens('token-da-cliente');
    jest.advanceTimersByTime(FIVE_MINUTES_MS);
    await service.refreshTokens('token-da-cliente');
    jest.advanceTimersByTime(FIVE_MINUTES_MS);

    await expect(service.refreshTokens(delivered.refreshToken)).resolves.toBeDefined();
  });

  it('a resposta se perde 2 vezes seguidas: a 3ª tentativa ainda recupera', async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    await service.refreshTokens('token-da-cliente');
    jest.advanceTimersByTime(FIVE_MINUTES_MS);
    await service.refreshTokens('token-da-cliente');
    jest.advanceTimersByTime(FIVE_MINUTES_MS);

    await expect(service.refreshTokens('token-da-cliente')).resolves.toBeDefined();
  });

  it(`teto de ${REFRESH_MAX_CHILDREN} filhos: token vazado não vira fonte eterna de sessões`, async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    await service.refreshTokens('token-da-cliente');
    for (let attempt = 1; attempt < REFRESH_MAX_CHILDREN; attempt++) {
      jest.advanceTimersByTime(FIVE_MINUTES_MS);
      await expect(service.refreshTokens('token-da-cliente')).resolves.toBeDefined();
    }
    jest.advanceTimersByTime(FIVE_MINUTES_MS);

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('token antigo reapresentado depois que o filho já renovou: 401, sem derrubar a sessão atual', async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    const child = await service.refreshTokens('token-da-cliente');
    const grandchild = await service.refreshTokens(child.refreshToken);
    jest.advanceTimersByTime(FIVE_MINUTES_MS);

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
    // a aba velha não desloga a cliente: o token atual segue valendo
    await expect(service.refreshTokens(grandchild.refreshToken)).resolves.toBeDefined();
  });

  it('filho revogado (com o pai ainda não revogado): não recupera', async () => {
    const { service, seed, rows } = setup();
    const parent = seed('token-da-cliente');

    const child = await service.refreshTokens('token-da-cliente');
    jest.advanceTimersByTime(FIVE_MINUTES_MS);
    rowOf(rows, child.refreshToken)!.revoked = true;
    expect(parent.revoked).toBe(false);

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('logout com o token novo: o antigo não recupera depois', async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    const child = await service.refreshTokens('token-da-cliente');
    await service.logout(child.refreshToken);
    jest.advanceTimersByTime(FIVE_MINUTES_MS);

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service.refreshTokens(child.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('logout com o token velho (resposta perdida): o par que nunca chegou também sai', async () => {
    const { service, seed, rows } = setup();
    seed('token-da-cliente');

    const neverArrived = await service.refreshTokens('token-da-cliente');
    jest.advanceTimersByTime(FIVE_MINUTES_MS);
    await service.logout('token-da-cliente');

    expect(rowOf(rows, neverArrived.refreshToken)?.revoked).toBe(true);
    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('"Sair" na aba que ficou com um token 3 renovações atrás encerra a sessão inteira', async () => {
    const { service, seed } = setup();
    seed('t1');

    const t2 = await service.refreshTokens('t1');
    jest.advanceTimersByTime(15 * 60 * 1000);
    const t3 = await service.refreshTokens(t2.refreshToken);
    jest.advanceTimersByTime(15 * 60 * 1000);
    const t4 = await service.refreshTokens(t3.refreshToken);
    jest.advanceTimersByTime(15 * 60 * 1000);

    await service.logout('t1');
    jest.advanceTimersByTime(2 * 24 * 60 * 60 * 1000);

    for (const token of [t2.refreshToken, t3.refreshToken, t4.refreshToken]) {
      await expect(service.refreshTokens(token)).rejects.toBeInstanceOf(UnauthorizedException);
    }
  });

  it('logout derruba o irmão criado pela outra aba (2 abas renovando juntas)', async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    const [tabA, tabB] = await Promise.all([
      service.refreshTokens('token-da-cliente'),
      service.refreshTokens('token-da-cliente'),
    ]);
    jest.advanceTimersByTime(FIVE_MINUTES_MS);
    await service.logout(tabB.refreshToken);

    await expect(service.refreshTokens(tabA.refreshToken)).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('"Sair" em outro aparelho (mesmo 10 s depois) não derruba o aparelho com a resposta perdida', async () => {
    const { service, seed } = setup();
    seed('token-do-celular');
    const computer = seed('token-do-computador');

    await service.refreshTokens('token-do-celular'); // resposta perdida no celular
    jest.advanceTimersByTime(10_000);
    await service.logout('token-do-computador');
    expect(computer.revoked).toBe(true);
    jest.advanceTimersByTime(FIVE_MINUTES_MS);

    await expect(service.refreshTokens('token-do-celular')).resolves.toBeDefined();
  });

  it('troca de senha no meio da renovação: o token recém-criado não sobrevive', async () => {
    const { service, prisma, seed, rows } = setup();
    seed('token-da-cliente');
    const originalCreate = prisma.refreshToken.create.getMockImplementation()!;
    prisma.refreshToken.create.mockImplementationOnce(async (args) => {
      const created = await originalCreate(args);
      // a troca de senha (revoga todos da conta) confirma enquanto o refresh ainda está em voo
      rows.filter((row) => row.id !== created.id).forEach((row) => (row.revoked = true));
      return created;
    });

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(rows.every((row) => row.revoked)).toBe(true);
  });

  it('suspensão / trava de menor (revoga todos os não revogados): o token velho não recupera', async () => {
    const { service, prisma, seed } = setup();
    seed('token-da-cliente');

    await service.refreshTokens('token-da-cliente');
    jest.advanceTimersByTime(FIVE_MINUTES_MS);
    await prisma.refreshToken.updateMany({ where: { userId: USER.id, revoked: false }, data: { revoked: true } });

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('troca de senha (revoga todos da conta): o token velho não recupera', async () => {
    const { service, prisma, seed } = setup();
    seed('token-da-cliente');

    await service.refreshTokens('token-da-cliente');
    jest.advanceTimersByTime(FIVE_MINUTES_MS);
    await prisma.refreshToken.updateMany({ where: { userId: USER.id }, data: { revoked: true } });

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('filho intacto mas vencido (7 dias sem entrar): 401', async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    await service.refreshTokens('token-da-cliente');
    jest.advanceTimersByTime(SEVEN_DAYS_MS + 1);

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('token vencido sem filho registrado (anterior à linhagem ou nunca usado): 401 como antes', async () => {
    const { service, seed, rows } = setup();
    const legacyParent = seed('token-antigo');
    const legacyChild = seed('token-antigo-filho');
    legacyParent.expiresAt = new Date(Date.now() - 1);
    expect(legacyChild.parentId).toBeNull();
    seed('token-vencido', -1);

    await expect(service.refreshTokens('token-antigo')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service.refreshTokens('token-vencido')).rejects.toBeInstanceOf(UnauthorizedException);
    expect(rows.filter((row) => row.parentId !== null)).toHaveLength(0);
  });

  it('conta desativada não recupera', async () => {
    const { service, prisma, seed } = setup();
    seed('token-da-cliente');

    await service.refreshTokens('token-da-cliente');
    jest.advanceTimersByTime(FIVE_MINUTES_MS);
    prisma.user.findUnique.mockResolvedValueOnce(null as never);

    await expect(service.refreshTokens('token-da-cliente')).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
