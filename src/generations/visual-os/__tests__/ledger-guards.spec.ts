/**
 * R49 · E-03 · razão de créditos sob concorrência (TKT-733), atrás de VOS_LEDGER_GUARDS e VOS_REFUND_SWEEP.
 *
 * Classes REAIS (CreditsService, StuckGenerationsService, GenerationProcessor) sobre um banco em memória que imita
 * credit_balances / credit_transactions / generations: o `SELECT ... FOR UPDATE` trava a linha do usuário até o fim da
 * transação (READ COMMITTED) e a leitura do razão não trava. A ordem intercalada das operações é forçada no mock.
 * Casos portados do laboratório (L2.2, L2.3, L3.5) e vizinhos. Cada caso roda com a chave off (o defeito de hoje,
 * documentado) e com a chave on (consertado).
 */
import type { Job } from 'bullmq';
import { Logger } from '@nestjs/common';
import { GenerationStatus } from '@prisma/client';
import { CreditsService } from '../../../credits/credits.service';
import { StuckGenerationsService } from '../../../cron/stuck-generations.service';
import { GenerationProcessor } from '../../queue/generation.processor';
import { GenerationJobName } from '../../queue/generation-queue.constants';
import { ledgerGuardsOn, refundSweepMode } from '../ledger-guards';
import { runRefundSweep } from '../ledger-reconcile';

const USER = 'user-e03';
const GEN = 'gen-e03';
const DEBIT = 2400;

type Balance = {
  plan_credits_remaining: number;
  bonus_credits_remaining: number;
  plan_credits_used: number;
};
type Row = Record<string, any>;
type Flags = Record<string, string>;

const BALANCE_COLUMNS: Record<string, keyof Balance> = {
  planCreditsRemaining: 'plan_credits_remaining',
  bonusCreditsRemaining: 'bonus_credits_remaining',
  planCreditsUsed: 'plan_credits_used',
};

const statusMatches = (status: string, filter: any): boolean => {
  if (filter === undefined) return true;
  if (typeof filter === 'string') return status === filter;
  if (filter && Array.isArray(filter.in)) return filter.in.includes(status);
  return true;
};

type TxState = {
  releases: Array<() => void>;
  held: Set<string>;
  /** Como o ROLLBACK: o que desfaz cada escrita desta transação, na ordem inversa, se a função lançar. */
  undo: Array<() => void>;
};

class FakeDb {
  balances = new Map<string, Balance>();
  ledger: Row[] = [];
  generations = new Map<string, Row>();
  outputs: Row[] = [];
  /** Chamado depois de a leitura do razão ser tirada e antes de devolvê-la: força a intercalação. */
  ledgerReadHook: (() => Promise<void>) | null = null;
  /** Roda UMA vez, logo depois da próxima leitura de status de uma geração (o "já terminou?" de quem encerra). */
  afterStatusRead: (() => Promise<void>) | null = null;
  /** A próxima leitura do saldo (o SELECT ... FOR UPDATE) cai, como uma queda de conexão. */
  failNextBalanceRead = false;
  private held = new Map<string, Promise<void>>();
  private seq = 0;

  private async lock(userId: string): Promise<() => void> {
    while (this.held.has(userId)) await this.held.get(userId);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    this.held.set(userId, gate);
    return () => {
      this.held.delete(userId);
      release();
    };
  }

  private applyBalance(
    userId: string,
    data: Record<string, any>,
    tx: TxState | null,
  ): number {
    const balance = this.balances.get(userId);
    if (!balance) return 0;
    const before = { ...balance };
    tx?.undo.push(() => Object.assign(balance, before));
    for (const [key, value] of Object.entries(data)) {
      const column = BALANCE_COLUMNS[key];
      if (!column) continue;
      if (typeof value === 'number') balance[column] = value;
      else if (value && typeof value === 'object') {
        if (typeof value.increment === 'number')
          balance[column] += value.increment;
        if (typeof value.decrement === 'number')
          balance[column] -= value.decrement;
      }
    }
    return 1;
  }

  private copyGeneration(row: Row | undefined): Row | null {
    if (!row) return null;
    return { ...row, user: { isActive: true } };
  }

  private applyGeneration(
    row: Row,
    data: Record<string, any>,
    tx: TxState | null,
  ): void {
    const before = { ...row };
    tx?.undo.push(() => {
      for (const key of Object.keys(row)) delete row[key];
      Object.assign(row, before);
    });
    for (const [key, value] of Object.entries(data)) row[key] = value;
    row.updatedAt = new Date();
  }

