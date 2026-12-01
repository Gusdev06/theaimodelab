import {
  normalizeUtmSource,
  REFERRAL_MEDIUM,
  referrerFallbackEnabled,
  referrerFallbackFields,
  sourceFromReferrer,
} from '../referrer-source';

/** Fixture obrigatória do contrato TKT-374: idêntica nos 5 repos. */
const CONTRACT_FIXTURE: ReadonlyArray<readonly [string, string | null]> = [
  ['https://t.co/abc', 'x'],
  ['https://x.com/i', 'x'],
  ['https://www.reddit.com/r/a', 'reddit'],
  ['https://out.reddit.com/', 'reddit'],
  ['https://t.me/theaimodelab', 'telegram'],
  ['https://bsky.app/', 'bluesky'],
  ['https://l.instagram.com/', 'ig'],
  ['https://lm.facebook.com/', 'facebook'],
  ['https://www.youtube.com/', 'youtube'],
  ['https://m.youtube.com/watch', 'youtube'],
  ['https://www.google.com/', 'google'],
  ['https://www.google.com.br/', 'google'],
  ['https://accounts.google.com/o', null],
  ['https://gemini.google.com/app', 'gemini'],
  ['https://chatgpt.com/', 'chatgpt.com'],
  ['https://www.perplexity.ai/', 'perplexity'],
  ['https://search.brave.com/', 'brave'],
  ['https://nsfwaitool.com/x', 'nsfwaitool.com'],
  ['https://www.theaimodelab.com/en', null],
  ['https://assets.theaimodelab.com/bio', null],
  ['https://www.promptsgoat.com/en/', null],
  ['https://checkout.centerpag.com/pay/X', null],
  ['', null],
  ['android-app://com.google.android.gm/', null],
  ['not a url', null],
];

describe('sourceFromReferrer (fixture do contrato TKT-374)', () => {
  it.each(CONTRACT_FIXTURE)('%j → %j', (referrer, expected) => {
    expect(sourceFromReferrer(referrer)).toBe(expected);
  });

  it('null/undefined → null', () => {
    expect(sourceFromReferrer(null)).toBeNull();
    expect(sourceFromReferrer(undefined)).toBeNull();
  });
});

describe('normalizeUtmSource', () => {
  it.each([
    ['FBjLj6af12', 'fb'],
    ['chatgpt.comjLj6a95x', 'chatgpt.com'],
    ['organicjLj99', 'organic'],
    ['  Google ', 'google'],
    ['jLj123', null],
    ['', null],
  ])('%j → %j', (raw, expected) => {
    expect(normalizeUtmSource(raw)).toBe(expected);
  });

  it('null → null', () => {
    expect(normalizeUtmSource(null)).toBeNull();
  });
});

describe('referrerFallbackFields', () => {
  const youtube = 'https://www.youtube.com/';

  it('sem nenhuma atribuição: deriva a fonte do referrer e o medium referral', () => {
    expect(referrerFallbackFields({ referrer: youtube, landingPage: '/en' })).toEqual({
      utmSource: 'youtube',
      utmMedium: REFERRAL_MEDIUM,
    });
  });

  it('UTM real sempre vence (anúncio da Meta fica intacto)', () => {
    expect(referrerFallbackFields({ utmSource: 'FB', utmMedium: 'paid', referrer: youtube })).toEqual({});
  });

  it('click id (fbclid/gclid) segura o referrer', () => {
    expect(referrerFallbackFields({ fbclid: 'IwAR1', referrer: 'https://lm.facebook.com/' })).toEqual({});
    expect(referrerFallbackFields({ gclid: 'Cj0', referrer: 'https://www.google.com/' })).toEqual({});
  });

  it('src (A/B e afiliada) ou ttclid na entrada segura o referrer', () => {
    expect(referrerFallbackFields({ referrer: youtube, landingPage: '/en?src=aff_ABC' })).toEqual({});
    expect(referrerFallbackFields({ referrer: youtube, landingPage: '/en?src=ab_honesta_a' })).toEqual({});
    expect(referrerFallbackFields({ referrer: youtube, landingPage: '/en?ttclid=xyz' })).toEqual({});
  });

  it('medium existente não é sobrescrito', () => {
    expect(referrerFallbackFields({ utmMedium: 'bio', referrer: youtube })).toEqual({ utmSource: 'youtube' });
  });

  it('referrer próprio, de login ou vazio não inventa origem', () => {
    expect(referrerFallbackFields({ referrer: 'https://www.theaimodelab.com/en' })).toEqual({});
    expect(referrerFallbackFields({ referrer: 'https://accounts.google.com/o' })).toEqual({});
    expect(referrerFallbackFields({})).toEqual({});
  });
});

describe('referrerFallbackEnabled', () => {
  it('padrão ligado; só "off" desliga', () => {
    expect(referrerFallbackEnabled({})).toBe(true);
    expect(referrerFallbackEnabled({ REF_SOURCE_FALLBACK: 'on' })).toBe(true);
    expect(referrerFallbackEnabled({ REF_SOURCE_FALLBACK: 'OFF' })).toBe(false);
    expect(referrerFallbackEnabled({ REF_SOURCE_FALLBACK: ' off ' })).toBe(false);
  });
});
