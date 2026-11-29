import { AdminService } from '../../admin/admin.service';
import {
  claimPerfectpaySaleForManualGrant,
  COCKPIT_ISCA_GRANT_SOURCE,
  PendingGrantsService,
  perfectpaySaleEventIdFor,
} from '../pending-grants.service';

/**
 * C3 (auditoria 29/11): webhook SOMA o bundle, reforço do cockpit grava ABSOLUTO. Dedupe por venda: a marca do
 * cockpit usa a mesma chave do webhook (perfectpay-sale-<código>).
 */

interface GrantRow {
  id: string;
  email: string;
  bundle: Record<string, number>;
  source: string;
  externalEventId: string | null;
  consumedByUserId: string | null;
  consumedAt: Date | null;
}

function memoryDb(user = { id: 'user-1', email: 'buyer@mail.com' }) {
  const grants: GrantRow[] = [];
  const freeGens = new Map<string, number>();
  let seq = 0;
  const matches = (row: GrantRow, where: any): boolean => {
    if (where?.OR) return where.OR.some((w: any) => matches(row, w));
    if (where?.id && row.id !== where.id) return false;
    if (typeof where?.externalEventId === 'string' && row.externalEventId !== where.externalEventId) return false;
    if (typeof where?.externalEventId === 'object' && where.externalEventId?.startsWith && !(row.externalEventId ?? '').startsWith(where.externalEventId.startsWith)) return false;
    if (where?.email && row.email !== where.email) return false;
    if ('consumedByUserId' in (where ?? {}) && row.consumedByUserId !== where.consumedByUserId) return false;
    return true;
  };
  const prisma: any = {
    user: {
      findUnique: jest.fn(async () => user),
      findFirst: jest.fn(async () => user),
    },
    pendingFreeGenerationGrant: {
      findUnique: jest.fn(async ({ where }: any) => grants.find((g) => g.externalEventId === where.externalEventId) ?? null),
      findMany: jest.fn(async ({ where }: any) => grants.filter((g) => matches(g, where))),
      create: jest.fn(async ({ data }: any) => {
        if (data.externalEventId && grants.some((g) => g.externalEventId === data.externalEventId)) {
          throw Object.assign(new Error('unique'), { code: 'P2002' });
        }
        const row: GrantRow = {
          id: `g${++seq}`,
          email: data.email,
          bundle: data.bundle ?? {},
          source: data.source,
          externalEventId: data.externalEventId ?? null,
          consumedByUserId: data.consumedByUserId ?? null,
          consumedAt: data.consumedAt ?? null,
        };
        grants.push(row);
        return row;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = grants.filter((g) => matches(g, where) && (where?.source === undefined || g.source === where.source));
        rows.forEach((g) => Object.assign(g, data));
        return { count: rows.length };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = grants.find((g) => g.id === where.id);
        if (!row) throw new Error('not found');
        Object.assign(row, data);
        return row;
      }),
    },
    userFreeGeneration: {
      findUnique: jest.fn(async ({ where }: any) => {
        const value = freeGens.get(`${where.userId_type.userId}:${where.userId_type.type}`);
        return value === undefined ? null : { remaining: value };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const key = `${where.userId_type.userId}:${where.userId_type.type}`;
        freeGens.set(key, (freeGens.get(key) ?? 0) - data.remaining.decrement);
      }),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const key = `${where.userId_type.userId}:${where.userId_type.type}`;
        const current = freeGens.get(key);
        if (current === undefined) freeGens.set(key, create.remaining);
        else if (typeof update.remaining === 'number') freeGens.set(key, update.remaining);
        else freeGens.set(key, current + update.remaining.increment);
      }),
    },
  };
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  return { prisma, grants, freeGens };
}

const config = (on: boolean) => ({ get: (key: string) => (key === 'PP_BUNDLE_SALE_DEDUPE' && on ? 'on' : undefined) });
const admin = (prisma: any, on: boolean) => new AdminService(prisma, {} as any, {} as any, config(on) as any);
const BUNDLE = { NB2: 2, VEO_FAST: 2 };

