import { PaymentsService } from '../payments.service';

// TKT-461: CAPI_ENRICH=on manda no Subscribe o fbp/fbc mais novos que a API já tem da pessoa.

const pessoa = { id: 'u1', email: 'u1@exemplo.com', fbp: 'fb.1.1.velho', fbc: null as string | null };

function servico(findFirst: jest.Mock) {
  const service = new PaymentsService({ analyticsEvent: { findFirst } } as any, {} as any, {} as any, {} as any, {} as any);
  jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  return (user: typeof pessoa) => (service as any).withRecentMetaIds(user) as Promise<typeof pessoa>;
}

describe('fbp/fbc recentes no Subscribe', () => {
  const antes = process.env.CAPI_ENRICH;
  afterEach(() => {
    if (antes === undefined) delete process.env.CAPI_ENRICH;
    else process.env.CAPI_ENRICH = antes;
  });

  it('desligada (padrão): os do cadastro, sem consulta', async () => {
    delete process.env.CAPI_ENRICH;
    const findFirst = jest.fn();
    await expect(servico(findFirst)(pessoa)).resolves.toBe(pessoa);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('ligada: usa os do último evento da própria pessoa', async () => {
    process.env.CAPI_ENRICH = 'on';
    const findFirst = jest.fn(async (_args: any) => ({ payload: { fbp: 'fb.1.2.novo', fbc: 'fb.1.2.clique' } }));
    await expect(servico(findFirst)(pessoa)).resolves.toEqual({ ...pessoa, fbp: 'fb.1.2.novo', fbc: 'fb.1.2.clique' });
    expect(findFirst.mock.calls[0][0].where.userId).toBe('u1');
  });

  it('ligada, sem registro ou com o banco falhando: seguem os do cadastro', async () => {
    process.env.CAPI_ENRICH = 'on';
    await expect(servico(jest.fn(async () => null))(pessoa)).resolves.toEqual(pessoa);
    await expect(servico(jest.fn(async () => Promise.reject(new Error('fora'))))(pessoa)).resolves.toBe(pessoa);
  });
});