  client(tx: TxState | null = null): any {
    // como o PrismaPromise: fora de transação a consulta só roda quando alguém faz then/await (o $transaction([...])
    // do completeGeneration depende disso)
    const lazy = <T>(run: () => Promise<T>): PromiseLike<T> => {
      let started: Promise<T> | null = null;
      return {
        then: (onFulfilled?: any, onRejected?: any) =>
          (started ??= run()).then(onFulfilled, onRejected),
      };
    };
    const deferred =
      <A, T>(fn: (args: A) => Promise<T>) =>
      (args: A) =>
        tx ? fn(args) : lazy(() => fn(args));
    const rowLock = async (userId: string): Promise<() => void> => {
      if (!tx) return this.lock(userId);
      if (!tx.held.has(userId)) {
        tx.releases.push(await this.lock(userId));
        tx.held.add(userId);
      }
      return () => undefined;
    };
    const writeBalance = async (
      userId: string,
      data: Record<string, any>,
    ): Promise<number> => {
      const release = await rowLock(userId);
      try {
        return this.applyBalance(userId, data, tx);
      } finally {
        release();
      }
    };
    return {
      $transaction: async (arg: any) => {
        if (Array.isArray(arg)) return Promise.all(arg);
        const own: TxState = {
          releases: [],
          held: new Set<string>(),
          undo: [],
        };
        try {
          return await arg(this.client(own));
        } catch (error) {
          own.undo.reverse().forEach((revert) => revert());
          throw error;
        } finally {
          own.releases.forEach((release) => release());
        }
      },
      $queryRawUnsafe: async (sql: string, userId: string) => {
        if (this.failNextBalanceRead) {
          this.failNextBalanceRead = false;
          throw new Error('Connection terminated unexpectedly');
        }
        if (/FOR UPDATE/.test(sql) && tx) await rowLock(userId);
        const balance = this.balances.get(userId);
        return balance ? [{ user_id: userId, ...balance }] : [];
      },
      creditBalance: {
        update: async ({ where, data }: any) => {
          await writeBalance(where.userId, data);
          return { userId: where.userId };
        },
        updateMany: async ({ where, data }: any) => ({
          count: await writeBalance(where.userId, data),
        }),
      },
      creditTransaction: {
        findMany: async ({ where }: any) => {
          const generationIds: string[] | null =
            where.generationId && typeof where.generationId === 'object'
              ? where.generationId.in
              : null;
          const snapshot = this.ledger
            .filter((row) =>
              generationIds
                ? generationIds.includes(row.generationId)
                : where.generationId === undefined ||
                  row.generationId === where.generationId,
            )
            .filter((row) => statusMatches(row.type, where.type))
            .map((row) => ({ ...row }));
          if (this.ledgerReadHook) await this.ledgerReadHook();
          return snapshot;
        },
        create: async ({ data }: any) => {
          const row = {
            id: `tx-${++this.seq}`,
            createdAt: new Date(),
            source: 'plan',
            ...data,
          };
          this.ledger.push(row);
          tx?.undo.push(() => this.ledger.splice(this.ledger.indexOf(row), 1));
          return row;
        },
      },
      generation: {
        findUnique: async ({ where, select }: any) => {
          const copy = this.copyGeneration(this.generations.get(where.id));
          if (select?.status && this.afterStatusRead) {
            const hook = this.afterStatusRead;
            this.afterStatusRead = null;
            await hook();
          }
          return copy;
        },
        findMany: async ({ where, orderBy, cursor, skip, take }: any) =>
          paginate(
            [...this.generations.values()]
              .filter((row) => statusMatches(row.status, where.status))
              .filter(
                (row) =>
                  where.usedFreeGeneration === undefined ||
                  row.usedFreeGeneration === where.usedFreeGeneration,
              )
              .filter(
                (row) =>
                  !where.creditsConsumed?.gt ||
                  row.creditsConsumed > where.creditsConsumed.gt,
              )
              .filter(
                (row) =>
                  !where.createdAt?.gte || row.createdAt >= where.createdAt.gte,
              )
              .filter(
                (row) =>
                  !where.updatedAt?.lt || row.updatedAt < where.updatedAt.lt,
              )
              .filter(
                (row) =>
                  !where.creditTransactions?.some ||
                  this.ledger.some(
                    (entry) =>
                      entry.generationId === row.id &&
                      entry.type === where.creditTransactions.some.type,
                  ),
              ),
            { orderBy, cursor, skip, take },
          ).map((row) => this.copyGeneration(row)),
        update: deferred(async ({ where, data }: any) => {
          const row = this.generations.get(where.id);
          if (!row) throw new Error('Record to update not found.');
          this.applyGeneration(row, data, tx);
          return this.copyGeneration(row);
        }),
        updateMany: deferred(async ({ where, data }: any) => {
          const row = this.generations.get(where.id);
          if (!row) return { count: 0 };
          if (!statusMatches(row.status, where.status)) return { count: 0 };
          this.applyGeneration(row, data, tx);
          return { count: 1 };
        }),
      },
      generationOutput: {
        createMany: deferred(async ({ data }: any) => {
          this.outputs.push(...data);
          tx?.undo.push(() =>
            this.outputs.splice(this.outputs.length - data.length, data.length),
          );
          return { count: data.length };
        }),
      },
      userFreeGeneration: { upsert: async () => ({}) },
      subscription: { findFirst: async () => null },
    };
  }

