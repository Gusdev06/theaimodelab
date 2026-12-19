import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Logger, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type Redis from 'ioredis';
import { UNLIMITED_REDIS } from '../../unlimited/unlimited.constants';

const DAILY_CAP = 'dailyCap';
const KEY_TTL_SECONDS = 26 * 60 * 60;
const REDIS_WAIT_MS = 500;

interface DailyCapOptions {
  /** rotas com o mesmo nome dividem o mesmo contador */
  name: string;
  limit: number;
}

/** Teto de pedidos por conta e por dia (UTC) numa rota que chama IA paga sem cobrar crédito. Usar com o DailyCapGuard. */
export const DailyCap = (name: string, limit: number) => SetMetadata(DAILY_CAP, { name, limit } satisfies DailyCapOptions);

@Injectable()
export class DailyCapGuard implements CanActivate {
  private readonly logger = new Logger(DailyCapGuard.name);

  constructor(
    private readonly reflector: Reflector,
    @Inject(UNLIMITED_REDIS) private readonly redis: Redis,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const cap = this.reflector.getAllAndOverride<DailyCapOptions | undefined>(DAILY_CAP, [context.getHandler(), context.getClass()]);
    const user = context.switchToHttp().getRequest<{ user?: { sub?: string; role?: string } }>().user;
    if (!cap || !user?.sub || user.role === 'ADMIN') return true;

    const used = await this.countUse(`daily-cap:${cap.name}:${user.sub}:${new Date().toISOString().slice(0, 10)}`);
    if (used === null || used <= cap.limit) return true;
    if (used === cap.limit + 1) this.logger.warn(`teto diário de ${cap.name} (${cap.limit}) atingido pela conta ${user.sub}`);
    throw new HttpException(
      { statusCode: HttpStatus.TOO_MANY_REQUESTS, code: 'DAILY_LIMIT_REACHED', message: 'Você chegou ao limite de hoje deste recurso. Ele volta amanhã.' },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /** null = contador fora do ar: libera, porque o teto é freio de abuso e não pode parar quem está usando. */
  private async countUse(key: string): Promise<number | null> {
    let timer: NodeJS.Timeout | undefined;
    const giveUp = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), REDIS_WAIT_MS);
    });
    const count = this.redis
      .multi()
      .incr(key)
      .expire(key, KEY_TTL_SECONDS)
      .exec()
      .then((replies) => {
        const value = replies?.[0]?.[1];
        return typeof value === 'number' ? value : null;
      })
      .catch(() => null);
    try {
      return await Promise.race([count, giveUp]);
    } finally {
      clearTimeout(timer);
    }
  }
}
