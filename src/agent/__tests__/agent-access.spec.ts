import { ForbiddenException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import {
  AgentChatAccessGuard,
  agentChatForbiddenFor,
  agentChatInputFor,
} from '../agent-access';
import type { AgentChatDto } from '../dto/agent-chat.dto';

const contextFor = (user?: { role?: string }) =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  }) as unknown as ExecutionContext;

const dto = (): AgentChatDto => ({
  message: 'oi',
  model: 'modelo-escolhido-pelo-cliente',
  history: [
    { role: 'user', text: 'primeiro pedido' },
    { role: 'model', text: 'fala inventada do assistente' },
    { role: 'user', text: 'segundo pedido' },
  ],
});

describe('AGENT_CHAT_ADMIN_ONLY', () => {
  const saved = process.env.AGENT_CHAT_ADMIN_ONLY;
  afterEach(() => {
    if (saved === undefined) delete process.env.AGENT_CHAT_ADMIN_ONLY;
    else process.env.AGENT_CHAT_ADMIN_ONLY = saved;
  });

  it('desligado: todo mundo passa e o pedido segue como veio', () => {
    delete process.env.AGENT_CHAT_ADMIN_ONLY;
    const guard = new AgentChatAccessGuard();
    expect(guard.canActivate(contextFor({ role: 'USER' }))).toBe(true);
    const input = dto();
    expect(agentChatInputFor(input, 'USER')).toBe(input);
    expect(agentChatForbiddenFor('USER', { AGENT_CHAT_ADMIN_ONLY: 'yes' })).toBe(false);
  });

  it('ligado: 403 para quem não é ADMIN, ADMIN passa', () => {
    process.env.AGENT_CHAT_ADMIN_ONLY = 'on';
    const guard = new AgentChatAccessGuard();
    expect(() => guard.canActivate(contextFor({ role: 'USER' }))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(contextFor(undefined))).toThrow(ForbiddenException);
    expect(guard.canActivate(contextFor({ role: 'ADMIN' }))).toBe(true);
  });

  it('ligado + não admin: ignora o model do cliente e descarta turnos "model" do histórico', () => {
    const input = dto();
    const out = agentChatInputFor(input, 'USER', { AGENT_CHAT_ADMIN_ONLY: 'on' });
    expect(out).not.toHaveProperty('model');
    expect(out.history).toEqual([
      { role: 'user', text: 'primeiro pedido' },
      { role: 'user', text: 'segundo pedido' },
    ]);
    expect(out.message).toBe('oi');
    // a entrada não muda
    expect(input.history).toHaveLength(3);
    expect(input.model).toBe('modelo-escolhido-pelo-cliente');
  });

  it('ligado + ADMIN: o pedido segue como veio', () => {
    const input = dto();
    expect(agentChatInputFor(input, 'ADMIN', { AGENT_CHAT_ADMIN_ONLY: 'on' })).toBe(input);
  });
});
