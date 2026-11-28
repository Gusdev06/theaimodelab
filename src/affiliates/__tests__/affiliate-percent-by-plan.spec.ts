import {
  AFFILIATE_PERCENT_CAP_BY_PRODUCT,
  affiliateProductKey,
  directCapWithSecondLevel,
  packZeroLossCapPercent,
  parseAffiliatePercentByPlan,
  resolveEffectiveAffiliatePercent,
} from '../affiliate-percent-by-plan';

describe('AFFILIATE_PERCENT_BY_PLAN (L05)', () => {
  describe('flag off (env vazia): igual a hoje', () => {
    it.each([undefined, null, '', '   '])('env %p devolve tabela vazia', (raw) => {
      expect(parseAffiliatePercentByPlan(raw).size).toBe(0);
    });

    it('sem tabela, qualquer produto usa o percentual do afiliado', () => {
      const empty = parseAffiliatePercentByPlan('');
      for (const ref of [
        { paymentType: 'CREDIT_PURCHASE' },
        { paymentType: 'SUBSCRIPTION', planSlug: 'creator', billingInterval: 'month' },
        { paymentType: 'SUBSCRIPTION', planSlug: 'studio', billingInterval: 'month' },
      ]) {
        expect(resolveEffectiveAffiliatePercent(20, empty, ref)).toEqual(
          expect.objectContaining({ percent: 20, source: 'affiliate' }),
        );
      }
    });
  });

  describe('leitura da env', () => {
    it('aceita produto:percentual separado por vírgula, ignorando lixo', () => {
      const table = parseAffiliatePercentByPlan('pack:40, creator:25,pro=15;advanced:0 lixo studio:abc agency:120');
      expect(Object.fromEntries(table)).toEqual({ pack: 40, creator: 25, pro: 15, advanced: 0 });
    });

    it('aceita o anual como <slug>:year:<pct>', () => {
      expect(parseAffiliatePercentByPlan('creator:year:10').get('creator:year')).toBe(10);
    });
  });

  describe('chave do produto', () => {
    it('compra de créditos = pack', () => {
      expect(affiliateProductKey({ paymentType: 'CREDIT_PURCHASE' })).toBe('pack');
    });
    it('mensal = slug; anual = base:year', () => {
      expect(affiliateProductKey({ paymentType: 'SUBSCRIPTION', planSlug: 'creator', billingInterval: 'month' })).toBe('creator');
      expect(
        affiliateProductKey({ paymentType: 'SUBSCRIPTION', planSlug: 'creator-annual', basePlanSlug: 'creator', billingInterval: 'year' }),
      ).toBe('creator:year');
    });
    it('sem plano = desconhecido', () => {
      expect(affiliateProductKey({ paymentType: 'SUBSCRIPTION' })).toBeNull();
    });
  });

  describe('flag on: comissão por produto com teto de prejuízo zero', () => {
    const table = parseAffiliatePercentByPlan('pack:40,creator:25,pro:15,advanced:0,studio:0');

    // pack isca US$ 12,99 / 2.000 créditos, líquido padrão Stripe (12,99 − 3,99% − 0,39)
    const iscaCap = packZeroLossCapPercent({ amountCents: 1299, netCents: 1208, credits: 2000, currency: 'USD' });

    it('pack 40% e Creator 25% (os números da página)', () => {
      expect(
        resolveEffectiveAffiliatePercent(20, table, { paymentType: 'CREDIT_PURCHASE', packCapPercent: iscaCap }).percent,
      ).toBe(40);
      expect(
        resolveEffectiveAffiliatePercent(20, table, { paymentType: 'SUBSCRIPTION', planSlug: 'creator', billingInterval: 'month' }),
      ).toEqual({ percent: 25, source: 'by-plan', productKey: 'creator' });
    });

    it('Advanced e Studio zeram', () => {
      expect(resolveEffectiveAffiliatePercent(20, table, { paymentType: 'SUBSCRIPTION', planSlug: 'advanced' }).percent).toBe(0);
      expect(resolveEffectiveAffiliatePercent(20, table, { paymentType: 'SUBSCRIPTION', planSlug: 'studio' }).percent).toBe(0);
    });

    it('nunca passa do teto, mesmo com a env pedindo mais', () => {
      const greedy = parseAffiliatePercentByPlan('pack:70,creator:40,pro:40,advanced:40,studio:40');
      expect(
        resolveEffectiveAffiliatePercent(20, greedy, { paymentType: 'CREDIT_PURCHASE', packCapPercent: iscaCap }).percent,
      ).toBe(AFFILIATE_PERCENT_CAP_BY_PRODUCT.pack);
      expect(resolveEffectiveAffiliatePercent(20, greedy, { paymentType: 'SUBSCRIPTION', planSlug: 'creator' }).percent).toBe(27);
      expect(resolveEffectiveAffiliatePercent(20, greedy, { paymentType: 'SUBSCRIPTION', planSlug: 'pro' }).percent).toBe(19);
      expect(resolveEffectiveAffiliatePercent(20, greedy, { paymentType: 'SUBSCRIPTION', planSlug: 'advanced' }).percent).toBe(8);
      expect(resolveEffectiveAffiliatePercent(20, greedy, { paymentType: 'SUBSCRIPTION', planSlug: 'studio' }).percent).toBe(1);
    });

    it('produto sem teto conhecido (anual, agency) ou fora da lista segue com o do afiliado', () => {
      const withAnnual = parseAffiliatePercentByPlan('creator:year:30,agency:30');
      expect(
        resolveEffectiveAffiliatePercent(20, withAnnual, { paymentType: 'SUBSCRIPTION', planSlug: 'creator-annual', basePlanSlug: 'creator', billingInterval: 'year' }),
      ).toEqual(expect.objectContaining({ percent: 20, source: 'affiliate' }));
      expect(resolveEffectiveAffiliatePercent(20, withAnnual, { paymentType: 'SUBSCRIPTION', planSlug: 'agency' }).percent).toBe(20);
      expect(resolveEffectiveAffiliatePercent(30, table, { paymentType: 'SUBSCRIPTION', planSlug: 'basic' }).percent).toBe(30);
    });

    it('teto fecha a conta do pior caso (US$, preço de catálogo da matriz)', () => {
      // pack 12,99: margem 7,80 antes do afiliado; 40% sobre o bruto = 5,20 → sobra 2,60 > 0
      expect(7.8 - 12.99 * (AFFILIATE_PERCENT_CAP_BY_PRODUCT.pack / 100)).toBeGreaterThan(0);
    });
  });

  describe('pack: teto venda a venda (os pacotes grandes não aguentam 40%)', () => {
    const table = parseAffiliatePercentByPlan('pack:40');
    const worstMargin = (amount: number, credits: number) => amount - amount * 0.1 - 150 - amount * 0.06 - credits * 0.0805;
    const stripeNet = (amount: number) => amount - Math.round(amount * 0.0399) - 39;
    const ppNet = (amount: number) => Math.round(amount * 0.9);

    it.each([
      ['Plus', 1190, 5000],
      ['Turbo', 2490, 12000],
      ['Mega', 4690, 25000],
      ['Ultra', 7490, 42000],
      ['Max', 9990, 60000],
      ['isca', 1299, 2000],
    ])('%s: comissão nunca passa da margem do pior caso (Stripe e PP)', (_name, amount, credits) => {
      for (const net of [stripeNet(amount), ppNet(amount)]) {
        const cap = packZeroLossCapPercent({ amountCents: amount, netCents: net, credits, currency: 'USD' });
        const { percent } = resolveEffectiveAffiliatePercent(20, table, { paymentType: 'CREDIT_PURCHASE', packCapPercent: cap });
        expect(percent).toBeLessThanOrEqual(40);
        expect((net * percent) / 100).toBeLessThanOrEqual(worstMargin(amount, credits));
      }
    });

    it('Max 60k a US$ 99,90 cai para 35% (era 40%: −4,09 por venda)', () => {
      const cap = packZeroLossCapPercent({ amountCents: 9990, netCents: stripeNet(9990), credits: 60000, currency: 'USD' });
      expect(cap).toBe(35);
      expect(resolveEffectiveAffiliatePercent(20, table, { paymentType: 'CREDIT_PURCHASE', packCapPercent: cap }).percent).toBe(35);
    });

    it('margem negativa (pack grande em real) zera a comissão', () => {
      // Ultra R$ 199,90 com 42k créditos a 5,40: o custo do crédito já passa da margem
      expect(packZeroLossCapPercent({ amountCents: 19990, netCents: 19000, credits: 42000, currency: 'BRL', fxUsdBrl: 5.4 })).toBe(0);
    });

    it('sem dado do pack (moeda desconhecida, sem créditos) segue o percentual do afiliado, como hoje', () => {
      expect(packZeroLossCapPercent({ amountCents: 1299, netCents: 1208, credits: 2000, currency: 'GBP' })).toBeNull();
      expect(packZeroLossCapPercent({ amountCents: 0, netCents: 0, credits: 2000, currency: 'USD' })).toBeNull();
      expect(resolveEffectiveAffiliatePercent(20, table, { paymentType: 'CREDIT_PURCHASE', packCapPercent: null })).toEqual(
        expect.objectContaining({ percent: 20, source: 'affiliate' }),
      );
      expect(resolveEffectiveAffiliatePercent(20, table, { paymentType: 'CREDIT_PURCHASE' }).source).toBe('affiliate');
    });
  });

  describe('pré-pago de 30 dias usa a chave do mensal', () => {
    const table = parseAffiliatePercentByPlan('creator:25,pro:40');

    it('creator-30d = creator; pro-30d respeita o teto do Pro', () => {
      expect(affiliateProductKey({ paymentType: 'SUBSCRIPTION', planSlug: 'creator-30d', billingInterval: 'month' })).toBe('creator');
      expect(resolveEffectiveAffiliatePercent(20, table, { paymentType: 'SUBSCRIPTION', planSlug: 'creator-30d' })).toEqual({
        percent: 25,
        source: 'by-plan',
        productKey: 'creator',
      });
      expect(resolveEffectiveAffiliatePercent(20, table, { paymentType: 'SUBSCRIPTION', planSlug: 'pro-30d' }).percent).toBe(19);
    });

    it('pré-pago de 90 dias não tem teto aqui: regra de hoje', () => {
      expect(affiliateProductKey({ paymentType: 'SUBSCRIPTION', planSlug: 'creator-90d' })).toBe('creator-90d');
      expect(resolveEffectiveAffiliatePercent(20, table, { paymentType: 'SUBSCRIPTION', planSlug: 'creator-90d' }).source).toBe('affiliate');
    });
  });

  describe('2º nível pago por cima: direta + nível 2 cabem no teto', () => {
    it('sem 2º nível o teto é o mesmo', () => {
      expect(directCapWithSecondLevel(27, 0)).toBe(27);
      expect(directCapWithSecondLevel(27, null)).toBe(27);
    });

    it('Creator com 2º nível de 20%: direta cai para 22 (22 × 1,2 = 26,4 ≤ 27)', () => {
      const table = parseAffiliatePercentByPlan('creator:25');
      const { percent } = resolveEffectiveAffiliatePercent(20, table, {
        paymentType: 'SUBSCRIPTION',
        planSlug: 'creator',
        secondLevelPercent: 20,
      });
      expect(percent).toBe(22);
      expect(percent * 1.2).toBeLessThanOrEqual(AFFILIATE_PERCENT_CAP_BY_PRODUCT.creator);
    });

    it('pack com 2º nível: a soma não passa da margem', () => {
      const table = parseAffiliatePercentByPlan('pack:40');
      const net = 9990 - Math.round(9990 * 0.0399) - 39;
      const cap = packZeroLossCapPercent({ amountCents: 9990, netCents: net, credits: 60000, currency: 'USD' });
      const { percent } = resolveEffectiveAffiliatePercent(20, table, {
        paymentType: 'CREDIT_PURCHASE',
        packCapPercent: cap,
        secondLevelPercent: 20,
      });
      const direct = (net * percent) / 100;
      const total = direct + direct * 0.2;
      expect(total).toBeLessThanOrEqual(9990 - 999 - 150 - 599.4 - 4830);
    });

    it('lista pedindo menos que o teto não muda com o 2º nível', () => {
      const table = parseAffiliatePercentByPlan('pro:10');
      expect(
        resolveEffectiveAffiliatePercent(20, table, { paymentType: 'SUBSCRIPTION', planSlug: 'pro', secondLevelPercent: 10 }).percent,
      ).toBe(10);
    });
  });
});