  refundsOf(generationId = GEN): Row[] {
    return this.ledger.filter(
      (row) =>
        row.generationId === generationId && row.type === 'GENERATION_REFUND',
    );
  }
  refunded(generationId = GEN): number {
    return this.refundsOf(generationId).reduce(
      (total, row) => total + Math.abs(row.amount),
      0,
    );
  }
  totalBalance(userId = USER): number {
    const balance = this.balances.get(userId)!;
    return balance.plan_credits_remaining + balance.bonus_credits_remaining;
  }
}

/** orderBy (objeto ou lista), cursor por id, skip e take, na semântica do Prisma. */
function paginate(
  rows: Row[],
  page: {
    orderBy?: any;
    cursor?: { id: string };
    skip?: number;
    take?: number;
  },
): Row[] {
  const order: Array<Record<string, 'asc' | 'desc'>> = page.orderBy
    ? Array.isArray(page.orderBy)
      ? page.orderBy
      : [page.orderBy]
    : [];
  const sorted = [...rows].sort((left, right) => {
    for (const clause of order) {
      const [field, direction] = Object.entries(clause)[0];
      const a =
        left[field] instanceof Date ? left[field].getTime() : left[field];
      const b =
        right[field] instanceof Date ? right[field].getTime() : right[field];
      if (a < b) return direction === 'asc' ? -1 : 1;
      if (a > b) return direction === 'asc' ? 1 : -1;
    }
    return 0;
  });
  let start = 0;
  if (page.cursor) {
    start = sorted.findIndex((row) => row.id === page.cursor!.id);
    if (start < 0) return [];
  }
  start += page.skip ?? 0;
  return sorted.slice(
    start,
    page.take === undefined ? undefined : start + page.take,
  );
}

/** n leituras do razão chegam antes de qualquer uma seguir (a pior intercalação); com a trava, a 2ª nem chega. */
function forceInterleaving(db: FakeDb, readers: number): () => number {
  let arrived = 0;
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const safety = setTimeout(() => open(), 200);
  db.ledgerReadHook = async () => {
    arrived += 1;
    if (arrived >= readers) {
      clearTimeout(safety);
      open();
    }
    await gate;
  };
  return () => arrived;
}

const configOf = (flags: Flags) => ({
  get: jest.fn((key: string, fallback?: string) =>
    key in flags ? flags[key] : fallback,
  ),
});

/** Saldo de 5.000 antes do pedido e o débito de 2.400 da criação já gravado (plano). */
function seed(db: FakeDb, overrides: Row = {}, debited = true): Row {
  db.balances.set(USER, {
    plan_credits_remaining: debited ? 5000 - DEBIT : 5000,
    bonus_credits_remaining: 0,
    plan_credits_used: debited ? DEBIT : 0,
  });
  const row: Row = {
    id: GEN,
    userId: USER,
    type: 'MOTION_CONTROL',
    status: GenerationStatus.PROCESSING,
    modelUsed: 'head-swap',
    creditsConsumed: DEBIT,
    usedFreeGeneration: false,
    usedFreeGenerationType: null,
    parameters: { engine: 'head-swap' },
    processingStartedAt: new Date(Date.now() - 46 * 60_000),
    createdAt: new Date(Date.now() - 50 * 60_000),
    updatedAt: new Date(Date.now() - 46 * 60_000),
    ...overrides,
  };
  db.generations.set(row.id, row);
  if (debited) {
    db.ledger.push({
      id: 'tx-debit',
      createdAt: new Date(),
      userId: USER,
      type: 'GENERATION_DEBIT',
      amount: -DEBIT,
      source: 'plan',
      generationId: GEN,
    });
  }
  return row;
}

function buildCredits(db: FakeDb, flags: Flags): CreditsService {
  return new CreditsService(
    db.client() as any,
    {} as any,
    configOf(flags) as any,
  );
}

function buildCron(
  db: FakeDb,
  credits: CreditsService,
  flags: Flags,
): StuckGenerationsService {
  const Ctor = StuckGenerationsService as unknown as new (
    ...args: unknown[]
  ) => StuckGenerationsService;
  return new Ctor(
    db.client(),
    { wrap: async (_meta: unknown, fn: () => unknown) => fn() },
    credits,
    configOf(flags),
  );
}

function buildProcessor(db: FakeDb, credits: CreditsService, flags: Flags) {
  const events = { emit: jest.fn() };
  const uploads = { deleteByPrefix: jest.fn(async () => 0) };
  const plans = { calculateGenerationCost: jest.fn(async () => 0) };
  const contentSafety = { record: jest.fn(async () => 'evt') };
  // ordem do construtor (generation.processor.ts): prisma, credits, uploads, 16 provedores, events, promptEnhancer,
  // plans, config, contentSafety
  const args: unknown[] = [
    db.client(),
    credits,
    uploads,
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    events,
    {},
    plans,
    configOf(flags),
    contentSafety,
  ];
  const Ctor = GenerationProcessor as unknown as new (
    ...ctorArgs: unknown[]
  ) => GenerationProcessor;
  const processor = new Ctor(...args);
  jest
    .spyOn(processor as any, 'generateVideoPostProcessing')
    .mockResolvedValue(undefined);
  jest
    .spyOn(processor as any, 'cleanupInputFiles')
    .mockImplementation(() => undefined);
  return { processor, events };
}

