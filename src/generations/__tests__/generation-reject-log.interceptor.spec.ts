import { BadRequestException, ExecutionContext, ForbiddenException, Logger } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import {
  GenerationRejectLogInterceptor,
  describeRejection,
} from '../generation-reject-log.interceptor';

/** TKT-514: recusa de pedido de geração antes de virar linha no banco deixa uma linha [GEN_REJECT] no log. */
describe('GenerationRejectLogInterceptor', () => {
  const base64 = 'A'.repeat(5000);
  const request = {
    method: 'POST',
    originalUrl: '/api/v1/generations/generate-image?x=1',
    headers: { 'content-length': '6800000' },
    user: { sub: 'user-123' },
    body: {
      prompt: 'segredo da cliente que nunca vai para o log',
      model: 'deepdeep',
      resolution: 'RES_2K',
      images: [{ base64, mime_type: 'image/webp' }],
      consent_confirmed: true,
    },
  };

  const contextOf = (req: unknown): ExecutionContext =>
    ({ getType: () => 'http', switchToHttp: () => ({ getRequest: () => req }) }) as unknown as ExecutionContext;

  afterEach(() => jest.restoreAllMocks());

  it('descreve a recusa sem prompt nem imagem: rota, cliente, modelo, tamanho, status, código e motivo', () => {
    const error = new BadRequestException({
      statusCode: 400,
      message: ['images.0.mime_type must be one of the following values: image/jpeg, image/png'],
      error: 'Bad Request',
    });
    const { line, status } = describeRejection(request, error);
    expect(status).toBe(400);
    expect(line).toBe(
      '[GEN_REJECT] POST /api/v1/generations/generate-image user=user-123 model=deepdeep resolution=RES_2K images=1 consent=true bytes=6800000 status=400 code=Bad Request msg="images.0.mime_type must be one of the following values: image/jpeg, image/png"',
    );
    expect(line).not.toContain('segredo');
    expect(line).not.toContain(base64.slice(0, 50));
  });

  it('usa o código estável da API quando existe e corta mensagem longa', () => {
    const error = new BadRequestException({ code: 'DEEPDEEP_IMAGE_REQUIRED', message: 'x'.repeat(500) });
    const { line } = describeRejection({ method: 'POST', url: '/api/v1/generations/generate-image', body: { model: 'deepdeep', images: [] } }, error);
    expect(line).toContain('user=- model=deepdeep images=0 status=400 code=DEEPDEEP_IMAGE_REQUIRED');
    expect(line).toContain(`msg="${'x'.repeat(200)}…"`);
  });

  it('erro que não é HTTP vira status 500 e loga como erro; o erro original segue para o cliente', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const boom = new Error('redis caiu');
    const interceptor = new GenerationRejectLogInterceptor();
    await expect(lastValueFrom(interceptor.intercept(contextOf(request), { handle: () => throwError(() => boom) }))).rejects.toBe(boom);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('status=500 code=UNHANDLED msg="redis caiu"'));
    expect(warn).not.toHaveBeenCalled();
  });

  it('recusa 4xx loga como aviso e devolve a MESMA exceção', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const refusal = new ForbiddenException({ code: 'CONSENT_REQUIRED', message: 'precisa do atestado' });
    const interceptor = new GenerationRejectLogInterceptor();
    await expect(lastValueFrom(interceptor.intercept(contextOf(request), { handle: () => throwError(() => refusal) }))).rejects.toBe(refusal);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('status=403 code=CONSENT_REQUIRED msg="precisa do atestado"'));
  });

  it('sucesso e GET não logam nada', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const interceptor = new GenerationRejectLogInterceptor();
    await expect(lastValueFrom(interceptor.intercept(contextOf(request), { handle: () => of({ id: 'g1' }) }))).resolves.toEqual({ id: 'g1' });
    const failure = new BadRequestException('x');
    await expect(
      lastValueFrom(interceptor.intercept(contextOf({ ...request, method: 'GET' }), { handle: () => throwError(() => failure) })),
    ).rejects.toBe(failure);
    expect(warn).not.toHaveBeenCalled();
  });
});
