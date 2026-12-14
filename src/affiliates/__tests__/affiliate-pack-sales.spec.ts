import { BadRequestException } from '@nestjs/common';
import {
  AffiliatePayoutGroup,
  PackSaleInput,
  PackSaleRow,
  addPackPayouts,
  countPackCustomers,
  findPackSalesBodyError,
  mergeNewestFirstPage,
  packCurrencySlices,
  packEarningView,
  packReportRows,
  packSaleChanged,
  packStatusesForState,
  sortPayoutGroups,
  summarizePackSales,
  summarizePackTotals,
  toPackSaleRecord,
} from '../affiliate-pack-sales';
import { AffiliatesService } from '../affiliates.service';

/** Pack 300+ Prompts no painel: o cockpit manda a lista, a API só mostra. Dados fictícios. */

const at = (iso: string) => new Date(`${iso}Z`);

function sale(saleRef: string, extra: Partial<PackSaleRow> = {}): PackSaleRow {
  return {
    saleRef,
    buyerRef: null,
    currency: 'USD',
    saleAmountCents: 1299,
    netAmountCents: 1000,
    commissionPercent: 35,
    commissionCents: 350,
    status: 'MATURING',
    approvedAt: at('2026-12-05T10:00:00'),
    paidAt: null,
    ...extra,
  };
}

function input(saleRef: string, extra: Partial<PackSaleInput> = {}): PackSaleInput {
  return {
    saleRef,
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
  };
}