const finalJob = (): Job =>
  ({
    id: 'job-final',
    name: GenerationJobName.MOTION_CONTROL,
    data: {
      generationId: GEN,
      userId: USER,
      creditsConsumed: DEBIT,
      usedFreeGeneration: false,
    },
    attemptsMade: 2,
    opts: { attempts: 2 },
    finishedOn: Date.now(),
  }) as unknown as Job;

const complete = (processor: GenerationProcessor) =>
  (processor as any).completeGeneration(
    GEN,
    { outputUrls: ['https://s3.example/out.mp4'], modelUsed: 'head-swap' },
    Date.now(),
  );

const failAndRefund = (cron: StuckGenerationsService, snapshot: Row) =>
  (cron as any).failAndRefund(snapshot);

const OFF: Flags = {};
const ON: Flags = { VOS_LEDGER_GUARDS: 'on' };

beforeEach(() => {
  for (const method of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
    jest.spyOn(Logger.prototype, method).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

describe('chaves VOS_LEDGER_GUARDS e VOS_REFUND_SWEEP', () => {
  it('ausente = off; só "on" liga a guarda; a varredura só aceita dry e on', () => {
    expect(ledgerGuardsOn(configOf({}) as any)).toBe(false);
    expect(ledgerGuardsOn(configOf({ VOS_LEDGER_GUARDS: 'true' }) as any)).toBe(
      false,
    );
    expect(ledgerGuardsOn(configOf({ VOS_LEDGER_GUARDS: ' ON ' }) as any)).toBe(
      true,
    );
    expect(refundSweepMode(configOf({}) as any)).toBe('off');
    expect(refundSweepMode(configOf({ VOS_REFUND_SWEEP: 'dry' }) as any)).toBe(
      'dry',
    );
    expect(refundSweepMode(configOf({ VOS_REFUND_SWEEP: 'on' }) as any)).toBe(
      'on',
    );
    expect(refundSweepMode(configOf({ VOS_REFUND_SWEEP: 'sim' }) as any)).toBe(
      'off',
    );
  });
});

describe('A2 · estorno lido antes da trava (L2.2)', () => {
  const runL22 = async (flags: Flags) => {
    const db = new FakeDb();
    seed(db);
    const credits = buildCredits(db, flags);
    const { processor } = buildProcessor(db, credits, flags);
    const cronSnapshot = { ...db.generations.get(GEN)! }; // findMany do vigia (PROCESSING)
    const readers = forceInterleaving(db, 2);
    await Promise.all([
      processor.onFailed(finalJob(), new Error('fetch failed')),
      failAndRefund(buildCron(db, credits, flags), cronSnapshot),
    ]);
    return { db, readers: readers() };
  };

  it('off (defeito de hoje): job e vigia ao mesmo tempo estornam 2x (4.800 para 2.400 debitados)', async () => {
    const { db, readers } = await runL22(OFF);
    expect(readers).toBe(2);
    expect(db.refunded()).toBe(2 * DEBIT);
    expect(db.totalBalance()).toBe(5000 + DEBIT);
  });

  it('on: um só encerra; o estorno sai 1 vez e o saldo volta ao de antes do pedido', async () => {
    const { db } = await runL22(ON);
    expect(db.refunded()).toBe(DEBIT);
    expect(db.totalBalance()).toBe(5000);
    expect(db.generations.get(GEN)!.status).toBe(GenerationStatus.FAILED);
  });

  const runTwoRefunds = async (flags: Flags) => {
    const db = new FakeDb();
    seed(db);
    const credits = buildCredits(db, flags);
    forceInterleaving(db, 2);
    const results = await Promise.all([
      credits.refund(USER, DEBIT, GEN),
      credits.refund(USER, DEBIT, GEN),
    ]);
    return { db, results };
  };

  it('off (defeito de hoje): dois CreditsService.refund intercalados devolvem 2x', async () => {
    const { db } = await runTwoRefunds(OFF);
    expect(db.refunded()).toBe(2 * DEBIT);
  });

  it('on: o razão é lido depois do FOR UPDATE; o 2º estorno vê o 1º e vira no-op', async () => {
    const { db, results } = await runTwoRefunds(ON);
    expect(db.refunded()).toBe(DEBIT);
    expect(db.totalBalance()).toBe(5000);
    expect(results.map(Number).sort((a, b) => a - b)).toEqual([0, DEBIT]);
  });

  it('on: sem débito registrado continua sem estorno (TKT-096) e não exige saldo', async () => {
    const db = new FakeDb();
    seed(db, {}, false);
    db.balances.delete(USER);
    const credits = buildCredits(db, ON);
    await expect(credits.refund(USER, DEBIT, GEN)).resolves.toBe(0);
    expect(db.refundsOf()).toHaveLength(0);
  });

  it('on (E03-R3): estorno que lança no vigia desfaz o FAILED na mesma transação; a geração volta a PROCESSING', async () => {
    const db = new FakeDb();
    seed(db);
    const credits = buildCredits(db, ON);
    const cronSnapshot = { ...db.generations.get(GEN)! };
    db.failNextBalanceRead = true;
    await expect(
      failAndRefund(buildCron(db, credits, ON), cronSnapshot),
    ).rejects.toThrow('Connection terminated');
    expect(db.generations.get(GEN)!.status).toBe(GenerationStatus.PROCESSING);
    expect(db.generations.get(GEN)!.errorCode).toBeUndefined();
    expect(db.refundsOf()).toHaveLength(0);
    expect(db.totalBalance()).toBe(5000 - DEBIT);
    // a rodada seguinte do vigia encerra e estorna normalmente
    await failAndRefund(buildCron(db, credits, ON), cronSnapshot);
    expect(db.generations.get(GEN)!.status).toBe(GenerationStatus.FAILED);
    expect(db.refunded()).toBe(DEBIT);
  });

  it('caminho sequencial (L2.1) com a chave on: job encerra, vigia com dado velho depois = no-op', async () => {
    const db = new FakeDb();
    seed(db);
    const credits = buildCredits(db, ON);
    const { processor } = buildProcessor(db, credits, ON);
    const cronSnapshot = { ...db.generations.get(GEN)! };
    await processor.onFailed(finalJob(), new Error('fetch failed'));
    await failAndRefund(buildCron(db, credits, ON), cronSnapshot);
    expect(db.refunded()).toBe(DEBIT);
    expect(db.refundsOf()).toHaveLength(1);
  });
});

describe('A3 · transição de estado condicional (L3.5 e vizinhos)', () => {
  const runL35 = async (flags: Flags) => {
    const db = new FakeDb();
    seed(db);
    const credits = buildCredits(db, flags);
    const { processor } = buildProcessor(db, credits, flags);
    const cronSnapshot = { ...db.generations.get(GEN)! };
    await complete(processor);
    await failAndRefund(buildCron(db, credits, flags), cronSnapshot);
    return db;
  };

  it('off (defeito de hoje): vigia com dado velho grava FAILED sobre COMPLETED e estorna com a saída entregue', async () => {
    const db = await runL35(OFF);
    expect(db.generations.get(GEN)!.status).toBe(GenerationStatus.FAILED);
    expect(db.outputs).toHaveLength(1);
    expect(db.refunded()).toBe(DEBIT);
  });

  it('on: a concluída fica COMPLETED e o vigia não estorna', async () => {
    const db = await runL35(ON);
    expect(db.generations.get(GEN)!.status).toBe(GenerationStatus.COMPLETED);
    expect(db.outputs).toHaveLength(1);
    expect(db.refunded()).toBe(0);
    expect(db.totalBalance()).toBe(5000 - DEBIT);
  });

  /** completeGeneration lê PROCESSING; o vigia encerra e estorna; a conclusão grava depois. */
  const runCompleteAfterCron = async (flags: Flags) => {
    const db = new FakeDb();
    seed(db);
    const credits = buildCredits(db, flags);
    const { processor, events } = buildProcessor(db, credits, flags);
    const cron = buildCron(db, credits, flags);
    const cronSnapshot = { ...db.generations.get(GEN)! };
    db.afterStatusRead = () => failAndRefund(cron, cronSnapshot);
    await complete(processor);
    return { db, events };
  };

  it('off (defeito de hoje): a conclusão grava COMPLETED por cima do FAILED já estornado (saída + créditos)', async () => {
    const { db } = await runCompleteAfterCron(OFF);
    expect(db.generations.get(GEN)!.status).toBe(GenerationStatus.COMPLETED);
    expect(db.outputs).toHaveLength(1);
    expect(db.refunded()).toBe(DEBIT);
  });

  it('on: a conclusão perde a corrida e não grava saída nem avisa "concluída"', async () => {
    const { db, events } = await runCompleteAfterCron(ON);
    expect(db.generations.get(GEN)!.status).toBe(GenerationStatus.FAILED);
    expect(db.outputs).toHaveLength(0);
    expect(db.refunded()).toBe(DEBIT);
    expect(events.emit).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'completed' }),
    );
  });

  /** handleFailure lê PROCESSING; a conclusão entra; o handleFailure grava FAILED e estorna depois. */
  const runFailureAfterComplete = async (flags: Flags) => {
    const db = new FakeDb();
    seed(db);
    const credits = buildCredits(db, flags);
    const { processor } = buildProcessor(db, credits, flags);
    db.afterStatusRead = () => complete(processor);
    await processor.onFailed(finalJob(), new Error('fetch failed'));
    return db;
  };

  it('off (defeito de hoje): o encerramento por falha grava FAILED sobre a concluída e estorna', async () => {
    const db = await runFailureAfterComplete(OFF);
    expect(db.generations.get(GEN)!.status).toBe(GenerationStatus.FAILED);
    expect(db.outputs).toHaveLength(1);
    expect(db.refunded()).toBe(DEBIT);
  });

  it('on: o encerramento por falha vê que já concluiu e não grava nem estorna', async () => {
    const db = await runFailureAfterComplete(ON);
    expect(db.generations.get(GEN)!.status).toBe(GenerationStatus.COMPLETED);
    expect(db.outputs).toHaveLength(1);
    expect(db.refunded()).toBe(0);
  });
});

