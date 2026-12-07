import {
  Body,
  CallHandler,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  INestApplication,
  Injectable,
  Logger,
  NestInterceptor,
  HttpException,
  HttpStatus,
  Post,
  UseGuards,
  UseInterceptors,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { IsIn, IsString } from 'class-validator';
import { Observable } from 'rxjs';
import * as request from 'supertest';
import { GenerationRejectLogInterceptor, logUnseenGenerationRejects } from '../generation-reject-log.interceptor';

/**
 * TKT-514: no pipeline real do Nest, o log de recusa (por fora, como no controller de gerações) vê a recusa do pipe de
 * validação do DTO e a da trava de segurança (interceptor de dentro), e a resposta ao cliente não muda.
 */
class PedidoDto {
  @IsString()
  model: string;

  @IsIn(['image/jpeg', 'image/png'])
  mime_type: string;
}

@Injectable()
class TravaQueRecusa implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const body = context.switchToHttp().getRequest<{ body?: { model?: string } }>().body;
    if (body?.model === 'travado') throw new ForbiddenException({ code: 'CONSENT_REQUIRED', message: 'sem atestado' });
    return next.handle();
  }
}

/** guarda que recusa antes de qualquer interceptor (como o limite de pedidos por minuto) */
@Injectable()
class LimiteDePedidos implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const body = context.switchToHttp().getRequest<{ body?: { model?: string } }>().body;
    if (body?.model === 'limite') throw new HttpException('Too Many Requests', HttpStatus.TOO_MANY_REQUESTS);
    return true;
  }
}

@UseGuards(LimiteDePedidos)
@UseInterceptors(GenerationRejectLogInterceptor, TravaQueRecusa)
@Controller('api/v1/generations')
class GeracoesDeTeste {
  @Post('generate-image')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  gerar(@Body() dto: PedidoDto) {
    return { ok: true, model: dto.model };
  }
}

describe('GenerationRejectLogInterceptor no pipeline do Nest', () => {
  let app: INestApplication;
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ controllers: [GeracoesDeTeste] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.use(logUnseenGenerationRejects);
    await app.init();
  });

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => app.close());

  it('recusa do DTO (formato da foto) vira [GEN_REJECT] e o cliente recebe o mesmo 400', async () => {
    const res = await request(app.getHttpServer())
      .post('/api/v1/generations/generate-image')
      .send({ model: 'deepdeep', mime_type: 'image/webp' });
    expect(res.status).toBe(400);
    expect(res.body.message).toEqual(['mime_type must be one of the following values: image/jpeg, image/png']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(
      /^\[GEN_REJECT\] POST \/api\/v1\/generations\/generate-image user=- model=deepdeep bytes=\d+ status=400 code=Bad Request msg="mime_type must be one of/,
    );
  });

  it('recusa da trava de dentro também é vista', async () => {
    const res = await request(app.getHttpServer()).post('/api/v1/generations/generate-image').send({ model: 'travado', mime_type: 'image/png' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('CONSENT_REQUIRED');
    expect(warn.mock.calls[0][0]).toContain('model=travado bytes=');
    expect(warn.mock.calls[0][0]).toContain('status=403 code=CONSENT_REQUIRED msg="sem atestado"');
  });

  it('recusa da guarda (antes do interceptor) sai pelo middleware de fim de resposta, uma linha só', async () => {
    const res = await request(app.getHttpServer()).post('/api/v1/generations/generate-image').send({ model: 'limite', mime_type: 'image/png' });
    expect(res.status).toBe(429);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/^\[GEN_REJECT\] POST \/api\/v1\/generations\/generate-image user=- bytes=\d+ status=429 code=- msg="limite de pedidos por minuto"$/);
  });

  it('JSON quebrado no parser e rota inexistente dizem a causa certa', async () => {
    const quebrado = await request(app.getHttpServer())
      .post('/api/v1/generations/generate-image')
      .set('content-type', 'application/json')
      .send('{"model": "deepdeep", ');
    expect(quebrado.status).toBe(400);
    const sumida = await request(app.getHttpServer()).post('/api/v1/generations/rota-que-nao-existe').send({});
    expect(sumida.status).toBe(404);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toContain('status=400 code=- msg="corpo inválido (JSON quebrado ou tipo errado) antes da validação"');
    expect(warn.mock.calls[1][0]).toContain('status=404 code=- msg="rota de geração inexistente"');
  });

  it('recusa que o interceptor já logou não sai de novo pelo middleware', async () => {
    await request(app.getHttpServer()).post('/api/v1/generations/generate-image').send({ model: 'travado', mime_type: 'image/png' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('pedido aceito não loga', async () => {
    const res = await request(app.getHttpServer()).post('/api/v1/generations/generate-image').send({ model: 'deepdeep', mime_type: 'image/png' });
    expect(res.status).toBe(201);
    expect(warn).not.toHaveBeenCalled();
  });
});