describe('Pack 300+ Prompts · contas do painel', () => {
  it('a venda vira item de comissão sem cliente nem pagamento, com o líquido como base', () => {
    expect(packEarningView(sale('a'.repeat(24), { currency: 'BRL' }))).toEqual({
      id: `pack_${'a'.repeat(24)}`,
      kind: 'prompt_pack',
      product: 'Pack 300+ Prompts',
      amountCents: 1000,
      saleAmountCents: 1299,
      commissionCents: 350,
      commissionPercent: 35,
      currency: 'BRL',
      status: 'MATURING',
      paidAt: null,
      createdAt: at('2026-12-05T10:00:00'),
      level: 1,
      user: null,
      payment: null,
    });
  });

  it('cancelada não soma em nada; mesmo comprador conta 1 cliente; sem comprador, cada venda é um', () => {
    const rows = [
      sale('r1', { buyerRef: 'b1' }),
      sale('r2', { buyerRef: 'b1', status: 'AVAILABLE' }),
      sale('r3', { status: 'PAID', paidAt: at('2026-12-10T12:00:00') }),
      sale('r4', { status: 'PAID', paidAt: at('2026-12-10T12:00:00') }),
      sale('r5', { buyerRef: 'b9', status: 'REVERSED' }),
    ];
    expect(countPackCustomers(rows)).toBe(3);
    expect(summarizePackTotals(rows)).toEqual({
      totalPayments: 4,
      payingUsers: 3,
      totalRevenueCents: 4000,
      totalCommissionCents: 1400,
      pendingCommissionCents: 700,
      availableCommissionCents: 350,
      maturingCommissionCents: 350,
      paidCommissionCents: 700,
    });
  });

  it('o resumo do Pack separa US$ e R$ e nunca soma as moedas', () => {
    const summary = summarizePackSales([
      sale('u1'),
      sale('u2', { status: 'AVAILABLE' }),
      sale('r1', { currency: 'BRL', saleAmountCents: 4990, netAmountCents: 4400, commissionCents: 1540, status: 'PAID', paidAt: at('2026-12-10T12:00:00') }),
      sale('x1', { status: 'REVERSED' }),
    ]);
    expect(summary).toMatchObject({ percent: 35, sales: 3, customers: 3 });
    const byCurrency = Object.fromEntries(summary.byCurrency.map((entry) => [entry.currency, entry]));
    expect(byCurrency.USD).toEqual({
      currency: 'USD',
      sales: 2,
      totalRevenueCents: 2000,
      totalCommissionCents: 700,
      pendingCommissionCents: 700,
      availableCommissionCents: 350,
      maturingCommissionCents: 350,
      paidCommissionCents: 0,
    });
    expect(byCurrency.BRL).toMatchObject({ sales: 1, totalCommissionCents: 1540, paidCommissionCents: 1540, pendingCommissionCents: 0 });
  });

  it('as fatias por moeda seguem a régua da plataforma: a receber = pendente madura', () => {
    expect(packCurrencySlices([sale('m'), sale('a', { status: 'AVAILABLE' }), sale('p', { status: 'PAID' }), sale('x', { status: 'REVERSED' })])).toEqual([
      { currency: 'USD', status: 'PENDING', matured: false, amountCents: 1000, commissionCents: 350 },
      { currency: 'USD', status: 'PENDING', matured: true, amountCents: 1000, commissionCents: 350 },
      { currency: 'USD', status: 'PAID', matured: false, amountCents: 1000, commissionCents: 350 },
    ]);
  });

  it.each([
    ['all', null],
    ['maturing', ['MATURING']],
    ['available', ['AVAILABLE']],
    ['paid', ['PAID']],
  ] as const)('filtro %s → status do Pack', (state, statuses) => {
    expect(packStatusesForState(state)).toEqual(statuses);
  });

  describe('junção paginada (plataforma × Pack)', () => {
    const item = (id: string, iso: string) => ({ id, createdAt: at(iso) });
    const platform = [item('p1', '2026-12-09T00:00:00'), item('p2', '2026-12-07T00:00:00'), item('p3', '2026-12-01T00:00:00')];
    const pack = [item('k1', '2026-12-08T00:00:00'), item('k2', '2026-12-07T00:00:00'), item('k3', '2026-11-30T00:00:00')];

    it('da mais nova para a mais antiga; no mesmo instante, a da plataforma vem antes', () => {
      expect(mergeNewestFirstPage(platform, pack, 1, 10).map((row) => row.id)).toEqual(['p1', 'k1', 'p2', 'k2', 'p3', 'k3']);
    });

    it('as páginas não repetem nem pulam; fora do limite vem vazia', () => {
      const pages = [1, 2, 3].map((page) => mergeNewestFirstPage(platform, pack, page, 2).map((row) => row.id));
      expect(pages).toEqual([['p1', 'k1'], ['p2', 'k2'], ['p3', 'k3']]);
      expect(mergeNewestFirstPage(platform, pack, 4, 2)).toEqual([]);
    });

    it('sem Pack, é a lista da plataforma igual', () => {
      expect(mergeNewestFirstPage(platform, [], 1, 2).map((row) => row.id)).toEqual(['p1', 'p2']);
    });
  });

  describe('pagamentos', () => {
    it('Pack pago soma no pagamento da plataforma do mesmo dia (UTC) e moeda; outra moeda ou dia = outro grupo', () => {
      const groups = new Map<string, AffiliatePayoutGroup>([
        ['2026-12-10:USD', { currency: 'USD', amountCents: 500, periodFrom: at('2026-11-01T00:00:00'), periodTo: at('2026-11-20T00:00:00'), paidAt: at('2026-12-10T09:00:00'), commissions: 2 }],
      ]);
      addPackPayouts(groups, [
        sale('a', { status: 'PAID', paidAt: at('2026-12-10T18:00:00'), approvedAt: at('2026-12-01T19:00:00') }),
        sale('b', { status: 'PAID', paidAt: at('2026-12-10T18:00:00'), currency: 'BRL', commissionCents: 1540 }),
        sale('c', { status: 'PAID', paidAt: at('2026-11-10T12:00:00'), approvedAt: at('2026-10-30T00:00:00') }),
        sale('d', { status: 'AVAILABLE' }),
        sale('e', { status: 'REVERSED', paidAt: at('2026-12-10T18:00:00') }),
        sale('f', { status: 'PAID', paidAt: null }),
      ]);
      expect(sortPayoutGroups(groups.values())).toEqual([
        { currency: 'BRL', amountCents: 1540, periodFrom: at('2026-12-05T10:00:00'), periodTo: at('2026-12-05T10:00:00'), paidAt: at('2026-12-10T18:00:00'), commissions: 1 },
        { currency: 'USD', amountCents: 850, periodFrom: at('2026-11-01T00:00:00'), periodTo: at('2026-12-01T19:00:00'), paidAt: at('2026-12-10T18:00:00'), commissions: 3 },
        { currency: 'USD', amountCents: 350, periodFrom: at('2026-10-30T00:00:00'), periodTo: at('2026-10-30T00:00:00'), paidAt: at('2026-11-10T12:00:00'), commissions: 1 },
      ]);
    });
  });

  describe('relatório', () => {
    const period = { start: at('2026-12-01T00:00:00'), end: at('2026-12-08T00:00:00') };

    it('ganho na rede pack só no período; cliente novo só na 1ª compra do comprador', () => {
      const report = packReportRows(
        [
          sale('antiga', { buyerRef: 'b1', approvedAt: at('2026-11-20T00:00:00') }),
          sale('recompra', { buyerRef: 'b1', approvedAt: at('2026-12-02T00:00:00') }),
          sale('nova', { buyerRef: 'b2', approvedAt: at('2026-12-03T00:00:00'), currency: 'BRL' }),
          sale('depois', { buyerRef: 'b3', approvedAt: at('2026-12-08T00:00:00') }),
          sale('cancelada', { buyerRef: 'b4', approvedAt: at('2026-12-04T00:00:00'), status: 'REVERSED' }),
        ],
        period,
      );
      expect(report.earnings).toEqual([
        { createdAt: at('2026-12-02T00:00:00'), commissionCents: 350, currency: 'USD', level: 1, userId: 'pack:b1', payment: null, user: { utmSource: 'aff', utmMedium: 'pack' } },
        { createdAt: at('2026-12-03T00:00:00'), commissionCents: 350, currency: 'BRL', level: 1, userId: 'pack:b2', payment: null, user: { utmSource: 'aff', utmMedium: 'pack' } },
      ]);
      expect(report.newCustomers).toEqual([{ userId: 'pack:b2', firstEarningAt: at('2026-12-03T00:00:00') }]);
    });
  });

  describe('corpo da sincronização', () => {
    it('saleRef repetido e comissão acima do líquido (ou líquido acima do bruto) são recusados', () => {
      expect(findPackSalesBodyError([input('a'), input('b')])).toBeNull();
      expect(findPackSalesBodyError([input('a'), input('a')])).toContain('repetido');
      expect(findPackSalesBodyError([input('a', { commissionCents: 1001 })])).toContain('comissão');
      expect(findPackSalesBodyError([input('a', { netAmountCents: 1300 })])).toContain('comissão');
      expect(findPackSalesBodyError([input('a', { commissionCents: 1000 })])).toBeNull();
    });

    it('só a linha que mudou é regravada', () => {
      const stored = toPackSaleRecord(input('a'), 'aff-1');
      expect(packSaleChanged(stored, toPackSaleRecord(input('a'), 'aff-1'))).toBe(false);
      expect(packSaleChanged(stored, toPackSaleRecord(input('a', { status: 'AVAILABLE' }), 'aff-1'))).toBe(true);
      expect(packSaleChanged(stored, toPackSaleRecord(input('a'), 'aff-2'))).toBe(true);
      expect(packSaleChanged(stored, toPackSaleRecord(input('a', { paidAt: '2026-12-10T12:00:00.000Z', status: 'PAID' }), 'aff-1'))).toBe(true);
      expect(packSaleChanged(stored, toPackSaleRecord(input('a', { buyerRef: 'b'.repeat(24) }), 'aff-1'))).toBe(true);
    });
  });
});

