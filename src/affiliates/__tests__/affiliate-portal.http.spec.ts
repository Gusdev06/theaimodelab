import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import * as request from 'supertest';
import { JwtStrategy } from '../../auth/strategies/jwt.strategy';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CustomThrottlerGuard } from '../../common/guards/throttle.guard';
import { CodedValidationPipe } from '../../common/i18n/coded-validation';
import { EmailService } from '../../email/email.service';
import { StripeService } from '../../payments/stripe.service';
import { PrismaService } from '../../prisma/prisma.service';
import { AffiliateClicksController } from '../affiliate-clicks.controller';
import { AffiliateClicksService } from '../affiliate-clicks.service';
import { AffiliateMeController } from '../affiliate-me.controller';
import { AffiliatePortalController } from '../affiliate-portal.controller';
import { AffiliatePortalService } from '../affiliate-portal.service';
import { AffiliatesController } from '../affiliates.controller';
import { AffiliatesService } from '../affiliates.service';

/**
 * Painel do afiliado no pipeline real do Nest (guarda JWT, limite global de 30 por minuto, validação da API), com um
 * Prisma de mentira que interpreta o `where` e o `select` de verdade: filtro errado devolve linha errada, e campo
 * pedido a mais apareceria na resposta.
 */

// ─── Prisma em memória ───────────────────────────────────────────────────────

type Row = Record<string, any>;

const comparable = (value: unknown) => (value instanceof Date ? value.getTime() : value);

/** Regras do SQL: null nunca casa com comparação, e `not: X` também deixa o null de fora. */
function matchesField(value: any, condition: any): boolean {
  if (condition === null) return value === null || value === undefined;
  if (typeof condition !== 'object' || condition instanceof Date) return comparable(value) === comparable(condition);
  if ('some' in condition) return (value ?? []).some((item: Row) => matches(item, condition.some));
  if ('path' in condition) {
    const inner = condition.path.reduce((acc: any, key: string) => acc?.[key], value);
    return inner === condition.equals;
  }
  const operators: Record<string, (expected: any) => boolean> = {
    equals: (expected) => comparable(value) === comparable(expected),
    not: (expected) => (value ?? null) !== null && comparable(value) !== comparable(expected),
    in: (expected: unknown[]) => expected.includes(value),
    gt: (expected) => (value ?? null) !== null && (comparable(value) as number) > (comparable(expected) as number),
    gte: (expected) => (value ?? null) !== null && (comparable(value) as number) >= (comparable(expected) as number),
    lt: (expected) => (value ?? null) !== null && (comparable(value) as number) < (comparable(expected) as number),
    lte: (expected) => (value ?? null) !== null && (comparable(value) as number) <= (comparable(expected) as number),
  };
  const keys = Object.keys(condition);
  if (keys.every((key) => key in operators)) return keys.every((key) => operators[key](condition[key]));
  return (value ?? null) !== null && matches(value, condition);
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (condition === undefined) return true;
    if (key === 'AND') return [condition].flat().every((part: Row) => matches(row, part));
    if (key === 'OR') return condition.some((part: Row) => matches(row, part));
    if (key === 'NOT') return ![condition].flat().some((part: Row) => matches(row, part));
    if (!(key in row)) throw new Error(`campo "${key}" não existe na linha de teste`);
    return matchesField(row[key], condition);
  });
}

function query(rows: Row[], args: Row = {}): Row[] {
  let result = rows.filter((row) => matches(row, args.where));
  const order = [args.orderBy ?? []].flat() as Array<Record<string, 'asc' | 'desc'>>;
  result.sort((a, b) => {
    for (const rule of order) {
      const [[field, direction]] = Object.entries(rule);
      const [left, right] = [comparable(a[field]) as any, comparable(b[field]) as any];
      if (left !== right) return (left < right ? -1 : 1) * (direction === 'desc' ? -1 : 1);
    }
    return 0;
  });
  if (args.cursor) result = result.slice(result.findIndex((row) => row.id === args.cursor.id));
  if (args.skip) result = result.slice(args.skip);
  if (args.take !== undefined) result = result.slice(0, args.take);
  return args.select ? result.map((row) => project(row, args.select)) : result;
}

function project(row: Row, select: Row): Row {
  const out: Row = {};
  for (const [key, spec] of Object.entries(select)) {
    if (!(key in row)) throw new Error(`campo "${key}" não existe na linha de teste`);
    const value = row[key];
    if (spec === true) out[key] = value;
    else if (Array.isArray(value)) out[key] = query(value, spec);
    else out[key] = value ? project(value, spec.select) : value;
  }
  return out;
}

function aggregate(rows: Row[], args: Row): Row {
  const out: Row = {};
  const fold = (spec: Row, reduce: (values: any[]) => any) =>
    Object.fromEntries(Object.keys(spec).map((field) => [field, reduce(rows.map((row) => row[field]))]));
  const byValue = (a: any, b: any) => (comparable(a) as number) - (comparable(b) as number);
  if (args._sum) out._sum = fold(args._sum, (values) => (values.length ? values.reduce((a, b) => a + b, 0) : null));
  if (args._min) out._min = fold(args._min, (values) => [...values].sort(byValue)[0] ?? null);
  if (args._max) out._max = fold(args._max, (values) => [...values].sort(byValue).pop() ?? null);
  if (args._count) out._count = args._count === true ? rows.length : { _all: rows.length };
  return out;
}

function groupBy(rows: Row[], args: Row): Row[] {
  const groups = new Map<string, Row[]>();
  for (const row of rows.filter((candidate) => matches(candidate, args.where))) {
    const key = JSON.stringify(args.by.map((field: string) => row[field]));
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()]
    .map((group) => ({
      ...Object.fromEntries(args.by.map((field: string) => [field, group[0][field]])),
      ...aggregate(group, args),
    }))
    .filter((group: Row) =>
      Object.entries((args.having ?? {}) as Row).every(([field, rule]) =>
        Object.entries(rule as Row).every(([kind, condition]) => matchesField(group[kind][field], condition)),
      ),
    );
}

