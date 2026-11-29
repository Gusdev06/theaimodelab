import { FreeGenerationType } from '@prisma/client';
import { CreditsService } from '../credits.service';

/**
 * Revisão do C4 (29/11): com FREE_GEN_CAPS=on, VEO_MAX e THEAIMODELAB_QUALITY não saem de graça no tipo deles. O
 * saldo não pode mostrar um brinde que a cliente não usa nem sumir com o que ela já tinha: ele aparece no substituto
 * (VEO_MAX → NB2) e a geração do substituto consome o saldo travado quando o dela acaba.
 */
describe('CreditsService · saldo de tipo travado pelo teto da grátis', () => {
  const ORIGINAL = process.env.FREE_GEN_CAPS;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.FREE_GEN_CAPS;
    else process.env.FREE_GEN_CAPS = ORIGINAL;
  });

  function make(rows: Record<string, number>) {
    const store = new Map<string, number>(Object.entries(rows));
    const generationUpdates: any[] = [];
    const tx = {
      $executeRaw: jest.fn(async (_strings: TemplateStringsArray, _userId: string, type: string) => {
        const current = store.get(type) ?? 0;
        if (current <= 0) return 0;
        store.set(type, current - 1);
        return 1;
      }),
      generation: { update: jest.fn(async (args: any) => generationUpdates.push(args)) },
    };
    const prisma = {
      userFreeGeneration: {
        findUnique: jest.fn(async ({ where }: any) => {
          const value = store.get(where.userId_type.type);
          return value === undefined ? null : { remaining: value };
        }),
        findMany: jest.fn(async () => [...store.entries()].map(([type, remaining]) => ({ type, remaining }))),
      },
      creditBalance: { findUnique: jest.fn(async () => null) },
      subscription: { findFirst: jest.fn(async () => null) },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };
    const service = new CreditsService(prisma as any, { calculateGenerationCost: jest.fn() } as any);
    return { service, store, generationUpdates };
  }

  it('flag desligada: saldo e consumo como hoje (VEO_MAX aparece e NB2 não usa o saldo dele)', async () => {
    delete process.env.FREE_GEN_CAPS;
    const { service, store } = make({ NB2: 0, VEO_MAX: 2 });
    const balance = await service.getBalance('u-1');
    expect(balance.freeGenerations.VEO_MAX).toBe(2);
    expect(balance.freeGenerations.NB2).toBe(0);
    await expect(service.hasFreeGeneration('u-1', FreeGenerationType.NB2)).resolves.toBe(false);
    await expect(service.consumeFreeGeneration('u-1', 'gen-1', FreeGenerationType.NB2)).rejects.toThrow();
    expect(store.get('VEO_MAX')).toBe(2);
  });

  it('flag ligada: o saldo mostra VEO_MAX somado no NB2 e o total não muda', async () => {
    process.env.FREE_GEN_CAPS = 'on';
    const { service } = make({ NB2: 2, VEO_MAX: 2 });
    const balance = await service.getBalance('u-1');
    expect(balance.freeGenerations.VEO_MAX).toBe(0);
    expect(balance.freeGenerations.NB2).toBe(4);
  });

  it('flag ligada: NB2 acabou, a geração consome o VEO_MAX e grava o tipo consumido (o estorno volta nele)', async () => {
    process.env.FREE_GEN_CAPS = 'on';
    const { service, store, generationUpdates } = make({ NB2: 0, VEO_MAX: 1 });
    await expect(service.hasFreeGeneration('u-1', FreeGenerationType.NB2)).resolves.toBe(true);
    await service.consumeFreeGeneration('u-1', 'gen-1', FreeGenerationType.NB2);
    expect(store.get('VEO_MAX')).toBe(0);
    expect(generationUpdates[0].data.usedFreeGenerationType).toBe(FreeGenerationType.VEO_MAX);
    await expect(service.hasFreeGeneration('u-1', FreeGenerationType.NB2)).resolves.toBe(false);
  });

  it('flag ligada: o próprio tipo vem primeiro', async () => {
    process.env.FREE_GEN_CAPS = 'on';
    const { service, store, generationUpdates } = make({ NB2: 1, VEO_MAX: 1 });
    await service.consumeFreeGeneration('u-1', 'gen-1', FreeGenerationType.NB2);
    expect(store.get('NB2')).toBe(0);
    expect(store.get('VEO_MAX')).toBe(1);
    expect(generationUpdates[0].data.usedFreeGenerationType).toBe(FreeGenerationType.NB2);
  });
});
