import { affiliatePayoutCapsEnabled, affiliatePayoutRule } from '../affiliate-payout-policy';

describe('affiliatePayoutRule · a mesma tabela do fechamento (cockpit)', () => {
  it.each([
    ['SUBSCRIPTION', 1490, 'USD', 'creator-entrada', 18, 1192],
    ['SUBSCRIPTION', 1990, 'USD', 'creator', 19, 1592],
    ['SUBSCRIPTION', 3990, 'USD', 'pro', 10, 3192],
    ['SUBSCRIPTION', 5490, 'USD', 'advanced', 0, 4392],
    ['SUBSCRIPTION', 7990, 'USD', 'studio', 0, 6392],
    ['SUBSCRIPTION', 6990, 'BRL', 'creator-entrada', 14, 6571],
    ['SUBSCRIPTION', 9089, 'BRL', 'creator', 14, 8544],
    ['SUBSCRIPTION', 18089, 'BRL', 'pro', 4, 17004],
    ['SUBSCRIPTION', 6089, 'BRL', 'basic', 17, 5724],
    ['CREDIT_PURCHASE', 500, 'USD', 'mini', 15, 400],
    ['CREDIT_PURCHASE', 1190, 'USD', 'plus', 40, 952],
    ['CREDIT_PURCHASE', 9990, 'usd', 'max', 30, 7992],
    ['CREDIT_PURCHASE', 2289, 'BRL', 'mini', 4, 2152],
    ['CREDIT_PURCHASE', 4089, 'BRL', 'plus', 6, 3844],
    ['CREDIT_PURCHASE', 15089, 'BRL', 'mega', 3, 14184],
  ])('%s %i %s = %s a %i%%', (type, cents, currency, key, capPercent, baseCents) => {
    expect(affiliatePayoutRule(type, cents, currency)).toMatchObject({ key, capPercent, baseCents });
  });

  it('anual e preço desconhecido não comissionam', () => {
    expect(affiliatePayoutRule('SUBSCRIPTION', 37900, 'USD')).toMatchObject({ kind: 'annual', capPercent: 0 });
    expect(affiliatePayoutRule('SUBSCRIPTION', 12345, 'BRL')).toMatchObject({ kind: 'unknown', capPercent: 0 });
    expect(affiliatePayoutRule('CREDIT_PURCHASE', 12345, 'USD')).toMatchObject({ kind: 'unknown', capPercent: 0 });
  });

  it('só liga com a env', () => {
    for (const raw of ['', 'off', '0', 'talvez']) expect(affiliatePayoutCapsEnabled(raw)).toBe(false);
    for (const raw of ['on', ' ON ', '1', 'true']) expect(affiliatePayoutCapsEnabled(raw)).toBe(true);
  });
});
