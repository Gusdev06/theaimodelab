import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  INestApplication,
  Logger,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AnalyticsService } from '../../analytics/analytics.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminAuditInterceptor } from '../admin-audit.interceptor';
import { AdminService } from '../admin.service';

@Controller('api/v1')
class RotasDeTeste {
  @Patch('admin/users/:id/credits')
  credito(@Param('id') _id: string, @Body() _body: unknown) {
    return { ok: true };
  }
  @Post('admin/stripe/recusa')
  recusa() {
    throw new ConflictException('não');
  }
  @Get('admin/users/:id')
  ler() {
    return { ok: true };
  }
  @Delete('users/me')
  sair() {
    return { ok: true };
  }
  @Post('generations/x')
  gerar() {
    return { ok: true };
  }
}

describe('trilha do admin (TKT-051)', () => {
  let app: INestApplication;
  const create = jest.fn(async (_args: any): Promise<unknown> => ({}));

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [RotasDeTeste],
      providers: [
        { provide: PrismaService, useValue: { analyticsEvent: { create } } },
        { provide: APP_INTERCEPTOR, useClass: AdminAuditInterceptor },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use((req: { user?: unknown }, _res: unknown, next: () => void) => {
      req.user = { sub: 'admin-1', role: 'ADMIN' };
      next();
    });
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => create.mockReset().mockResolvedValue({}));

  const gravado = async () => {
    for (let i = 0; i < 50 && !create.mock.calls.length; i++) await new Promise((r) => setTimeout(r, 10));
    return create.mock.calls[0]?.[0]?.data;
  };
  const espera = () => new Promise((r) => setTimeout(r, 60));

  it('grava quem, método, rota, alvo, status e ip; nunca o corpo, a query ou o token', async () => {
    await request(app.getHttpServer())
      .patch('/api/v1/admin/users/u-9/credits?segredo=abc')
      .set('Authorization', 'Bearer token-secreto')
      .send({ senha: 'corpo-secreto' })
      .expect(200);
    const data = await gravado();
    expect(data).toEqual({
      userId: 'admin-1',
      eventName: 'admin_audit',
      action: 'PATCH',
      payload: {
        method: 'PATCH',
        route: '/api/v1/admin/users/:id/credits',
        targetId: 'u-9',
        status: 200,
        ip: expect.any(String),
      },
    });
    expect(JSON.stringify(data)).not.toMatch(/secreto|abc/);
  });

  it('ação recusada grava o status da recusa', async () => {
    await request(app.getHttpServer()).post('/api/v1/admin/stripe/recusa').expect(409);
    expect((await gravado()).payload).toMatchObject({ status: 409, targetId: null });
  });

  it('DELETE da própria conta grava a pessoa como alvo', async () => {
    await request(app.getHttpServer()).delete('/api/v1/users/me').expect(200);
    expect(await gravado()).toMatchObject({ action: 'DELETE', payload: { targetId: 'admin-1' } });
  });

  it('leitura e rota de cliente não gravam', async () => {
    await request(app.getHttpServer()).get('/api/v1/admin/users/u-9').expect(200);
    await request(app.getHttpServer()).post('/api/v1/generations/x').expect(201);
    await espera();
    expect(create).not.toHaveBeenCalled();
  });

  it('banco fora do ar não derruba nem muda a ação', async () => {
    const erro = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    create.mockRejectedValueOnce(new Error('fora'));
    await request(app.getHttpServer()).patch('/api/v1/admin/users/u-9/credits').expect(200);
    await espera();
    expect(erro).toHaveBeenCalledWith(expect.stringContaining('trilha do admin não gravada'));
    erro.mockRestore();
  });

  it('a rota pública de eventos não grava com o nome da trilha', async () => {
    const service = new AnalyticsService({ analyticsEvent: { create } } as never);
    await expect(service.record({ eventName: 'admin_audit' }, null)).rejects.toThrow('reservado');
    expect(create).not.toHaveBeenCalled();
  });

  it('exclusão definitiva: o resumo financeiro sai por moeda, com o saldo e sem e-mail', async () => {
    const prisma = {
      payment: {
        groupBy: jest.fn(async () => [
          { currency: 'USD', status: 'COMPLETED', _count: { _all: 2 }, _sum: { amountCents: 3990 } },
        ]),
      },
      creditBalance: {
        findUnique: jest.fn(async () => ({ planCreditsRemaining: 100, bonusCreditsRemaining: 5 })),
      },
      analyticsEvent: {
        create: jest.fn(async (_args: any) => ({})),
      },
    };
    const service = new AdminService(prisma as never, {} as never, {} as never);
    await (service as any).recordFinancialSnapshot('u-9');
    expect(prisma.analyticsEvent.create.mock.calls[0][0].data).toEqual({
      eventName: 'admin_audit',
      action: 'user_delete_snapshot',
      payload: {
        targetId: 'u-9',
        payments: [{ currency: 'USD', status: 'COMPLETED', count: 2, totalCents: 3990 }],
        planCredits: 100,
        bonusCredits: 5,
      },
    });
  });
});
