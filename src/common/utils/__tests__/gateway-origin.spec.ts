import {
  cleanOriginValue,
  extractCaktoOrigin,
  extractGatewayOrigin,
  extractPerfectpayOrigin,
  isPaymentOriginCaptureOn,
  paymentMetadataWithOrigin,
} from '../gateway-origin';

const ppPayload = {
  code: 'PPCPMTB123',
  sale_status_enum: 2,
  customer: { email: 'buyer@x.com', full_name: 'Ana' },
  metadata: {
    src: 'aff_ABC',
    sck: 'sck-1',
    utm_source: 'FB',
    utm_medium: 'paid',
    utm_campaign: 'C1 campeãs #1 + #30|120200000000001',
    utm_content: 'ad 7|120200000000777',
    utm_term: 'Instagram_Reels',
    ttclid: 'tt-1',
    ref: 'r-9',
    _fbp: 'fb.1.1700000000.123',
    _fbc: 'fb.1.1700000000.IwAR1',
    fbclid: 'IwAR1',
  },
  coupon_code: 'VOLTA10',
};

const caktoPayload = {
  secret: 'x',
  event: 'purchase_approved',
  data: {
    id: 'ord_1',
    customer: { email: 'buyer@x.com', name: 'Ana' },
    utm_source: 'ig',
    utm_medium: 'organic',
    utm_campaign: 'reels-mia',
    utm_content: null,
    utm_term: '',
    sck: 'sck-c',
    fbp: 'fb.1.1.2',
    fbc: 'fb.1.1.IwAR2',
    affiliate: 'aff77',
    couponCode: 'BR10',
  },
};

describe('gateway-origin · Perfect Pay', () => {
  it('extrai metadata.utm_*, src, sck, ttclid, ref, _fbp, _fbc, fbclid e coupon_code', () => {
    expect(extractPerfectpayOrigin(ppPayload)).toEqual({
      gateway: 'perfectpay',
      utmSource: 'FB',
      utmMedium: 'paid',
      utmCampaign: 'C1 campeãs #1 + #30|120200000000001',
      utmContent: 'ad 7|120200000000777',
      utmTerm: 'Instagram_Reels',
      src: 'aff_ABC',
      sck: 'sck-1',
      ttclid: 'tt-1',
      ref: 'r-9',
      fbp: 'fb.1.1700000000.123',
      fbc: 'fb.1.1700000000.IwAR1',
      fbclid: 'IwAR1',
      coupon: 'VOLTA10',
    });
  });

  it('nunca leva e-mail nem nome do comprador', () => {
    const origin = extractPerfectpayOrigin(ppPayload);
    expect(JSON.stringify(origin)).not.toContain('buyer@x.com');
    expect(JSON.stringify(origin)).not.toContain('Ana');
  });

  it('metadata ausente ou vazio = null', () => {
    expect(extractPerfectpayOrigin({ code: 'PP1' })).toBeNull();
    expect(extractPerfectpayOrigin({ code: 'PP1', metadata: {} })).toBeNull();
    expect(extractPerfectpayOrigin({ metadata: { utm_source: '', src: null } })).toBeNull();
  });

  it('payload que não é objeto = null', () => {
    for (const payload of [undefined, null, '', 'texto', 42, [], [{ metadata: { utm_source: 'FB' } }]]) {
      expect(extractPerfectpayOrigin(payload)).toBeNull();
    }
  });

  it('campos lixo: objeto, lista, marcador de vazio, e-mail e controle saem; número vira texto; teto de 300', () => {
    const origin = extractPerfectpayOrigin({
      metadata: {
        utm_source: { nested: 'x' },
        utm_medium: ['paid'],
        utm_campaign: 'null',
        utm_content: 'undefined',
        utm_term: '  (not set) ',
        src: 'alguem@mail.com',
        sck: 'ab\u0000c\nd',
        ttclid: 12345,
        ref: Number.NaN,
        fbclid: 'x'.repeat(500),
      },
    });
    expect(origin).toEqual({ gateway: 'perfectpay', sck: 'abcd', ttclid: '12345', fbclid: 'x'.repeat(300) });
  });

  it('cupom também como objeto { code }', () => {
    expect(extractPerfectpayOrigin({ coupon: { code: 'C5' } })).toEqual({ gateway: 'perfectpay', coupon: 'C5' });
  });
});

