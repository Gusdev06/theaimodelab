import { UnauthorizedException } from '@nestjs/common';
import { createHash } from 'crypto';
import { AuthService, REFRESH_REUSE_WINDOW_MS } from '../auth.service';

interface RefreshRow {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  revoked: boolean;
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
  const matches = (row: RefreshRow, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, condition]) => {
      const value = row[key as keyof RefreshRow];
      if (condition && typeof condition === 'object' && 'gt' in condition) {
        return (value as Date).getTime() > ((condition as { gt: Date }).gt).getTime();
      }
      if (condition && typeof condition === 'object' && 'lte' in condition) {
        return (value as Date).getTime() <= ((condition as { lte: Date }).lte).getTime();
      }
      return value === condition;
    });

  const prisma = {
    user: { findUnique: jest.fn(async () => USER) },
    refreshToken: {
      findFirst: jest.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((row) => matches(row, where)) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Omit<RefreshRow, 'id' | 'revoked'> }) => {
        const row = { id: `rt-${nextId++}`, revoked: false, ...data };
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

  it('depois da janela, o token usado é recusado (401)', async () => {
    const { service, seed } = setup();
    seed('token-da-cliente');

    await service.refreshTokens('token-da-cliente');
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
