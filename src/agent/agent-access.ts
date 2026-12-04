import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { envFlagOn } from '../common/env-flag';
import type { AgentChatDto } from './dto/agent-chat.dto';

export const AGENT_CHAT_ADMIN_ONLY_ENV = 'AGENT_CHAT_ADMIN_ONLY';

/** AGENT_CHAT_ADMIN_ONLY=on: o agente de chat é ferramenta interna, só ADMIN usa. Desligado = como antes. */
export function agentChatForbiddenFor(
  role: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return envFlagOn(AGENT_CHAT_ADMIN_ONLY_ENV, env) && role !== 'ADMIN';
}

/**
 * Pedido de quem não é ADMIN, com o interruptor ligado: o modelo é sempre o padrão do servidor (o campo `model` do
 * cliente é ignorado) e o histórico leva só os turnos da própria pessoa (turno "model" vindo do cliente é descartado,
 * para ninguém escrever falas do assistente). ADMIN, ou interruptor desligado = o pedido como veio.
 */
export function agentChatInputFor(
  dto: AgentChatDto,
  role: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): AgentChatDto {
  if (!envFlagOn(AGENT_CHAT_ADMIN_ONLY_ENV, env) || role === 'ADMIN') return dto;
  const { model: _ignoredModel, history, ...rest } = dto;
  return {
    ...rest,
    ...(history
      ? { history: history.filter((turn) => turn.role === 'user') }
      : {}),
  };
}

/**
 * Corta antes dos interceptors (a trava de conteúdo do chat não chega a rodar para quem não pode usar). Roda depois do
 * JwtAuthGuard global, então `request.user` é o da sessão válida.
 */
@Injectable()
export class AgentChatAccessGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context
      .switchToHttp()
      .getRequest<{ user?: { role?: string } }>();
    if (agentChatForbiddenFor(request.user?.role)) {
      throw new ForbiddenException({
        code: 'AGENT_CHAT_ADMIN_ONLY',
        message: 'Recurso indisponível para esta conta.',
      });
    }
    return true;
  }
}