function table(rows: Row[]) {
  return {
    findMany: jest.fn(async (args: Row) => query(rows, args)),
    findFirst: jest.fn(async (args: Row) => query(rows, args)[0] ?? null),
    findUnique: jest.fn(async (args: Row) => query(rows, args)[0] ?? null),
    count: jest.fn(async (args: Row = {}) => query(rows, args).length),
    groupBy: jest.fn(async (args: Row) => groupBy(rows, args)),
    aggregate: jest.fn(async (args: Row) =>
      aggregate(
        rows.filter((row) => matches(row, args.where)),
        args,
      ),
    ),
    create: jest.fn(async ({ data }: Row) => {
      const row = { id: `novo-${rows.length}`, createdAt: new Date(), ...data };
      rows.push(row);
      return row;
    }),
  };
}

// ─── dados (fictícios) ───────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS);
const utc = (iso: string) => new Date(`${iso}Z`);

const FREE = { slug: 'free', name: 'Free' };
const CREATOR = { slug: 'creator', name: 'Creator' };

function account(id: string, extra: Row = {}): Row {
  return {
    id,
    name: 'Cliente Fictício Teste',
    email: `${id}.cliente@exemplo.test`,
    country: 'US',
    referredByCode: null,
    isActive: true,
    passwordResetTokens: [],
    utmSource: null,
    utmMedium: null,
    createdAt: daysAgo(50),
    subscriptions: [{ status: 'ACTIVE', plan: FREE, createdAt: daysAgo(50) }],
    payments: [],
    ...extra,
  };
}

function paid(type: 'SUBSCRIPTION' | 'CREDIT_PURCHASE', extra: Row = {}): Row {
  return {
    type,
    status: 'COMPLETED',
    amountCents: 2990,
    currency: 'USD',
    createdAt: daysAgo(20),
    subscription: type === 'SUBSCRIPTION' ? { plan: CREATOR } : null,
    creditPackage: type === 'CREDIT_PURCHASE' ? { name: 'Pack', credits: 2000 } : null,
    affiliateEarnings: [],
    ...extra,
  };
}

function buildDatabase() {
  const users = [
    account('dona-alfa'),
    account('dona-beta'),
    account('sem-afiliado'),
    // indicados da ALFA, um de cada jeito
    account('so-cadastro', { name: 'so.cadastro@exemplo.test', referredByCode: 'ALFA' }),
    account('assinante', {
      name: 'Maria Souza Silva',
      referredByCode: 'ALFA',
      utmSource: 'aff',
      utmMedium: 'x',
      createdAt: daysAgo(49),
      subscriptions: [
        { status: 'ACTIVE', plan: FREE, createdAt: daysAgo(49) },
        { status: 'ACTIVE', plan: CREATOR, createdAt: daysAgo(20) },
      ],
      payments: [paid('SUBSCRIPTION')],
    }),
    account('comprou-pack', {
      name: '',
      referredByCode: 'ALFA',
      utmSource: 'instagram',
      utmMedium: 'bio',
      createdAt: daysAgo(48),
      payments: [paid('CREDIT_PURCHASE', { createdAt: daysAgo(15) })],
    }),
    account('cancelou', {
      referredByCode: 'ALFA',
      createdAt: daysAgo(47),
      subscriptions: [{ status: 'CANCELED', plan: CREATOR, createdAt: daysAgo(40) }],
      payments: [paid('SUBSCRIPTION', { createdAt: daysAgo(40) }), paid('CREDIT_PURCHASE', { createdAt: daysAgo(39) })],
    }),
    account('reembolsou-plano', {
      referredByCode: 'ALFA',
      createdAt: daysAgo(46),
      subscriptions: [{ status: 'CANCELED', plan: FREE, createdAt: daysAgo(30) }],
      payments: [paid('SUBSCRIPTION', { status: 'REFUNDED', createdAt: daysAgo(30) })],
    }),
    account('cartao-recusado', {
      referredByCode: 'ALFA',
      createdAt: daysAgo(45),
      payments: [paid('SUBSCRIPTION', { status: 'FAILED' })],
    }),
    // indicado da BETA
    account('da-beta', { name: 'Segredo Da Beta', referredByCode: 'BETA', createdAt: daysAgo(2) }),
  ];
  const userById = new Map(users.map((user) => [user.id, user]));

  const affiliates = [
    { id: 'aff-alfa', userId: 'dona-alfa', code: 'ALFA', name: 'Alfa', commissionPercent: 30, isActive: true, createdAt: daysAgo(90), pixKey: null, pixKeyType: null, discountPercent: null, discountAppliesTo: 'FIRST_PURCHASE', payoutMethod: null, payoutEmail: null, parentAffiliateId: null },
    { id: 'aff-beta', userId: 'dona-beta', code: 'BETA', name: 'Beta', commissionPercent: 30, isActive: false, createdAt: daysAgo(90), pixKey: null, pixKeyType: null, discountPercent: null, discountAppliesTo: 'FIRST_PURCHASE', payoutMethod: null, payoutEmail: null, parentAffiliateId: 'aff-alfa' },
  ] as Row[];
  const affiliateById = new Map(affiliates.map((affiliate) => [affiliate.id, affiliate]));

  const payments: Row[] = [];
  const earnings: Row[] = [];
  const earn = (id: string, affiliateId: string, userId: string, extra: Row & { paymentCurrency?: string }) => {
    const { paymentCurrency, ...rest } = extra;
    const payment = paid('SUBSCRIPTION', { currency: paymentCurrency ?? rest.currency ?? 'USD' });
    const row = {
      id,
      affiliateId,
      userId,
      paymentId: `pay-${id}`,
      amountCents: 2000,
      commissionCents: 100,
      currency: 'USD',
      provider: 'perfectpay',
      status: 'PENDING',
      paidAt: null,
      level: 1,
      sourceEarningId: null,
      createdAt: daysAgo(5),
      user: userById.get(userId),
      affiliate: affiliateById.get(affiliateId),
      payment,
      ...rest,
    };
    payment.affiliateEarnings.push(row);
    payments.push(payment);
    earnings.push(row);
  };

  const events: Row[] = [];
  const click = (code: string, action: string, createdAt: Date, eventName = 'affiliate_click') =>
    events.push({ id: `ev-${events.length}`, userId: null, eventName, action, payload: { code, lang: null, country: null }, createdAt });

  const packSales: Row[] = [];
  const packSale = (saleRef: string, affiliateId: string, extra: Row = {}) =>
    packSales.push({
      id: `pk-${saleRef}`,
      affiliateId,
      saleRef,
      buyerRef: null,
      currency: 'USD',
      saleAmountCents: 1299,
      netAmountCents: 1000,
      commissionPercent: 35,
      commissionCents: 350,
      status: 'MATURING',
      approvedAt: daysAgo(3),
      paidAt: null,
      createdAt: daysAgo(3),
      updatedAt: daysAgo(3),
      ...extra,
    });

  return { users, affiliates, payments, earnings, events, packSales, earn, click, packSale };
}

