import { firstTouchOf, isMeFirstTouchOn } from '../first-touch';

describe('firstTouch do /users/me (R02)', () => {
  it('ME_FIRST_TOUCH só liga com "on" (padrão desligado)', () => {
    expect(isMeFirstTouchOn({})).toBe(false);
    expect(isMeFirstTouchOn({ ME_FIRST_TOUCH: 'off' })).toBe(false);
    expect(isMeFirstTouchOn({ ME_FIRST_TOUCH: 'On' })).toBe(true);
  });

  it('devolve as UTMs do cadastro, limpas', () => {
    expect(
      firstTouchOf({ utmSource: ' FB ', utmMedium: 'paid', utmCampaign: 'C1|123', utmContent: '', utmTerm: null }),
    ).toEqual({ utmSource: 'FB', utmMedium: 'paid', utmCampaign: 'C1|123', utmContent: null, utmTerm: null });
  });

  it('cadastro sem UTM = null', () => {
    expect(firstTouchOf({})).toBeNull();
    expect(firstTouchOf({ utmSource: '  ', utmMedium: null })).toBeNull();
  });
});