describe('A4 · FAILED sem estorno e a varredura VOS_REFUND_SWEEP (L2.3)', () => {
  /** O estorno cai depois do FAILED (queda de conexão no FOR UPDATE). */
  const failWithBrokenRefund = async (flags: Flags) => {
    const db = new FakeDb();
    seed(db);
    const credits = buildCredits(db, flags);
    const { processor } = buildProcessor(db, credits, flags);
    db.failNextBalanceRead = true;
    await expect(
      processor.onFailed(finalJob(), new Error('fetch failed')),
    ).resolves.toBeUndefined();
    // a varredura só pega FAILED parada há 5 min
    db.generations.get(GEN)!.updatedAt = new Date(Date.now() - 10 * 60_000);
    return { db, credits };
  };

  it('off (defeito de hoje): FAILED com 2.400 presos e o vigia não reconcilia', async () => {
    const { db, credits } = await failWithBrokenRefund(OFF);
    expect(db.generations.get(GEN)!.status).toBe(GenerationStatus.FAILED);
    expect(db.refundsOf()).toHaveLength(0);
    const result = await buildCron(db, credits, OFF).handleStuckGenerations();
    expect(result).toEqual({ stuckFound: 0, recovered: 0, failed: 0 });
    expect(db.refundsOf()).toHaveLength(0);
  });

  it('dry: só registra contagem e id da geração; nada é estornado', async () => {
    const flags = { ...ON, VOS_REFUND_SWEEP: 'dry' };
    const { db, credits } = await failWithBrokenRefund(flags);
    const result = await buildCron(db, credits, flags).handleStuckGenerations();
    expect(result).toEqual(
      expect.objectContaining({
        refundSweep: {
          mode: 'dry',
          pending: 1,
          refunded: 0,
          refundedCredits: 0,
          failed: 0,
        },
      }),
    );
    expect(db.refundsOf()).toHaveLength(0);
    const warned = (Logger.prototype.warn as jest.Mock).mock.calls.map((call) =>
      String(call[0]),
    );
    const sweepLine = warned.find((line) =>
      line.includes('[VOS_REFUND_SWEEP]'),
    )!;
    expect(sweepLine).toContain(GEN);
    expect(sweepLine).not.toContain(USER);
  });

  it('on: estorna o que falta pelo caminho travado, 1 vez; a rodada seguinte não acha mais nada', async () => {
    const flags = { ...ON, VOS_REFUND_SWEEP: 'on' };
    const { db, credits } = await failWithBrokenRefund(flags);
    const cron = buildCron(db, credits, flags);
    const first = await cron.handleStuckGenerations();
    expect(first).toEqual(
      expect.objectContaining({
        refundSweep: {
          mode: 'on',
          pending: 1,
          refunded: 1,
          refundedCredits: DEBIT,
          failed: 0,
        },
      }),
    );
    expect(db.refunded()).toBe(DEBIT);
    expect(db.totalBalance()).toBe(5000);
    db.generations.get(GEN)!.updatedAt = new Date(Date.now() - 10 * 60_000);
    const second = await cron.handleStuckGenerations();
    expect(second).toEqual(
      expect.objectContaining({
        refundSweep: expect.objectContaining({ pending: 0 }),
      }),
    );
    expect(db.refundsOf()).toHaveLength(1);
  });

  /** E03-R1: 200 FAILED pagas mais antigas e já estornadas não podem esconder a pendente mais nova. */
  const seedSettledBacklog = (db: FakeDb, count: number) => {
    for (let index = 0; index < count; index += 1) {
      const id = `gen-old-${String(index).padStart(3, '0')}`;
      db.generations.set(id, {
        id,
        userId: USER,
        status: GenerationStatus.FAILED,
        creditsConsumed: DEBIT,
        usedFreeGeneration: false,
        createdAt: new Date(Date.now() - 40 * 3_600_000 + index * 1000),
        updatedAt: new Date(Date.now() - 30 * 60_000),
      });
      db.ledger.push(
        {
          id: `d-${id}`,
          userId: USER,
          type: 'GENERATION_DEBIT',
          amount: -DEBIT,
          source: 'plan',
          generationId: id,
        },
        {
          id: `r-${id}`,
          userId: USER,
          type: 'GENERATION_REFUND',
          amount: DEBIT,
          source: 'plan',
          generationId: id,
        },
      );
    }
  };

  it('dry com mais de 200 FAILED já estornadas e mais antigas: a pendente nova ainda conta', async () => {
    const flags = { ...ON, VOS_REFUND_SWEEP: 'dry' };
    const { db, credits } = await failWithBrokenRefund(flags);
    seedSettledBacklog(db, 250);
    const result = await buildCron(db, credits, flags).handleStuckGenerations();
    expect(result).toEqual(
      expect.objectContaining({
        refundSweep: expect.objectContaining({ mode: 'dry', pending: 1 }),
      }),
    );
  });

  it('on com mais de 200 FAILED já estornadas e mais antigas: a pendente nova é estornada na mesma rodada', async () => {
    const flags = { ...ON, VOS_REFUND_SWEEP: 'on' };
    const { db, credits } = await failWithBrokenRefund(flags);
    seedSettledBacklog(db, 250);
    const result = await buildCron(db, credits, flags).handleStuckGenerations();
    expect(result).toEqual(
      expect.objectContaining({
        refundSweep: {
          mode: 'on',
          pending: 1,
          refunded: 1,
          refundedCredits: DEBIT,
          failed: 0,
        },
      }),
    );
    expect(db.refunded()).toBe(DEBIT);
    expect(db.totalBalance()).toBe(5000);
  });

  it('on sem VOS_LEDGER_GUARDS: cai para dry (estorno sem trava não roda em lote)', async () => {
    const flags = { VOS_REFUND_SWEEP: 'on' };
    const { db, credits } = await failWithBrokenRefund(flags);
    const result = await buildCron(db, credits, flags).handleStuckGenerations();
    expect(result).toEqual(
      expect.objectContaining({
        refundSweep: expect.objectContaining({ mode: 'dry', pending: 1 }),
      }),
    );
    expect(db.refundsOf()).toHaveLength(0);
  });
});

