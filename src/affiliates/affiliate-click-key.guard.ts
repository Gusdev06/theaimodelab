import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';

export const AFFILIATE_CLICK_KEY_HEADER = 'x-affiliate-click-key';

/** Compara em tempo constante; pelo resumo, o tamanho da chave também não vaza. */
export function affiliateClickKeyMatches(
  received: unknown,
  expected: string | undefined,
): boolean {
  const key = (expected ?? '').trim();
  if (!key || typeof received !== 'string') return false;
  const digest = (value: string) =>
    createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(digest(received), digest(key));
}

/**
 * Só o servidor dos funis tem a chave (env AFFILIATE_CLICK_KEY). Sem chave configurada ou com chave errada a resposta é
 * a mesma 404 de rota inexistente, e ela sai antes da validação do corpo: de fora não dá para saber que a rota existe.
 */
@Injectable()
export class AffiliateClickKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    if (
      !affiliateClickKeyMatches(
        req.headers[AFFILIATE_CLICK_KEY_HEADER],
        process.env.AFFILIATE_CLICK_KEY,
      )
    ) {
      throw new NotFoundException(`Cannot ${req.method} ${req.originalUrl}`);
    }
    return true;
  }
}
