import { CaktoApiService } from '../cakto-api.service';

const respostas = (cancelStatus: number) =>
  jest.fn(async (url: string) =>
    url.endsWith('/token/')
      ? new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 })
      : new Response('{}', { status: cancelStatus }),
  );

describe('CaktoApiService.cancelSubscription', () => {
  const fetchOriginal = global.fetch;
  let service: CaktoApiService;

  beforeEach(() => {
    service = new CaktoApiService({ get: () => 'x' } as never);
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    global.fetch = fetchOriginal;
  });

  it('cancelada de verdade = "cancelled"', async () => {
    global.fetch = respostas(200) as never;
    await expect(service.cancelSubscription('cakto-sub-abc')).resolves.toBe('cancelled');
  });

  it('404 = "not_found" com aviso, nunca "cancelled"', async () => {
    global.fetch = respostas(404) as never;
    await expect(service.cancelSubscription('cakto-sub-abc')).resolves.toBe('not_found');
    expect((service as any).logger.warn).toHaveBeenCalledWith(expect.stringContaining('não encontrada'));
    expect((service as any).logger.log).not.toHaveBeenCalled();
  });

  it('outro erro continua lançando', async () => {
    global.fetch = respostas(500) as never;
    await expect(service.cancelSubscription('cakto-sub-abc')).rejects.toThrow('HTTP 500');
  });
});
