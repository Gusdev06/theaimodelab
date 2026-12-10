import { prismaLogLevels } from '../prisma-log-levels';

describe('log do Prisma', () => {
  it('padrão: sem SQL no log', () => {
    expect(prismaLogLevels({})).toEqual(['info', 'warn', 'error']);
    expect(prismaLogLevels({ PRISMA_LOG_QUERIES: 'off' })).not.toContain('query');
  });

  it('PRISMA_LOG_QUERIES=on liga o SQL', () => {
    expect(prismaLogLevels({ PRISMA_LOG_QUERIES: ' ON ' })).toEqual(['query', 'info', 'warn', 'error']);
  });
});
