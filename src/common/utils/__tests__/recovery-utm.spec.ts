import { isEmailUtmAllOn, recoveryEmailUrl, withRecoveryUtm } from '../recovery-utm';

const ON = { EMAIL_UTM_ALL: 'on' };
const CHECKOUT = 'https://checkout.perfectpay.com.br/pay/PPU38CQDTOF';

function params(url: string): URLSearchParams {
  return new URL(url).searchParams;
}

describe('withRecoveryUtm (R02)', () => {
  it('flag desligada ou ausente = link igual', () => {
    expect(withRecoveryUtm(CHECKOUT, 'renewal_recovery_d0', 'email', {})).toBe(CHECKOUT);
    expect(withRecoveryUtm(CHECKOUT, 'renewal_recovery_d0', 'email', { EMAIL_UTM_ALL: 'off' })).toBe(CHECKOUT);
    expect(isEmailUtmAllOn({ EMAIL_UTM_ALL: 'true' })).toBe(false);
  });

  it('flag ligada = utm_source=email, utm_medium=recovery_checkout, utm_campaign=<régua>, utm_content=<peça>', () => {
    const out = params(withRecoveryUtm(CHECKOUT, 'renewal_recovery_d3', 'email', ON));
    expect(out.get('utm_source')).toBe('email');
    expect(out.get('utm_medium')).toBe('recovery_checkout');
    expect(out.get('utm_campaign')).toBe('renewal_recovery_d3');
    expect(out.get('utm_content')).toBe('email');
  });

  it('não apaga nem duplica UTM que já existe; completa só o que falta', () => {
    const url = `${CHECKOUT}?utm_source=FB&utm_campaign=C1%7C123&email=a%40b.com`;
    const out = params(withRecoveryUtm(url, 'decline_fallback', 'sino', ON));
    expect(out.getAll('utm_source')).toEqual(['FB']);
    expect(out.getAll('utm_campaign')).toEqual(['C1|123']);
    expect(out.getAll('utm_medium')).toEqual(['recovery_checkout']);
    expect(out.getAll('utm_content')).toEqual(['sino']);
    expect(out.get('email')).toBe('a@b.com');
  });

  it('UTM vazia no link é preenchida no mesmo parâmetro (sem duplicar)', () => {
    const out = params(withRecoveryUtm(`${CHECKOUT}?utm_source=&utm_medium=`, 'prepaid_expiry_d1', null, ON));
    expect(out.getAll('utm_source')).toEqual(['email']);
    expect(out.getAll('utm_medium')).toEqual(['recovery_checkout']);
    expect(out.has('utm_content')).toBe(false);
  });

  it('chamar 2 vezes não duplica', () => {
    const once = withRecoveryUtm(CHECKOUT, 'renewal_recovery_d7', 'email', ON);
    expect(withRecoveryUtm(once, 'renewal_recovery_d7', 'email', ON)).toBe(once);
  });

  it('URL inválida ou vazia volta como veio', () => {
    expect(withRecoveryUtm('não é url', 'x', null, ON)).toBe('não é url');
    expect(withRecoveryUtm('', 'x', null, ON)).toBe('');
  });

  it('link já com todas as UTMs volta idêntico (string)', () => {
    const url = `${CHECKOUT}?utm_source=a&utm_medium=b&utm_campaign=c&utm_content=d`;
    expect(withRecoveryUtm(url, 'x', 'y', ON)).toBe(url);
  });
});

describe('recoveryEmailUrl (R02, achado do revisor: só o e-mail com checkout direto)', () => {
  const PRICING = 'https://www.theaimodelab.com/pt/pricing';

  it('e-mail com checkout direto do gateway + flag ligada = carimbo com utm_content=email', () => {
    const out = params(recoveryEmailUrl(CHECKOUT, true, 'renewal_recovery_d0', ON));
    expect(out.get('utm_source')).toBe('email');
    expect(out.get('utm_medium')).toBe('recovery_checkout');
    expect(out.get('utm_campaign')).toBe('renewal_recovery_d0');
    expect(out.get('utm_content')).toBe('email');
  });

  it('e-mail que cai no site (/pricing) fica sem carimbo mesmo com a flag ligada (não envenena o 1º toque)', () => {
    expect(recoveryEmailUrl(PRICING, false, 'renewal_recovery_d0', ON)).toBe(PRICING);
  });

  it('flag desligada = link igual, com ou sem checkout direto', () => {
    expect(recoveryEmailUrl(CHECKOUT, true, 'renewal_recovery_d3', {})).toBe(CHECKOUT);
    expect(recoveryEmailUrl(PRICING, false, 'renewal_recovery_d3', {})).toBe(PRICING);
  });
});
