import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { prismaLogLevels } from './prisma-log-levels';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({
      log: prismaLogLevels(),
      // O padrão do Prisma desfaz a transação em 5 s. Registrar um pagamento faz mais de dez idas a um banco em outra
      // região e já passa de 2 s num dia normal; numa oscilação estoura, e a venda paga fica sem os créditos.
      transactionOptions: { maxWait: 10_000, timeout: 30_000 },
    });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}