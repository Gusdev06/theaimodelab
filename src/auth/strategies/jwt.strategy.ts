import {
  Injectable,
  Logger,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../../prisma/prisma.service';

/** Código e mensagem da conta desativada (bloqueio pelo admin, guarda legal, exclusão ou a própria pessoa desativou). */
export const ACCOUNT_DISABLED_CODE = 'ACCOUNT_DISABLED';
export const ACCOUNT_DISABLED_MESSAGE =
  'Esta conta está desativada e não pode mais entrar. Se precisar de ajuda, fale com o suporte.';

export function accountDisabledException(): UnauthorizedException {
  return new UnauthorizedException({
    code: ACCOUNT_DISABLED_CODE,
    message: ACCOUNT_DISABLED_MESSAGE,
  });
}

/** Quanto tempo a resposta "a conta está ativa?" vale sem ir ao banco: conta bloqueada perde o acesso em até 1 minuto. */
export const ACTIVE_USER_CACHE_TTL_MS = 60_000;
/** Teto de contas guardadas (memória limitada); cheio, sai a entrada mais antiga. */
export const ACTIVE_USER_CACHE_MAX_ENTRIES = 10_000;

interface JwtAccessPayload {
  sub: string;
  email: string;
  role: string;
  /** segundo em que o token foi emitido */
  iat?: number;
}

export interface AccountAccess {
  active: boolean;
  /** segundo da última troca de senha: token emitido antes dela não entra mais */
  tokensValidFrom: number;
}

interface CachedAccess<T> {
  value: T;
  expiresAt: number;
}

/**
 * Cache em memória de "conta existe e está ativa", por id, com validade curta e tamanho limitado. Guarda também o
 * "não" (conta bloqueada tentando de novo não vira uma consulta por requisição) e junta consultas simultâneas da mesma
 * conta numa só.
 */
export class ActiveUserCache<T = boolean> {
  private readonly entries = new Map<string, CachedAccess<T>>();
  private readonly pending = new Map<string, Promise<T>>();

  constructor(
    private readonly ttlMs = ACTIVE_USER_CACHE_TTL_MS,
    private readonly maxEntries = ACTIVE_USER_CACHE_MAX_ENTRIES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  async resolve(
    userId: string,
    lookup: (userId: string) => Promise<T>,
  ): Promise<T> {
    const cached = this.entries.get(userId);
    if (cached) {
      if (cached.expiresAt > Date.now()) return cached.value;
      this.entries.delete(userId);
    }
    const inFlight = this.pending.get(userId);
    if (inFlight) return inFlight;

    const request: Promise<T> = lookup(userId)
      .then((value) => {
        // invalidada durante a consulta (a conta foi bloqueada no meio): a resposta pode ser de antes do bloqueio
        if (this.pending.get(userId) === request) this.store(userId, value);
        return value;
      })
      .finally(() => {
        if (this.pending.get(userId) === request) this.pending.delete(userId);
      });
    this.pending.set(userId, request);
    return request;
  }

  /**
   * Esquece a conta (bloqueio, guarda legal, exclusão): a próxima requisição dela vai ao banco. Uma consulta que já
   * estava em andamento não grava a resposta (pode ter sido lida antes do bloqueio).
   */
  invalidate(userId: string): void {
    this.entries.delete(userId);
    this.pending.delete(userId);
  }

  private store(userId: string, value: T): void {
    // reinserir põe a conta no fim: a ordem do Map é a ordem de vencimento (todas têm a mesma validade)
    this.entries.delete(userId);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
    this.entries.set(userId, { value, expiresAt: Date.now() + this.ttlMs });
  }
}

/**
 * Cache único do processo: o JwtStrategy lê dele e quem bloqueia a conta (exclusão LGPD, guarda legal) chama
 * invalidateActiveUser logo depois de gravar no banco, e a sessão aberta cai na requisição seguinte. Vale só para ESTE
 * processo: as outras instâncias da API continuam com a resposta antiga até a validade (ACTIVE_USER_CACHE_TTL_MS)
 * vencer.
 */
export const activeUserCache = new ActiveUserCache<AccountAccess>();

/** Esquece a conta no cache deste processo (outras instâncias esperam até ACTIVE_USER_CACHE_TTL_MS). */
export function invalidateActiveUser(userId: string): void {
  activeUserCache.invalidate(userId);
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  private readonly logger = new Logger(JwtStrategy.name);
  private readonly activeUsers: ActiveUserCache<AccountAccess>;

  constructor(
    private configService: ConfigService,
    private readonly prisma: PrismaService,
    // sem provider no módulo, usa o cache único do processo (o que a exclusão invalida); os testes passam um próprio
    @Optional() activeUsers?: ActiveUserCache<AccountAccess>,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_ACCESS_SECRET'),
    });
    this.activeUsers = activeUsers ?? activeUserCache;
  }

  /**
   * Token válido não basta: a conta precisa existir e estar ativa. Conta bloqueada (guarda legal, exclusão, admin)
   * perde o acesso em até 1 minuto, sem esperar o token de 15 minutos vencer.
   */
  async validate(payload: JwtAccessPayload) {
    const userId = typeof payload?.sub === 'string' ? payload.sub : '';
    if (!userId) {
      throw new UnauthorizedException({
        code: 'INVALID_TOKEN',
        message: 'Sessão inválida. Entre de novo.',
      });
    }

    let access: AccountAccess;
    try {
      access = await this.activeUsers.resolve(userId, (id) =>
        this.accountAccess(id),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `jwt: não deu para conferir se a conta ${userId} está ativa: ${reason.slice(0, 300)}`,
      );
      // 503, não 401: banco fora do ar não pode deslogar todo mundo, e sem a conferência o acesso não passa
      throw new ServiceUnavailableException({
        code: 'AUTH_CHECK_UNAVAILABLE',
        message:
          'Não deu para conferir a sua sessão agora. Tente de novo em instantes.',
      });
    }
    if (!access.active) throw accountDisabledException();
    if ((payload.iat ?? 0) < access.tokensValidFrom) {
      throw new UnauthorizedException({
        code: 'INVALID_TOKEN',
        message: 'Sua senha foi trocada. Entre de novo.',
      });
    }

    return { sub: userId, email: payload.email, role: payload.role };
  }

  private async accountAccess(userId: string): Promise<AccountAccess> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        isActive: true,
        // a troca de senha grava a hora do uso em expiresAt (AuthService.resetPassword)
        passwordResetTokens: {
          where: { used: true, expiresAt: { lte: new Date() } },
          orderBy: { expiresAt: 'desc' },
          take: 1,
          select: { expiresAt: true },
        },
      },
    });
    const passwordChangedAt = user?.passwordResetTokens?.[0]?.expiresAt;
    return {
      active: user?.isActive === true,
      tokensValidFrom: passwordChangedAt
        ? Math.floor(passwordChangedAt.getTime() / 1000)
        : 0,
    };
  }
}