describe('gateway-origin · Cakto', () => {
  it('extrai data.utm_*, sck, fbp, fbc, affiliate e couponCode (vazio e null somem)', () => {
    expect(extractCaktoOrigin(caktoPayload)).toEqual({
      gateway: 'cakto',
      utmSource: 'ig',
      utmMedium: 'organic',
      utmCampaign: 'reels-mia',
      sck: 'sck-c',
      fbp: 'fb.1.1.2',
      fbc: 'fb.1.1.IwAR2',
      affiliate: 'aff77',
      coupon: 'BR10',
    });
  });

  it('venda na raiz (sem data) também é lida', () => {
    expect(extractCaktoOrigin({ id: 'ord', utm_source: 'x' })).toEqual({ gateway: 'cakto', utmSource: 'x' });
  });

  it('afiliado como objeto: só o id, nunca nome nem e-mail', () => {
    const origin = extractCaktoOrigin({
      data: { affiliate: { id: 'af_1', name: 'Fulana', email: 'fulana@mail.com' } },
    });
    expect(origin).toEqual({ gateway: 'cakto', affiliate: 'af_1' });
    expect(extractCaktoOrigin({ data: { affiliate: 'fulana@mail.com' } })).toBeNull();
    expect(extractCaktoOrigin({ data: { affiliate: { name: 'Só nome' } } })).toBeNull();
  });

  it('payload vazio = null', () => {
    expect(extractCaktoOrigin({})).toBeNull();
    expect(extractCaktoOrigin({ data: {} })).toBeNull();
    expect(extractCaktoOrigin(null)).toBeNull();
  });

  it('extractGatewayOrigin escolhe pelo gateway', () => {
    expect(extractGatewayOrigin('cakto', caktoPayload)?.gateway).toBe('cakto');
    expect(extractGatewayOrigin('perfectpay', ppPayload)?.gateway).toBe('perfectpay');
  });
});

describe('gateway-origin · flag e metadata do Payment', () => {
  it('PAYMENT_ORIGIN_CAPTURE só liga com "on"', () => {
    expect(isPaymentOriginCaptureOn({})).toBe(false);
    expect(isPaymentOriginCaptureOn({ PAYMENT_ORIGIN_CAPTURE: 'off' })).toBe(false);
    expect(isPaymentOriginCaptureOn({ PAYMENT_ORIGIN_CAPTURE: 'true' })).toBe(false);
    expect(isPaymentOriginCaptureOn({ PAYMENT_ORIGIN_CAPTURE: ' ON ' })).toBe(true);
  });

  it('flag desligada = undefined (Payment como sempre)', () => {
    expect(paymentMetadataWithOrigin('perfectpay', ppPayload, {})).toBeUndefined();
  });

  it('flag ligada sem origem no payload = undefined', () => {
    expect(paymentMetadataWithOrigin('perfectpay', { code: 'PP1' }, { PAYMENT_ORIGIN_CAPTURE: 'on' })).toBeUndefined();
  });

  it('flag ligada = { origin }, preservando metadata existente e sem sobrescrever origin', () => {
    const on = { PAYMENT_ORIGIN_CAPTURE: 'on' };
    expect(paymentMetadataWithOrigin('cakto', caktoPayload, on)).toEqual({
      origin: expect.objectContaining({ gateway: 'cakto', utmSource: 'ig' }),
    });
    expect(paymentMetadataWithOrigin('cakto', caktoPayload, on, { kind: 'x' })).toEqual({
      kind: 'x',
      origin: expect.objectContaining({ gateway: 'cakto' }),
    });
    expect(paymentMetadataWithOrigin('cakto', caktoPayload, on, { origin: { gateway: 'perfectpay' } })).toBeUndefined();
  });

  it('cleanOriginValue', () => {
    expect(cleanOriginValue('  FB ')).toBe('FB');
    expect(cleanOriginValue('NULL')).toBeUndefined();
    expect(cleanOriginValue(true)).toBeUndefined();
    expect(cleanOriginValue(Infinity)).toBeUndefined();
  });
});