describe('PUT admin/affiliates/pack-sales (syncPackSales)', () => {
  type Stored = ReturnType<typeof toPackSaleRecord>;

  function setup(affiliates: Array<{ id: string; code: string }>, stored: Stored[] = []) {
    const rows = [...stored];
    const tx = {
      affiliate: {
        findMany: jest.fn(async ({ where }: any) => {
          const wanted = where.OR.map((clause: any) => clause.code.equals.toUpperCase());
          return affiliates.filter((affiliate) => wanted.includes(affiliate.code.toUpperCase()));
        }),
      },
      affiliatePackSale: {
        count: jest.fn(async () => rows.length),
        findMany: jest.fn(async ({ where }: any) => rows.filter((row) => where.saleRef.in.includes(row.saleRef))),
        createMany: jest.fn(async ({ data }: any) => {
          rows.push(...data);
          return { count: data.length };
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const index = rows.findIndex((row) => row.saleRef === where.saleRef);
          rows[index] = { ...rows[index], ...data };
          return rows[index];
        }),
        deleteMany: jest.fn(async ({ where }: any) => {
          const keep = rows.filter((row) => where.saleRef.notIn.includes(row.saleRef));
          const count = rows.length - keep.length;
          rows.splice(0, rows.length, ...keep);
          return { count };
        }),
      },
    };
    const prisma = { $transaction: jest.fn(async (run: (client: typeof tx) => unknown) => run(tx)) };
    const service = new AffiliatesService(prisma as never, {} as never, {} as never);
    return { service, rows, tx };
  }

  const AFFILIATES = [
    { id: 'aff-alfa', code: 'ALFA' },
    { id: 'aff-beta', code: 'BETA' },
  ];

  it('grava as novas, regrava só a que mudou e apaga a que saiu da lista (replace)', async () => {
    const { service, rows, tx } = setup(AFFILIATES, [
      toPackSaleRecord(input('igual'), 'aff-alfa'),
      toPackSaleRecord(input('mudou'), 'aff-alfa'),
      toPackSaleRecord(input('saiu'), 'aff-beta'),
    ]);

    const result = await service.syncPackSales({
      sales: [input('igual'), input('mudou', { status: 'AVAILABLE' }), input('nova', { affiliateCode: 'beta' })],
      replace: true,
    } as never);

    expect(result).toEqual({ received: 3, upserted: 3, deleted: 1, unknownCodes: [] });
    expect(tx.affiliatePackSale.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ saleRef: 'nova', affiliateId: 'aff-beta' })] });
    expect(tx.affiliatePackSale.update).toHaveBeenCalledTimes(1);
    expect(tx.affiliatePackSale.update).toHaveBeenCalledWith(expect.objectContaining({ where: { saleRef: 'mudou' } }));
    expect(rows.map((row) => [row.saleRef, row.status]).sort()).toEqual([
      ['igual', 'MATURING'],
      ['mudou', 'AVAILABLE'],
      ['nova', 'MATURING'],
    ]);
  });

  it('código sem afiliada pula a venda e volta em unknownCodes; sem replace, nada se apaga', async () => {
    const { service, rows, tx } = setup(AFFILIATES, [toPackSaleRecord(input('velha'), 'aff-alfa')]);

    const result = await service.syncPackSales({ sales: [input('x1', { affiliateCode: 'NINGUEM' }), input('x2')] } as never);

    expect(result).toEqual({ received: 2, upserted: 1, deleted: 0, unknownCodes: ['NINGUEM'] });
    expect(tx.affiliatePackSale.deleteMany).not.toHaveBeenCalled();
    expect(rows.map((row) => row.saleRef).sort()).toEqual(['velha', 'x2']);
  });

  it('lista vazia com replace não apaga a tabela sem allowEmpty', async () => {
    const { service, rows } = setup(AFFILIATES, [toPackSaleRecord(input('velha'), 'aff-alfa')]);

    await expect(service.syncPackSales({ sales: [], replace: true } as never)).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.syncPackSales({ sales: [input('so-desconhecida', { affiliateCode: 'NINGUEM' })], replace: true } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(rows).toHaveLength(1);

    const result = await service.syncPackSales({ sales: [], replace: true, allowEmpty: true } as never);
    expect(result).toEqual({ received: 0, upserted: 0, deleted: 1, unknownCodes: [] });
    expect(rows).toHaveLength(0);
  });

  it('lista vazia numa tabela vazia passa sem allowEmpty (nada a perder)', async () => {
    const { service } = setup(AFFILIATES);
    await expect(service.syncPackSales({ sales: [], replace: true } as never)).resolves.toEqual({ received: 0, upserted: 0, deleted: 0, unknownCodes: [] });
  });

  it('corpo inválido (saleRef repetido) é recusado antes de abrir a transação', async () => {
    const { service, tx } = setup(AFFILIATES);
    await expect(service.syncPackSales({ sales: [input('a'), input('a')], replace: true } as never)).rejects.toBeInstanceOf(BadRequestException);
    expect(tx.affiliate.findMany).not.toHaveBeenCalled();
  });
});