describe('C3 · dedupe por venda entre o webhook (soma) e o reforço do cockpit (absoluto)', () => {
  it('chave igual à do webhook, com ou sem prefixo', () => {
    expect(perfectpaySaleEventIdFor('PPSALE1')).toBe('perfectpay-sale-PPSALE1');
    expect(perfectpaySaleEventIdFor('perfectpay-PPSALE1')).toBe('perfectpay-sale-PPSALE1');
    expect(perfectpaySaleEventIdFor('perfectpay-sale-PPSALE1')).toBe('perfectpay-sale-PPSALE1');
  });

  it('flag desligada: o PATCH grava absoluto e ignora sale_code (igual hoje)', async () => {
    const { prisma, grants, freeGens } = memoryDb();
    const claim = await admin(prisma, false).adjustFreeGenerations('user-1', 'NB2' as any, 2, 'PPSALE1');
    expect(claim).toBe('apply');
    expect(grants).toHaveLength(0);
    expect(freeGens.get('user-1:NB2')).toBe(2);
  });

  it('cockpit primeiro, webhook da MESMA venda depois: fica 2 por tipo, não 4', async () => {
    const { prisma, freeGens } = memoryDb();
    const service = admin(prisma, true);
    for (const type of Object.keys(BUNDLE)) {
      expect(await service.adjustFreeGenerations('user-1', type as any, 2, 'PPSALE1')).toBe('apply');
    }
    const grantsService = new PendingGrantsService(prisma);
    const result = await grantsService.createPending({
      email: 'buyer@mail.com',
      bundle: BUNDLE,
      source: 'perfectpay',
      externalEventId: 'perfectpay-sale-PPSALE1',
    });
    expect(result.created).toBe(false);
    expect(freeGens.get('user-1:NB2')).toBe(2);
    expect(freeGens.get('user-1:VEO_FAST')).toBe(2);
  });

  it('webhook primeiro: o cockpit da mesma venda não recarrega o que a cliente já usou', async () => {
    const { prisma, freeGens } = memoryDb();
    await new PendingGrantsService(prisma).createPending({
      email: 'buyer@mail.com',
      bundle: BUNDLE,
      source: 'perfectpay',
      externalEventId: 'perfectpay-sale-PPSALE1',
    });
    expect(freeGens.get('user-1:NB2')).toBe(2);
    freeGens.set('user-1:NB2', 0); // usou as 2
    const claim = await admin(prisma, true).adjustFreeGenerations('user-1', 'NB2' as any, 2, 'PPSALE1');
    expect(claim).toBe('already_delivered');
    expect(freeGens.get('user-1:NB2')).toBe(0);
  });

  it('quem comprou 2 vezes recebe os 2 bundles (vendas diferentes)', async () => {
    const { prisma, freeGens } = memoryDb();
    expect(await admin(prisma, true).adjustFreeGenerations('user-1', 'NB2' as any, 2, 'PPSALE1')).toBe('apply');
    const second = await new PendingGrantsService(prisma).createPending({
      email: 'buyer@mail.com',
      bundle: BUNDLE,
      source: 'perfectpay',
      externalEventId: 'perfectpay-sale-PPSALE2',
    });
    expect(second.created).toBe(true);
    expect(freeGens.get('user-1:NB2')).toBe(4);
  });

  it('venda guardada pelo webhook e ainda não aplicada: o cockpit não grava (o login aplica)', async () => {
    const { prisma, grants } = memoryDb();
    grants.push({
      id: 'gx', email: 'outro@mail.com', bundle: BUNDLE, source: 'perfectpay',
      externalEventId: 'perfectpay-sale-PPSALE3', consumedByUserId: null, consumedAt: null,
    });
    const claim = await claimPerfectpaySaleForManualGrant(prisma, { userId: 'user-1', email: 'buyer@mail.com', saleCode: 'PPSALE3' });
    expect(claim).toBe('pending_in_api');
  });

  it('revisão: cockpit primeiro e venda reembolsada depois: o reembolso retira o que o cockpit gravou', async () => {
    const { prisma, grants, freeGens } = memoryDb();
    freeGens.set('user-1:NB2', 1); // já tinha 1 de outra origem: o PATCH absoluto só acrescenta 1
    const service = admin(prisma, true);
    for (const type of Object.keys(BUNDLE)) {
      expect(await service.adjustFreeGenerations('user-1', type as any, 2, 'PPSALE5')).toBe('apply');
    }
    expect(grants[0].bundle).toEqual({ NB2: 1, VEO_FAST: 2 });
    expect(grants[0].consumedByUserId).toBe('user-1');
    const result = await new PendingGrantsService(prisma).revokeForRefund('perfectpay-sale-PPSALE5', 'refunded');
    expect(result.removed).toEqual({ NB2: 1, VEO_FAST: 2 });
    expect(freeGens.get('user-1:NB2')).toBe(1);
    expect(freeGens.get('user-1:VEO_FAST')).toBe(0);
  });

  it('revisão: venda já reembolsada: o cockpit recebe "refunded" (sem 500) e não grava', async () => {
    const { prisma, grants, freeGens } = memoryDb();
    grants.push({
      id: 'gr', email: 'buyer@mail.com', bundle: {}, source: 'perfectpay:refunded',
      externalEventId: 'perfectpay-sale-PPSALE6', consumedByUserId: 'user-1', consumedAt: new Date(),
    });
    await expect(
      claimPerfectpaySaleForManualGrant(prisma, { userId: 'user-1', email: 'buyer@mail.com', saleCode: 'PPSALE6' }),
    ).resolves.toBe('refunded');
    expect(await admin(prisma, true).adjustFreeGenerations('user-1', 'NB2' as any, 2, 'PPSALE6')).toBe('refunded');
    expect(freeGens.get('user-1:NB2')).toBeUndefined();
    expect(grants).toHaveLength(1);
  });

  it('revisão: P2002 de novo na 2ª tentativa não vira 500', async () => {
    const { prisma } = memoryDb();
    prisma.pendingFreeGenerationGrant.findMany = jest.fn(async () => []);
    prisma.pendingFreeGenerationGrant.create = jest.fn(async () => {
      throw Object.assign(new Error('unique'), { code: 'P2002' });
    });
    await expect(
      claimPerfectpaySaleForManualGrant(prisma, { userId: 'user-1', email: 'buyer@mail.com', saleCode: 'PPSALE7' }),
    ).resolves.toBe('pending_in_api');
    expect(prisma.pendingFreeGenerationGrant.create).toHaveBeenCalledTimes(2);
  });

  it('revisão: webhook depois do cockpit manda o e-mail de acesso uma vez só', async () => {
    const { prisma } = memoryDb();
    expect(await admin(prisma, true).adjustFreeGenerations('user-1', 'NB2' as any, 2, 'PPSALE8')).toBe('apply');
    const grantsService = new PendingGrantsService(prisma);
    expect(await grantsService.takeCockpitAccessEmail('perfectpay-sale-PPSALE8')).toBe(true);
    expect(await grantsService.takeCockpitAccessEmail('perfectpay-sale-PPSALE8')).toBe(false);
    expect(await grantsService.takeCockpitAccessEmail('perfectpay-sale-OUTRA')).toBe(false);
    // a marca com e-mail enviado continua sendo do cockpit: o próximo tipo do reforço segue gravando
    expect(await admin(prisma, true).adjustFreeGenerations('user-1', 'VEO_FAST' as any, 2, 'PPSALE8')).toBe('apply');
  });

  it('a marca do cockpit é vazia e já consumida (não vira bundle no cadastro)', async () => {
    const { prisma, grants } = memoryDb();
    await claimPerfectpaySaleForManualGrant(prisma, { userId: 'user-1', email: 'Buyer@Mail.com', saleCode: 'PPSALE4' });
    expect(grants[0]).toEqual(
      expect.objectContaining({ bundle: {}, source: COCKPIT_ISCA_GRANT_SOURCE, consumedByUserId: 'user-1', email: 'buyer@mail.com' }),
    );
  });
});