describe('A10 · partialRefund com teto', () => {
  const runPartial = async (
    flags: Flags,
    alreadyRefunded: number,
    debited = true,
  ) => {
    const db = new FakeDb();
    seed(db, {}, debited);
    if (alreadyRefunded > 0) {
      db.ledger.push({
        id: 'tx-r0',
        createdAt: new Date(),
        userId: USER,
        type: 'GENERATION_REFUND',
        amount: alreadyRefunded,
        source: 'plan',
        generationId: GEN,
      });
    }
    const credits = buildCredits(db, flags);
    await credits.partialRefund(USER, 1000, GEN);
    return db;
  };

  it('off (defeito de hoje): devolve 1.000 mesmo com só 400 restando do débito', async () => {
    const db = await runPartial(OFF, 2000);
    expect(db.refunded()).toBe(3000);
  });

  it('on: o teto é o que resta do débito (computeRefundable): devolve 400', async () => {
    const db = await runPartial(ON, 2000);
    expect(db.refunded()).toBe(DEBIT);
  });

  it('off (defeito de hoje): sem débito vira bônus do nada; on: não devolve nada', async () => {
    const off = await runPartial(OFF, 0, false);
    expect(off.refunded()).toBe(1000);
    const on = await runPartial(ON, 0, false);
    expect(on.refunded()).toBe(0);
  });
});

