import { Reflector } from '@nestjs/core';
import { DailyCap, DailyCapGuard } from '../daily-cap.guard';

class Rota {
  @DailyCap('teste', 3)
  usar(): void {}
  livre(): void {}
}

function redisFalso() {
  const contas = new Map<string, number>();
  const multi = () => {
    let chave = '';
    const fila = {
      incr: (key: string) => ((chave = key), fila),
      expire: () => fila,
      exec: async () => {
        contas.set(chave, (contas.get(chave) ?? 0) + 1);
        return [[null, contas.get(chave)], [null, 1]];
      },
    };
    return fila;
  };
  return { multi, contas };
}

const pedido = (user: object | undefined, handler = Rota.prototype.usar) =>
  ({ getHandler: () => handler, getClass: () => Rota, switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as never;

describe('DailyCapGuard', () => {
  it('libera até o teto, recusa com 429 depois, e cada conta tem o seu', async () => {
    const guard = new DailyCapGuard(new Reflector(), redisFalso() as never);
    const ana = pedido({ sub: 'ana' });
    for (let i = 0; i < 3; i++) await expect(guard.canActivate(ana)).resolves.toBe(true);
    await expect(guard.canActivate(ana)).rejects.toMatchObject({ status: 429, response: { code: 'DAILY_LIMIT_REACHED' } });
    await expect(guard.canActivate(pedido({ sub: 'bia' }))).resolves.toBe(true);
  });

  it('pedidos juntos não passam do teto', async () => {
    const guard = new DailyCapGuard(new Reflector(), redisFalso() as never);
    const todos = await Promise.allSettled(Array.from({ length: 20 }, () => guard.canActivate(pedido({ sub: 'ana' }))));
    expect(todos.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
  });

  it('não conta ADMIN nem rota sem teto', async () => {
    const redis = redisFalso();
    const guard = new DailyCapGuard(new Reflector(), redis as never);
    await guard.canActivate(pedido({ sub: 'dono', role: 'ADMIN' }));
    await guard.canActivate(pedido({ sub: 'ana' }, Rota.prototype.livre));
    expect(redis.contas.size).toBe(0);
  });

  it.each([
    ['com erro', async () => { throw new Error('fora do ar'); }],
    ['mudo', () => new Promise(() => undefined)],
  ])('Redis %s: libera', async (_nome, exec) => {
    const fila = { incr: () => fila, expire: () => fila, exec };
    const guard = new DailyCapGuard(new Reflector(), { multi: () => fila } as never);
    await expect(guard.canActivate(pedido({ sub: 'ana' }))).resolves.toBe(true);
  });
});