// ─── app ─────────────────────────────────────────────────────────────────────

const JWT_SECRET = 'segredo-jwt-de-teste';

async function startApp(database: ReturnType<typeof buildDatabase>) {
  const prisma = {
    user: table(database.users),
    affiliate: table(database.affiliates),
    affiliateEarning: table(database.earnings),
    payment: table(database.payments),
    analyticsEvent: table(database.events),
    affiliatePackSale: table(database.packSales),
  };
  const env: Record<string, string> = { JWT_ACCESS_SECRET: JWT_SECRET };
  const moduleRef = await Test.createTestingModule({
    imports: [PassportModule, ThrottlerModule.forRoot({ throttlers: [{ name: 'default', ttl: 60_000, limit: 30 }] })],
    // A mesma ordem do AffiliatesModule, com o controller de admin que tem ":id".
    controllers: [AffiliatesController, AffiliateMeController, AffiliatePortalController, AffiliateClicksController],
    providers: [
      AffiliatesService,
      AffiliatePortalService,
      AffiliateClicksService,
      JwtStrategy,
      { provide: PrismaService, useValue: prisma },
      { provide: StripeService, useValue: {} },
      { provide: EmailService, useValue: {} },
      { provide: ConfigService, useValue: { get: (key: string) => env[key], getOrThrow: (key: string) => env[key] } },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: CustomThrottlerGuard },
    ],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.useGlobalPipes(new CodedValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  await app.init();

  const jwt = new JwtService({});
  const get = (userId: string, path: string) =>
    request(app.getHttpServer())
      .get(`/api/v1/affiliates/me${path}`)
      .set('authorization', `Bearer ${jwt.sign({ sub: userId, email: 'x@exemplo.test', role: 'USER' }, { secret: JWT_SECRET, expiresIn: 900 })}`);
  return { app, prisma, get };
}

describe('Painel do afiliado (HTTP)', () => {
  let app: INestApplication;
  let get: Awaited<ReturnType<typeof startApp>>['get'];
  let prisma: Awaited<ReturnType<typeof startApp>>['prisma'];
  let database: ReturnType<typeof buildDatabase>;

  beforeEach(async () => {
    database = buildDatabase();
    ({ app, get, prisma } = await startApp(database));
  });
  afterEach(() => app.close());

  const PATHS = ['/stats', '/referrals', '/commissions', '/payouts', '/reports?from=2026-11-01&to=2026-11-30'];

  describe('acesso', () => {
    it.each(PATHS)('%s sem login = 401', async (path) => {
      await request(app.getHttpServer()).get(`/api/v1/affiliates/me${path}`).expect(401);
    });

    it.each(PATHS)('%s de quem não é afiliado = 404 not_affiliate', async (path) => {
      const response = await get('sem-afiliado', path).expect(404);
      expect(response.body).toMatchObject({ statusCode: 404, code: 'not_affiliate' });
    });

    it.each(PATHS)('%s de afiliado pausado continua abrindo', async (path) => {
      await get('dona-beta', path).expect(200);
    });

    it('as listas do CSV têm teto próprio por minuto; as outras telas seguem o da API', async () => {
      for (const [path, limit] of [['/referrals', '120'], ['/commissions', '120'], ['/stats', '30'], ['/reports?from=2026-11-01&to=2026-11-30', '30']]) {
        expect((await get('dona-alfa', path)).headers['x-ratelimit-limit']).toBe(limit);
      }
    });

    it('as consultas saem uma de cada vez (paralelo estoura o pool)', async () => {
      let running = 0;
      let peak = 0;
      for (const model of Object.values(prisma)) {
        for (const fn of Object.values(model)) {
          const original = (fn as jest.Mock).getMockImplementation()!;
          (fn as jest.Mock).mockImplementation(async (...args: unknown[]) => {
            peak = Math.max(peak, ++running);
            await new Promise((resolve) => setImmediate(resolve));
            running -= 1;
            return original(...args);
          });
        }
      }
      for (const path of PATHS) await get('dona-alfa', path).expect(200);
      expect(peak).toBe(1);
    });
  });

  describe('GET me/stats', () => {
    it('conta cliques, indicados e clientes só do código da pessoa', async () => {
      database.click('ALFA', 'x', utc('2026-11-02T10:00:00'));
      database.click('ALFA', 'link', utc('2026-11-01T23:00:00'));
      database.click('ALFA', 'x', utc('2026-10-01T00:00:00'), 'paywall');
      database.click('BETA', 'x', utc('2026-09-01T00:00:00'));
      database.earn('a1', 'aff-alfa', 'assinante', {});
      database.earn('a2', 'aff-alfa', 'assinante', {});
      database.earn('a3', 'aff-alfa', 'comprou-pack', { level: null });
      // 2º nível não é cliente do link dela
      database.earn('a4', 'aff-alfa', 'da-beta', { level: 2, sourceEarningId: 'b1' });
      database.earn('b1', 'aff-beta', 'da-beta', {});

      const { body } = await get('dona-alfa', '/stats').expect(200);
      expect(body).toEqual({ clicks: 2, referrals: 6, customers: 2, clicksSince: '2026-11-01T23:00:00.000Z' });

      const beta = await get('dona-beta', '/stats').expect(200);
      expect(beta.body).toEqual({ clicks: 1, referrals: 1, customers: 1, clicksSince: '2026-09-01T00:00:00.000Z' });
    });

    it('sem clique nenhum, clicksSince é null', async () => {
      const { body } = await get('dona-alfa', '/stats').expect(200);
      expect(body).toMatchObject({ clicks: 0, clicksSince: null });
      // sem clique, não há por que varrer os cliques dos outros
      expect(prisma.analyticsEvent.findFirst).not.toHaveBeenCalled();
    });

    it('clientes e dinheiro batem com o GET me (a janela "Ganhe dinheiro")', async () => {
      database.earn('a1', 'aff-alfa', 'assinante', { createdAt: daysAgo(3), commissionCents: 300 });
      database.earn('a2', 'aff-alfa', 'cancelou', { createdAt: daysAgo(40), commissionCents: 70 });
      database.earn('a3', 'aff-alfa', 'cancelou', { createdAt: daysAgo(60), commissionCents: 500, status: 'PAID', paidAt: daysAgo(10), currency: null, paymentCurrency: 'BRL' });
      database.earn('a4', 'aff-alfa', 'comprou-pack', { createdAt: daysAgo(2), commissionCents: 90, currency: 'BRL', level: null });
      // 2º nível: é dinheiro dela, mas não é cliente dela
      database.earn('a5', 'aff-alfa', 'da-beta', { createdAt: daysAgo(1), commissionCents: 11, level: 2 });

      const me = await get('dona-alfa', '').expect(200);
      const stats = await get('dona-alfa', '/stats').expect(200);
      const payouts = await get('dona-alfa', '/payouts').expect(200);
      expect(me.body.summary.payingUsers).toBe(3);
      expect(stats.body.customers).toBe(3);

      const sumOf = (rows: Row[], currency: string, field: string) =>
        rows.filter((row) => row.currency === currency).reduce((sum, row) => sum + row[field], 0);
      expect(me.body.summary.byCurrency.map((entry: Row) => entry.currency).sort()).toEqual(['BRL', 'USD']);
      for (const entry of me.body.summary.byCurrency) {
        expect(sumOf(payouts.body.items, entry.currency, 'amountCents')).toBe(entry.paidCommissionCents);
        expect(sumOf(payouts.body.next, entry.currency, 'dueCents')).toBe(entry.availableCommissionCents);
        expect(sumOf(payouts.body.next, entry.currency, 'maturingCents')).toBe(entry.maturingCommissionCents);
      }
    });
  });

  describe('GET me/referrals', () => {
    it('situação, plano, rede e data de cada indicado; nenhum da outra afiliada', async () => {
      const { body } = await get('dona-alfa', '/referrals').expect(200);
      expect(body).toMatchObject({ total: 6, page: 1, perPage: 20 });
      // do mais novo para o mais antigo
      expect(body.items.map((item: Row) => item.state)).toEqual([
        'signup', // cartao-recusado
        'cancelled', // reembolsou-plano
        'cancelled', // cancelou (comprou pack também, mas a assinatura acabou)
        'active', // comprou-pack
        'active', // assinante
        'signup', // so-cadastro
      ]);
      expect(body.items[4]).toEqual({
        key: expect.stringMatching(/^[0-9a-f]{24}$/),
        state: 'active',
        customer: 'Maria S.',
        country: 'US',
        plan: 'Creator',
        customerSince: expect.any(String),
        source: 'x',
        createdAt: expect.any(String),
      });
      // origem que não é o link de afiliado não vira campanha
      expect(body.items[3]).toMatchObject({ source: null, plan: null });
      expect(body.items[0].customerSince).toBeNull();
    });

    it('cliente sempre mascarado, sem id interno', async () => {
      const { body, text } = await get('dona-alfa', '/referrals').expect(200);
      const customers = body.items.map((item: Row) => item.customer);
      expect(customers).toContain('co***@exemplo.test'); // sem nome
      expect(customers).toContain('so***@exemplo.test'); // nome que é o e-mail
      for (const user of database.users) {
        expect(text).not.toContain(user.email);
        expect(text).not.toContain(`"${user.id}"`);
      }
      expect(text).not.toContain('Souza');
      expect(text).not.toContain('Segredo');
    });

    it('nome que é a parte do e-mail antes do @ (Google sem nome) não deixa remontar o e-mail', async () => {
      const user = database.users.find((row) => row.id === 'assinante')!;
      Object.assign(user, { name: 'joana.martins89', email: 'joana.martins89@exemplo.test' });
      database.earn('a1', 'aff-alfa', 'assinante', {});
      for (const path of ['/referrals', '/commissions', '']) {
        const { text } = await get('dona-alfa', path).expect(200);
        expect(text).toContain('jo***@exemplo.test');
        expect(text).not.toContain('joana.martins89');
      }
    });

    it('a chave é estável e diferente por indicado', async () => {
      const first = await get('dona-alfa', '/referrals').expect(200);
      const second = await get('dona-alfa', '/referrals').expect(200);
      const keys = first.body.items.map((item: Row) => item.key);
      expect(second.body.items.map((item: Row) => item.key)).toEqual(keys);
      expect(new Set(keys).size).toBe(6);
    });

    it('o filtro por situação fecha com a situação mostrada e as 3 somam o total', async () => {
      const totals: Record<string, number> = {};
      for (const state of ['signup', 'active', 'cancelled']) {
        const { body } = await get('dona-alfa', `/referrals?state=${state}`).expect(200);
        expect(body.items.map((item: Row) => item.state)).toEqual(Array(body.total).fill(state));
        totals[state] = body.total;
      }
      expect(totals).toEqual({ signup: 2, active: 2, cancelled: 2 });
    });

    it('pagina sem repetir; página fora do limite vem vazia com o total certo', async () => {
      const first = await get('dona-alfa', '/referrals?page=1&perPage=4').expect(200);
      const second = await get('dona-alfa', '/referrals?page=2&perPage=4').expect(200);
      expect(first.body.items).toHaveLength(4);
      expect(second.body.items).toHaveLength(2);
      const keys = [...first.body.items, ...second.body.items].map((item: Row) => item.key);
      expect(new Set(keys).size).toBe(6);

      const beyond = await get('dona-alfa', '/referrals?page=99&perPage=4').expect(200);
      expect(beyond.body).toEqual({ items: [], total: 6, page: 99, perPage: 4 });
    });

    it.each(['page=0', 'page=-1', 'page=abc', 'page=99999999999', 'perPage=0', 'perPage=101', 'state=denied', 'email=a@b.c'])(
      '?%s = 400',
      async (qs) => {
        await get('dona-alfa', `/referrals?${qs}`).expect(400);
      },
    );
  });

  describe('GET me/commissions', () => {
    beforeEach(() => {
      database.earn('a-nova', 'aff-alfa', 'assinante', { createdAt: daysAgo(3), commissionCents: 300 });
      database.earn('a-velha', 'aff-alfa', 'assinante', { createdAt: daysAgo(40), commissionCents: 400 });
      database.earn('a-paga', 'aff-alfa', 'cancelou', { createdAt: daysAgo(60), status: 'PAID', paidAt: daysAgo(10), currency: null, paymentCurrency: 'BRL', level: null });
      database.earn('b-dela', 'aff-beta', 'da-beta', { createdAt: daysAgo(1) });
    });

    it('a mesma forma do earnings[] do GET me, mais saleAmountCents', async () => {
      const me = await get('dona-alfa', '').expect(200);
      const { body } = await get('dona-alfa', '/commissions').expect(200);
      expect(body).toMatchObject({ total: 3, page: 1, perPage: 20 });
      expect(body.items.map(({ saleAmountCents, ...item }: Row) => item)).toEqual(me.body.earnings);
      expect(body.items[0]).toMatchObject({ id: 'a-nova', amountCents: 2000, saleAmountCents: 2990, level: 1 });
    });

    it('comissão antiga sem moeda usa a moeda do pagamento', async () => {
      const { body } = await get('dona-alfa', '/commissions?state=paid').expect(200);
      expect(body.items).toEqual([expect.objectContaining({ id: 'a-paga', currency: 'BRL', level: 1 })]);
    });

    it.each([
      ['maturing', ['a-nova']],
      ['available', ['a-velha']],
      ['paid', ['a-paga']],
      ['all', ['a-nova', 'a-velha', 'a-paga']],
    ])('state=%s', async (state, ids) => {
      const { body } = await get('dona-alfa', `/commissions?state=${state}`).expect(200);
      expect(body.items.map((item: Row) => item.id)).toEqual(ids);
      expect(body.total).toBe(ids.length);
    });

    it('não vê as da outra afiliada, nem dado inteiro do cliente', async () => {
      const { text } = await get('dona-alfa', '/commissions').expect(200);
      expect(text).not.toContain('b-dela');
      expect(text).not.toContain('pay-');
      expect(text).not.toContain('assinante.cliente@exemplo.test');
      expect(text).not.toContain('Souza');
      const beta = await get('dona-beta', '/commissions').expect(200);
      expect(beta.body.items.map((item: Row) => item.id)).toEqual(['b-dela']);
    });

    it('página fora do limite vem vazia; situação desconhecida = 400', async () => {
      const { body } = await get('dona-alfa', '/commissions?page=50').expect(200);
      expect(body).toEqual({ items: [], total: 3, page: 50, perPage: 20 });
      await get('dona-alfa', '/commissions?state=denied').expect(400);
    });
  });

  describe('GET me/payouts', () => {
    it('agrupa por dia do pagamento e moeda; US$ e R$ nunca se somam', async () => {
      const paidRow = { status: 'PAID', commissionCents: 100 };
      database.earn('p1', 'aff-alfa', 'assinante', { ...paidRow, paidAt: utc('2026-11-10T12:00:00'), createdAt: utc('2026-09-01T00:00:00') });
      database.earn('p2', 'aff-alfa', 'cancelou', { ...paidRow, paidAt: utc('2026-11-10T23:59:00'), createdAt: utc('2026-10-05T00:00:00') });
      database.earn('p3', 'aff-alfa', 'cancelou', { ...paidRow, paidAt: utc('2026-11-10T12:00:00'), createdAt: utc('2026-09-20T00:00:00'), currency: 'BRL', commissionCents: 900 });
      // antigas, sem moeda: uma em real, outra em dólar (a de dólar cai no mesmo pagamento de p1 e p2)
      database.earn('p4', 'aff-alfa', 'cancelou', { ...paidRow, paidAt: utc('2026-11-10T12:00:00'), createdAt: utc('2026-08-01T00:00:00'), currency: null, paymentCurrency: 'USD', commissionCents: 7 });
      database.earn('p5', 'aff-alfa', 'cancelou', { ...paidRow, paidAt: utc('2026-10-01T12:00:00'), createdAt: utc('2026-07-01T00:00:00'), currency: null, paymentCurrency: 'BRL', commissionCents: 50 });
      database.earn('b', 'aff-beta', 'da-beta', { ...paidRow, paidAt: utc('2026-11-10T12:00:00') });

      const { body } = await get('dona-alfa', '/payouts').expect(200);
      expect(body.next).toEqual([]);
      expect(body.items).toEqual([
        { key: expect.any(String), status: 'paid', amountCents: 207, currency: 'USD', periodFrom: '2026-08-01T00:00:00.000Z', periodTo: '2026-10-05T00:00:00.000Z', paidAt: '2026-11-10T23:59:00.000Z', commissions: 3 },
        { key: expect.any(String), status: 'paid', amountCents: 900, currency: 'BRL', periodFrom: '2026-09-20T00:00:00.000Z', periodTo: '2026-09-20T00:00:00.000Z', paidAt: '2026-11-10T12:00:00.000Z', commissions: 1 },
        { key: expect.any(String), status: 'paid', amountCents: 50, currency: 'BRL', periodFrom: '2026-07-01T00:00:00.000Z', periodTo: '2026-07-01T00:00:00.000Z', paidAt: '2026-10-01T12:00:00.000Z', commissions: 1 },
      ]);
      expect(new Set(body.items.map((item: Row) => item.key)).size).toBe(3);
    });

    it('o que falta receber sai por moeda, maduro separado do que ainda espera', async () => {
      database.earn('n1', 'aff-alfa', 'assinante', { createdAt: daysAgo(40), commissionCents: 300 });
      database.earn('n2', 'aff-alfa', 'assinante', { createdAt: daysAgo(3), commissionCents: 20 });
      database.earn('n3', 'aff-alfa', 'assinante', { createdAt: daysAgo(3), commissionCents: 9, currency: null, paymentCurrency: 'BRL' });
      // moeda que já foi toda paga não aparece como "a receber"
      database.earn('n4', 'aff-alfa', 'assinante', { createdAt: daysAgo(90), status: 'PAID', paidAt: daysAgo(1), currency: 'EUR' });

      const { body } = await get('dona-alfa', '/payouts').expect(200);
      expect(body.next).toEqual([
        { currency: 'USD', dueCents: 300, maturingCents: 20 },
        { currency: 'BRL', dueCents: 0, maturingCents: 9 },
      ]);
    });
  });

  describe('GET me/reports', () => {
    beforeEach(() => {
      const origin = (id: string, utmMedium: string, createdAt: Date) =>
        Object.assign(database.users.find((user) => user.id === id)!, { utmSource: 'aff', utmMedium, createdAt });
      origin('assinante', 'x', utc('2026-11-02T01:00:00'));
      origin('cancelou', 'tg', utc('2026-08-01T00:00:00'));

      database.click('ALFA', 'x', utc('2026-11-01T00:00:00'));
      database.click('ALFA', 'x', utc('2026-11-03T23:59:59'));
      database.click('ALFA', 'link', utc('2026-11-04T00:00:00')); // fora: to é inclusivo até 03/11
      database.click('BETA', 'x', utc('2026-11-02T00:00:00'));

      database.earn('e1', 'aff-alfa', 'assinante', { createdAt: utc('2026-11-02T05:00:00'), commissionCents: 300 });
      database.earn('e2', 'aff-alfa', 'assinante', { createdAt: utc('2026-11-03T05:00:00'), commissionCents: 50, currency: null, paymentCurrency: 'BRL' });
      // cliente antigo que renovou: dinheiro entra, cliente novo não
      database.earn('e3', 'aff-alfa', 'cancelou', { createdAt: utc('2026-08-02T00:00:00'), commissionCents: 1 });
      database.earn('e4', 'aff-alfa', 'cancelou', { createdAt: utc('2026-11-03T06:00:00'), commissionCents: 40 });
      // 2º nível: dinheiro entra, cliente não
      database.earn('e5', 'aff-alfa', 'da-beta', { createdAt: utc('2026-11-03T07:00:00'), commissionCents: 5, level: 2 });
      database.earn('e6', 'aff-beta', 'da-beta', { createdAt: utc('2026-11-03T07:00:00'), commissionCents: 999 });
    });

    it('por dia, com os dias parados em zero e as moedas separadas', async () => {
      const { body } = await get('dona-alfa', '/reports?from=2026-11-01&to=2026-11-03').expect(200);
      expect(body.totals).toEqual({
        clicks: 2,
        referrals: 1,
        customers: 1,
        earnings: [
          { currency: 'BRL', cents: 50 },
          { currency: 'USD', cents: 345 },
        ],
      });
      expect(body.series).toEqual([
        { date: '2026-11-01', clicks: 1, referrals: 0, customers: 0, earnings: [{ currency: 'BRL', cents: 0 }, { currency: 'USD', cents: 0 }] },
        { date: '2026-11-02', clicks: 0, referrals: 1, customers: 1, earnings: [{ currency: 'BRL', cents: 0 }, { currency: 'USD', cents: 300 }] },
        { date: '2026-11-03', clicks: 1, referrals: 0, customers: 0, earnings: [{ currency: 'BRL', cents: 50 }, { currency: 'USD', cents: 45 }] },
      ]);
      expect(body.sources).toEqual([
        { source: 'x', clicks: 2, referrals: 1, customers: 1, earnings: [{ currency: 'BRL', cents: 50 }, { currency: 'USD', cents: 300 }] },
        { source: 'level2', clicks: 0, referrals: 0, customers: 0, earnings: [{ currency: 'USD', cents: 5 }] },
        { source: 'tg', clicks: 0, referrals: 0, customers: 0, earnings: [{ currency: 'USD', cents: 40 }] },
      ]);
    });

    it('por mês', async () => {
      const { body } = await get('dona-alfa', '/reports?from=2026-08-01&to=2026-11-30&groupBy=month').expect(200);
      expect(body.series.map((row: Row) => [row.date, row.clicks, row.customers])).toEqual([
        ['2026-08', 0, 1],
        ['2026-09', 0, 0],
        ['2026-10', 0, 0],
        ['2026-11', 3, 1],
      ]);
    });

    it('366 dias passa; período vazio sai zerado', async () => {
      const { body } = await get('dona-alfa', '/reports?from=2024-01-01&to=2024-12-31').expect(200);
      expect(body.series).toHaveLength(366);
      expect(body.totals).toEqual({ clicks: 0, referrals: 0, customers: 0, earnings: [] });
      expect(body.sources).toEqual([]);
    });

    it('mais cliques que um lote: o banco conta por dia, sem trazer nenhuma linha', async () => {
      const fill = (count: number, net: string, from: number) => {
        for (let i = 0; i < count; i++) database.click('ALFA', net, new Date(from + i));
      };
      fill(4000, 'ig', Date.UTC(2026, 4, 1));
      fill(3000, 'x', Date.UTC(2026, 4, 3, 23, 59, 0));
      fill(7, 'ig', Date.UTC(2026, 4, 4)); // fora do período
      const { body } = await get('dona-alfa', '/reports?from=2026-05-01&to=2026-05-03').expect(200);
      expect(body.totals.clicks).toBe(7000);
      expect(body.series.map((row: Row) => [row.date, row.clicks])).toEqual([
        ['2026-05-01', 4000],
        ['2026-05-02', 0],
        ['2026-05-03', 3000],
      ]);
      expect(body.sources.map((row: Row) => [row.source, row.clicks])).toEqual([
        ['ig', 4000],
        ['x', 3000],
      ]);
      expect(prisma.analyticsEvent.findMany).not.toHaveBeenCalled();

      const byMonth = await get('dona-alfa', '/reports?from=2026-04-15&to=2026-05-03&groupBy=month').expect(200);
      expect(byMonth.body.series.map((row: Row) => [row.date, row.clicks])).toEqual([
        ['2026-04', 0],
        ['2026-05', 7000],
      ]);
    });

    it.each([
      ['from=2026-11-03&to=2026-11-01'],
      ['from=2026-02-30&to=2026-03-10'],
      ['from=2025-11-01&to=2026-11-02'],
      ['from=2026-11-01'],
      ['from=01/11/2026&to=2026-11-03'],
      ['from=2026-11-01&to=2026-11-03&groupBy=hour'],
    ])('?%s = 400', async (qs) => {
      await get('dona-alfa', `/reports?${qs}`).expect(400);
      expect(prisma.analyticsEvent.findMany).not.toHaveBeenCalled();
    });
  });

  describe('Pack 300+ Prompts (vendas que o cockpit manda)', () => {
    beforeEach(() => {
      database.earn('a-nova', 'aff-alfa', 'assinante', { createdAt: daysAgo(3), commissionCents: 300 });
      database.earn('a-velha', 'aff-alfa', 'assinante', { createdAt: daysAgo(40), commissionCents: 400 });
      database.packSale('k-nova', 'aff-alfa', { approvedAt: daysAgo(1), buyerRef: 'comprador-um' });
      database.packSale('k-madura', 'aff-alfa', { approvedAt: daysAgo(10), status: 'AVAILABLE', buyerRef: 'comprador-um' });
      database.packSale('k-paga', 'aff-alfa', {
        approvedAt: daysAgo(24),
        status: 'PAID',
        paidAt: daysAgo(4),
        currency: 'BRL',
        saleAmountCents: 4990,
        netAmountCents: 4400,
        commissionCents: 1540,
        buyerRef: 'comprador-dois',
      });
      database.packSale('k-estorno', 'aff-alfa', { approvedAt: daysAgo(2), status: 'REVERSED', buyerRef: 'comprador-tres' });
      database.packSale('k-beta', 'aff-beta', { approvedAt: daysAgo(1) });
    });

    const ORDER = ['pack_k-nova', 'pack_k-estorno', 'a-nova', 'pack_k-madura', 'pack_k-paga', 'a-velha'];

    it('GET me: resumo do Pack por moeda, totais somados e a venda na lista de comissões', async () => {
      const { body } = await get('dona-alfa', '').expect(200);
      expect(body.summary.pack).toEqual({
        percent: 35,
        sales: 3,
        customers: 2,
        byCurrency: expect.arrayContaining([
          { currency: 'USD', sales: 2, totalRevenueCents: 2000, totalCommissionCents: 700, pendingCommissionCents: 700, availableCommissionCents: 350, maturingCommissionCents: 350, paidCommissionCents: 0 },
          { currency: 'BRL', sales: 1, totalRevenueCents: 4400, totalCommissionCents: 1540, pendingCommissionCents: 0, availableCommissionCents: 0, maturingCommissionCents: 0, paidCommissionCents: 1540 },
        ]),
      });
      expect(body.summary.pack.byCurrency).toHaveLength(2);
      // 1 cliente da plataforma + 2 compradores do Pack (o estorno não conta)
      expect(body.summary.payingUsers).toBe(3);
      const usd = body.summary.byCurrency.find((entry: Row) => entry.currency === 'USD');
      expect(usd).toMatchObject({ totalCommissionCents: 1400, availableCommissionCents: 750, maturingCommissionCents: 650, paidCommissionCents: 0 });
      const brl = body.summary.byCurrency.find((entry: Row) => entry.currency === 'BRL');
      expect(brl).toMatchObject({ totalCommissionCents: 1540, paidCommissionCents: 1540, pendingCommissionCents: 0 });

      expect(body.earnings.map((item: Row) => item.id)).toEqual(ORDER);
      expect(body.earnings[0]).toEqual({
        id: 'pack_k-nova',
        kind: 'prompt_pack',
        product: 'Pack 300+ Prompts',
        amountCents: 1000,
        saleAmountCents: 1299,
        commissionCents: 350,
        commissionPercent: 35,
        currency: 'USD',
        status: 'MATURING',
        paidAt: null,
        createdAt: expect.any(String),
        level: 1,
        user: null,
        payment: null,
      });
    });

    it('GET me/stats: comprador do Pack conta como cliente, uma vez só', async () => {
      const { body } = await get('dona-alfa', '/stats').expect(200);
      expect(body.customers).toBe(3);
    });

    it('GET me/commissions: junta com a plataforma da mais nova para a mais antiga, pagina e filtra', async () => {
      const all = await get('dona-alfa', '/commissions').expect(200);
      expect(all.body).toMatchObject({ total: 6, page: 1, perPage: 20 });
      expect(all.body.items.map((item: Row) => item.id)).toEqual(ORDER);

      const pages: string[][] = [];
      for (const page of [1, 2, 3, 4]) {
        const { body } = await get('dona-alfa', `/commissions?perPage=2&page=${page}`).expect(200);
        expect(body.total).toBe(6);
        pages.push(body.items.map((item: Row) => item.id));
      }
      expect(pages).toEqual([ORDER.slice(0, 2), ORDER.slice(2, 4), ORDER.slice(4, 6), []]);

      for (const [state, ids] of [
        ['maturing', ['pack_k-nova', 'a-nova']],
        ['available', ['pack_k-madura', 'a-velha']],
        ['paid', ['pack_k-paga']],
      ] as const) {
        const { body } = await get('dona-alfa', `/commissions?state=${state}`).expect(200);
        expect(body.items.map((item: Row) => item.id)).toEqual(ids);
        expect(body.total).toBe(ids.length);
      }
    });

    it('cada afiliada só vê o Pack dela, sem comprador nem id interno', async () => {
      const { text } = await get('dona-alfa', '/commissions').expect(200);
      expect(text).not.toContain('k-beta');
      expect(text).not.toContain('comprador-');
      expect(text).not.toContain('aff-alfa');
      const beta = await get('dona-beta', '/commissions').expect(200);
      expect(beta.body.items.map((item: Row) => item.id)).toEqual(['pack_k-beta']);
    });

    it('GET me/payouts: Pack pago vira pagamento; o que falta receber soma Pack e plataforma por moeda', async () => {
      const { body } = await get('dona-alfa', '/payouts').expect(200);
      const paga = database.packSales.find((row) => row.saleRef === 'k-paga')!;
      expect(body.items).toEqual([
        {
          key: expect.any(String),
          status: 'paid',
          amountCents: 1540,
          currency: 'BRL',
          periodFrom: paga.approvedAt.toISOString(),
          periodTo: paga.approvedAt.toISOString(),
          paidAt: paga.paidAt.toISOString(),
          commissions: 1,
        },
      ]);
      expect(body.next).toEqual([{ currency: 'USD', dueCents: 750, maturingCents: 650 }]);
    });

    it('GET me/reports: Pack entra na rede "pack" e o comprador é cliente novo na 1ª compra', async () => {
      database.packSales.splice(0, database.packSales.length);
      database.packSale('r1', 'aff-alfa', { approvedAt: utc('2026-11-02T08:00:00'), buyerRef: 'comprador-r' });
      database.packSale('r2', 'aff-alfa', { approvedAt: utc('2026-11-03T08:00:00'), buyerRef: 'comprador-r', currency: 'BRL', saleAmountCents: 500, netAmountCents: 400, commissionCents: 100 });
      database.packSale('r3', 'aff-alfa', { approvedAt: utc('2026-11-02T09:00:00'), status: 'REVERSED', buyerRef: 'comprador-x' });

      const { body } = await get('dona-alfa', '/reports?from=2026-11-01&to=2026-11-03').expect(200);
      expect(body.totals.customers).toBe(1);
      const pack = body.sources.find((row: Row) => row.source === 'pack');
      expect(pack).toMatchObject({ clicks: 0, referrals: 0, customers: 1 });
      expect(pack.earnings).toEqual(expect.arrayContaining([{ currency: 'USD', cents: 350 }, { currency: 'BRL', cents: 100 }]));
      expect(pack.earnings).toHaveLength(2);
    });

    describe('PUT admin/affiliates/pack-sales', () => {
      const put = (role: string, body: Row) =>
        request(app.getHttpServer())
          .put('/api/v1/admin/affiliates/pack-sales')
          .set('authorization', `Bearer ${new JwtService({}).sign({ sub: 'dona-alfa', email: 'x@exemplo.test', role }, { secret: JWT_SECRET, expiresIn: 900 })}`)
          .send(body);
      const item = (extra: Row = {}) => ({
        saleRef: 'a'.repeat(24),
        buyerRef: null,
        affiliateCode: 'ALFA',
        currency: 'USD',
        saleAmountCents: 1299,
        netAmountCents: 1000,
        commissionPercent: 35,
        commissionCents: 350,
        status: 'MATURING',
        approvedAt: '2026-12-05T10:00:00.000Z',
        paidAt: null,
        ...extra,
      });

      it('só o admin chama', async () => {
        await put('USER', { sales: [item()] }).expect(403);
      });

      it.each([
        ['pago sem data de pagamento', { status: 'PAID' }],
        ['status fora da lista', { status: 'PENDING' }],
        ['moeda fora da lista', { currency: 'EUR' }],
        ['saleRef que não é o hash opaco', { saleRef: 'venda-123' }],
        ['valor negativo', { commissionCents: -1 }],
        ['data que não é ISO', { approvedAt: '05/12/2026' }],
      ])('%s = 400', async (_label, extra) => {
        await put('ADMIN', { sales: [item(extra)] }).expect(400);
      });
    });
  });
});