describe('A11 · o SSE de falha anuncia o estorno que aconteceu', () => {
  const runNoDebit = async (flags: Flags) => {
    const db = new FakeDb();
    seed(db, {}, false);
    const credits = buildCredits(db, flags);
    const { processor, events } = buildProcessor(db, credits, flags);
    await processor.onFailed(finalJob(), new Error('fetch failed'));
    const failed = events.emit.mock.calls
      .map((call) => call[0])
      .find((event) => event.status === 'failed');
    return { db, failed };
  };

  it('off (defeito de hoje): sem débito, nada volta, mas o SSE diz 2.400 estornados', async () => {
    const { db, failed } = await runNoDebit(OFF);
    expect(db.refundsOf()).toHaveLength(0);
    expect(failed.data.creditsRefunded).toBe(DEBIT);
  });

  it('on: o SSE diz 0', async () => {
    const { db, failed } = await runNoDebit(ON);
    expect(db.refundsOf()).toHaveLength(0);
    expect(failed.data.creditsRefunded).toBe(0);
  });

  it('on com débito: o SSE diz o valor devolvido', async () => {
    const db = new FakeDb();
    seed(db);
    const credits = buildCredits(db, ON);
    const { processor, events } = buildProcessor(db, credits, ON);
    await processor.onFailed(finalJob(), new Error('fetch failed'));
    expect(events.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        data: expect.objectContaining({ creditsRefunded: DEBIT }),
      }),
    );
  });
});

