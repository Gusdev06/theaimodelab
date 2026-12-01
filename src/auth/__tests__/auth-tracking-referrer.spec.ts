import { mapTrackingToUserFields } from '../auth.service';

describe('mapTrackingToUserFields · origem pelo referrer (TKT-374)', () => {
  const previous = process.env.REF_SOURCE_FALLBACK;
  afterEach(() => {
    if (previous === undefined) delete process.env.REF_SOURCE_FALLBACK;
    else process.env.REF_SOURCE_FALLBACK = previous;
  });

  it('sem UTM nem click id: grava a rede do referrer com medium referral e mantém o referrer cru', () => {
    expect(
      mapTrackingToUserFields({ referrer: 'https://m.youtube.com/watch?v=1', landing_page: '/en' }),
    ).toEqual({
      utmSource: 'youtube',
      utmMedium: 'referral',
      referrer: 'https://m.youtube.com/watch?v=1',
      landingPage: '/en',
    });
  });

  it('anúncio da Meta (utm_* + fbclid) fica intacto', () => {
    const fields = mapTrackingToUserFields({
      utm_source: 'FB',
      utm_medium: 'paid',
      utm_campaign: 'C12|123',
      utm_term: 'ab_head_a',
      fbclid: 'IwAR1',
      referrer: 'https://lm.facebook.com/',
    });
    expect(fields).toMatchObject({ utmSource: 'FB', utmMedium: 'paid', utmTerm: 'ab_head_a', fbclid: 'IwAR1' });
  });

  it('src na entrada (afiliada / A/B) segura o referrer', () => {
    const fields = mapTrackingToUserFields({
      referrer: 'https://www.google.com/',
      landing_page: '/en?src=aff_ABC',
    });
    expect(fields).not.toHaveProperty('utmSource');
    expect(fields).not.toHaveProperty('utmMedium');
  });

  it('REF_SOURCE_FALLBACK=off desliga a derivação', () => {
    process.env.REF_SOURCE_FALLBACK = 'off';
    const fields = mapTrackingToUserFields({ referrer: 'https://www.youtube.com/' });
    expect(fields).toEqual({ referrer: 'https://www.youtube.com/' });
  });

  it('sem tracking: nada', () => {
    expect(mapTrackingToUserFields(undefined)).toEqual({});
  });
});
