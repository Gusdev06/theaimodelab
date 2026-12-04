import {
  applyDecorators,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { envFlagOn } from '../env-flag';
import { OptionalJwtAuthGuard } from './optional-jwt-auth.guard';

export const OPTIONAL_AUTH_FLAGS_KEY = 'optionalAuthFlags';

/**
 * Autenticação OPCIONAL só quando um dos interruptores (env = "on") está ligado. Desligados, o guard nem olha o
 * token: a rota pública segue igual a antes (sem conferir sessão nem consultar o banco). Ligado, se comporta como o
 * OptionalJwtAuthGuard: token válido de conta ativa preenche `request.user`; ausente, inválido, vencido ou de conta
 * desativada segue como anônimo, nunca 401.
 */
@Injectable()
export class OptionalJwtWhenFlagGuard extends OptionalJwtAuthGuard {
  constructor(private readonly reflector: Reflector) {
    super();
  }

  canActivate(context: ExecutionContext) {
    const flags =
      this.reflector.getAllAndOverride<string[]>(OPTIONAL_AUTH_FLAGS_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    if (!flags.some((flag) => envFlagOn(flag))) return true;
    return super.canActivate(context);
  }
}

/** Use junto com @Public(): lê o usuário (opcional) só quando algum destes envs está "on". */
export const OptionalAuthWhenFlag = (...flags: string[]) =>
  applyDecorators(
    SetMetadata(OPTIONAL_AUTH_FLAGS_KEY, flags),
    UseGuards(OptionalJwtWhenFlagGuard),
  );

/** O que o guard opcional deixa em `request.user` (ou nada, para anônimo). */
export type MaybeAuthenticatedRequest = {
  user?: { sub?: string; role?: string } | false | null;
};

export function viewerOf(req: MaybeAuthenticatedRequest | undefined): {
  userId: string | null;
  role: string | null;
} {
  const user = req?.user || null;
  const userId = typeof user?.sub === 'string' && user.sub ? user.sub : null;
  return { userId, role: userId ? (user?.role ?? null) : null };
}