describe('runRefundSweep · bordas', () => {
  const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

  it('estorno que lança conta como falha e fica para a próxima rodada; a varredura não lança', async () => {
    const db = new FakeDb();
    seed(db, {
      status: GenerationStatus.FAILED,
      updatedAt: new Date(Date.now() - 10 * 60_000),
    });
    const credits = {
      refund: jest.fn(async () => {
        throw new Error('queda');
      }),
    };
    const summary = await runRefundSweep({
      prisma: db.client(),
      credits,
      mode: 'on',
      guardsOn: true,
      logger,
    });
    expect(summary).toEqual({
      mode: 'on',
      pending: 1,
      refunded: 0,
      refundedCredits: 0,
      failed: 1,
    });
  });

  it('erro na consulta: registra e devolve o resumo vazio, sem lançar', async () => {
    const prisma = {
      generation: {
        findMany: jest.fn(async () => {
          throw new Error('db fora');
        }),
      },
      creditTransaction: { findMany: jest.fn() },
    };
    const summary = await runRefundSweep({
      prisma: prisma as any,
      credits: undefined,
      mode: 'dry',
      guardsOn: false,
      logger,
    });
    expect(summary).toEqual({
      mode: 'dry',
      pending: 0,
      refunded: 0,
      refundedCredits: 0,
      failed: 0,
    });
    expect(logger.error).toHaveBeenCalled();
  });

  it('off: nem consulta o banco', async () => {
    const prisma = {
      generation: { findMany: jest.fn() },
      creditTransaction: { findMany: jest.fn() },
    };
    await expect(
      runRefundSweep({
        prisma: prisma as any,
        credits: undefined,
        mode: 'off',
        guardsOn: true,
        logger,
      }),
    ).resolves.toBeNull();
    expect(prisma.generation.findMany).not.toHaveBeenCalled();
  });

  it('E03-R1: atravessa páginas pelo cursor (1.100 já estornadas antes) e para em 200 pendentes', async () => {
    const db = new FakeDb();
    seed(db, {
      status: GenerationStatus.FAILED,
      updatedAt: new Date(Date.now() - 10 * 60_000),
    });
    const addFailed = (id: string, createdAt: Date, settled: boolean) => {
      db.generations.set(id, {
        id,
        userId: USER,
        status: GenerationStatus.FAILED,
        creditsConsumed: DEBIT,
        usedFreeGeneration: false,
        createdAt,
        updatedAt: new Date(Date.now() - 30 * 60_000),
      });
      db.ledger.push({
        id: `d-${id}`,
        userId: USER,
        type: 'GENERATION_DEBIT',
        amount: -DEBIT,
        source: 'plan',
        generationId: id,
      });
      if (settled) {
        db.ledger.push({
          id: `r-${id}`,
          userId: USER,
          type: 'GENERATION_REFUND',
          amount: DEBIT,
          source: 'plan',
          generationId: id,
        });
      }
    };
    // mesmo createdAt em todas: o desempate pelo id mantém o cursor estável
    const sameInstant = new Date(Date.now() - 40 * 3_600_000);
    for (let index = 0; index < 1100; index += 1)
      addFailed(`gen-a-${String(index).padStart(4, '0')}`, sameInstant, true);
    const credits = { refund: jest.fn(async () => DEBIT) };
    const one = await runRefundSweep({
      prisma: db.client(),
      credits,
      mode: 'dry',
      guardsOn: true,
      logger,
    });
    expect(one).toEqual(expect.objectContaining({ pending: 1 }));

    for (let index = 0; index < 250; index += 1)
      addFailed(`gen-b-${String(index).padStart(4, '0')}`, sameInstant, false);
    const capped = await runRefundSweep({
      prisma: db.client(),
      credits,
      mode: 'on',
      guardsOn: true,
      logger,
    });
    expect(capped).toEqual(
      expect.objectContaining({ pending: 200, refunded: 200 }),
    );
    const refundedIds = (
      credits.refund.mock.calls as unknown as Array<[string, number, string]>
    ).map((call) => call[2]);
    expect(new Set(refundedIds).size).toBe(200);
  });

  it('FAILED recente (menos de 5 min) e FAILED já estornada não entram', async () => {
    const db = new FakeDb();
    seed(db, { status: GenerationStatus.FAILED, updatedAt: new Date() });
    const credits = { refund: jest.fn(async () => DEBIT) };
    const recent = await runRefundSweep({
      prisma: db.client(),
      credits,
      mode: 'on',
      guardsOn: true,
      logger,
    });
    expect(recent).toEqual(expect.objectContaining({ pending: 0 }));
    db.generations.get(GEN)!.updatedAt = new Date(Date.now() - 10 * 60_000);
    db.ledger.push({
      id: 'tx-r',
      createdAt: new Date(),
      userId: USER,
      type: 'GENERATION_REFUND',
      amount: DEBIT,
      source: 'plan',
      generationId: GEN,
    });
    const settled = await runRefundSweep({
      prisma: db.client(),
      credits,
      mode: 'on',
      guardsOn: true,
      logger,
    });
    expect(settled).toEqual(expect.objectContaining({ pending: 0 }));
    expect(credits.refund).not.toHaveBeenCalled();
  });
});
