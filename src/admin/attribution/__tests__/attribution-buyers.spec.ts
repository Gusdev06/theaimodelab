import { createHash } from 'node:crypto';
import {
  ATTRIBUTION_MAX_HASHES,
  caktoPaymentOf,
  clickOf,
  isAttributionBuyersEndpointOn,
  parseAttributionHashes,
  parseCaktoDays,
  referrerHostOf,
  signupOriginOf,
  type SignupOriginRow,
} from '../attribution-buyers';

const hashOf = (email: string) => createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
const H1 = hashOf('Ana@Exemplo.com ');
const H2 = hashOf('bia@exemplo.com');

const emptyRow: SignupOriginRow = {
  signup_at: null,
  utm_source: null,
  utm_medium: null,
  utm_campaign: null,
  fbclid: null,
  fbc: null,
  gclid: null,
  referrer: null,
  isca_source: null,
  isca_first_at: null,
};

describe('parseAttributionHashes (rota admin R01/R05)', () => {
  it('aceita sha256 hex minúsculo e tira repetidos', () => {
    expect(parseAttributionHashes({ hashes: [H1, H2, H1] })).toEqual({ ok: true, hashes: [H1, H2] });
  });

  it('corpo inválido', () => {
    for (const body of [null, undefined, 'x', [], { hashes: 'abc' }, {}]) {
      expect(parseAttributionHashes(body).ok).toBe(false);
    }
  });

  it('lista vazia e acima de 3000 são recusadas; 3000 passa', () => {
    expect(parseAttributionHashes({ hashes: [] }).ok).toBe(false);
    expect(parseAttributionHashes({ hashes: Array(ATTRIBUTION_MAX_HASHES).fill(H1) }).ok).toBe(true);
    expect(parseAttributionHashes({ hashes: Array(ATTRIBUTION_MAX_HASHES + 1).fill(H1) }).ok).toBe(false);
  });

  it('recusa e-mail, maiúscula, tamanho errado, não-hex e não-string', () => {
    for (const bad of ['ana@exemplo.com', H1.toUpperCase(), H1.slice(1), `${H1}0`, `${H1.slice(1)}g`, 123, null, ` ${H1}`]) {
      const parsed = parseAttributionHashes({ hashes: [H2, bad] });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toContain('hashes[1]');
    }
  });
});

describe('parseCaktoDays', () => {
  it('padrão 30, aceita 1 a 400', () => {
    expect(parseCaktoDays(undefined)).toEqual({ ok: true, days: 30 });
    expect(parseCaktoDays('')).toEqual({ ok: true, days: 30 });
    expect(parseCaktoDays('1')).toEqual({ ok: true, days: 1 });
    expect(parseCaktoDays('400')).toEqual({ ok: true, days: 400 });
  });

  it('fora da faixa ou não inteiro = erro', () => {
    for (const bad of ['0', '401', '-5', '3.5', 'abc', '1e3']) expect(parseCaktoDays(bad).ok).toBe(false);
  });
});

describe('ATTRIBUTION_BUYERS_ENDPOINT', () => {
  it('ligada por padrão; só "off" desliga', () => {
    expect(isAttributionBuyersEndpointOn({})).toBe(true);
    expect(isAttributionBuyersEndpointOn({ ATTRIBUTION_BUYERS_ENDPOINT: 'on' })).toBe(true);
    expect(isAttributionBuyersEndpointOn({ ATTRIBUTION_BUYERS_ENDPOINT: ' OFF ' })).toBe(false);
  });
});

describe('clique, referrer e linha de origem', () => {
  it('fbclid/fbc → fb, gclid → g, nada → null', () => {
    expect(clickOf({ fbclid: 'IwAR' })).toBe('fb');
    expect(clickOf({ fbc: 'fb.1.2.IwAR', gclid: 'g1' })).toBe('fb');
    expect(clickOf({ gclid: 'g1' })).toBe('g');
    expect(clickOf({ fbclid: '  ', gclid: '' })).toBeNull();
  });

  it('referrer vira só o host', () => {
    expect(referrerHostOf('https://l.facebook.com/l.php?u=https%3A%2F%2Fx&h=abc')).toBe('l.facebook.com');
    expect(referrerHostOf('t.co/abc')).toBe('t.co');
    expect(referrerHostOf('android-app://com.reddit.frontpage/')).toBe('com.reddit.frontpage');
    expect(referrerHostOf('')).toBeNull();
    expect(referrerHostOf(null)).toBeNull();
    expect(referrerHostOf('http://')).toBeNull();
  });

  it('linha sem cadastro nem isca = tudo null', () => {
    expect(signupOriginOf(emptyRow)).toEqual({
      signupAt: null,
      utmSource: null,
      utmMedium: null,
      utmCampaign: null,
      click: null,
      refHost: null,
      iscaSource: null,
      iscaFirstAt: null,
    });
  });

  it('pagamento da Cakto: valor em centavos + moeda (sem converter), tipo e nada de e-mail/id', () => {
    const payment = caktoPaymentOf({
      ...emptyRow,
      signup_at: new Date('2026-11-02T10:00:00Z'),
      utm_source: 'FB',
      referrer: 'https://www.instagram.com/',
      isca_source: 'perfectpay',
      isca_first_at: new Date('2026-09-15T00:00:00Z'),
      provider: 'cakto',
      amount_cents: BigInt(4990),
      currency: 'brl',
      created_at: new Date('2026-11-20T12:00:00Z'),
      kind: 'renovacao',
      gateway_origin: { gateway: 'cakto', utmSource: 'ig' },
    });
    expect(payment).toEqual({
      provider: 'cakto',
      amountCents: 4990,
      currency: 'BRL',
      createdAt: '2026-11-20T12:00:00.000Z',
      kind: 'renovacao',
      signupAt: '2026-11-02T10:00:00.000Z',
      utmSource: 'FB',
      utmMedium: null,
      utmCampaign: null,
      click: null,
      refHost: 'www.instagram.com',
      iscaSource: 'perfectpay',
      iscaFirstAt: '2026-09-15T00:00:00.000Z',
      gatewayOrigin: { gateway: 'cakto', utmSource: 'ig' },
    });
    expect(Object.keys(payment)).not.toEqual(expect.arrayContaining(['email', 'name', 'userId', 'id']));
  });

  it('tipo desconhecido cai em pacote; origem que não é objeto = null', () => {
    const payment = caktoPaymentOf({
      ...emptyRow,
      provider: 'stripe',
      amount_cents: 100,
      currency: null,
      created_at: '2026-11-20T12:00:00Z',
      kind: 'outro',
      gateway_origin: 'lixo',
    });
    expect(payment.kind).toBe('pacote');
    expect(payment.currency).toBe('BRL');
    expect(payment.gatewayOrigin).toBeNull();
  });
});
