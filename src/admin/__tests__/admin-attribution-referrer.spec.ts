import { AdminService } from '../admin.service';

type UserRow = {
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  referrer?: string | null;
  fbclid?: string | null;
  gclid?: string | null;
  landingPage?: string | null;
  paid?: boolean;
};

function buildService(seed: UserRow[]) {
  const users = seed.map((row, index) => ({
    id: `u${index}`,
    email: `u${index}@exemplo.com`,
    name: `U${index}`,
    createdAt: new Date('2026-11-29T12:00:00.000Z'),
    utmSource: row.utmSource ?? null,
    utmMedium: row.utmMedium ?? null,
    utmCampaign: row.utmCampaign ?? null,
    utmContent: null,
    utmTerm: null,
    referrer: row.referrer ?? null,
    fbclid: row.fbclid ?? null,
    gclid: row.gclid ?? null,
    landingPage: row.landingPage ?? null,
    payments: row.paid ? [{ id: `p${index}` }] : [],
  }));
  const findMany = jest.fn().mockResolvedValue(users);
  const service = new AdminService({ user: { findMany } } as any, {} as any, {} as any);
  return { service, findMany };
}

const bucket = (list: { key: string; signups: number; paid: number }[], key: string) =>
  list.find((b) => b.key === key);

describe('AdminService.getAttributionStats · fonte efetiva (TKT-374)', () => {
  it('deriva do referrer quem não tem utm_source, normaliza o sufixo jLj e conta como atribuído', async () => {
    const { service, findMany } = buildService([
      { utmSource: 'FBjLj6af1', utmMedium: 'paid', utmCampaign: 'C12', paid: true },
      { utmSource: 'FB', utmMedium: 'paid', utmCampaign: 'C12' },
      { referrer: 'https://www.youtube.com/', paid: true },
      { referrer: 'https://m.youtube.com/watch' },
      { referrer: 'https://nsfwaitool.com/x' },
      { referrer: 'https://www.theaimodelab.com/en' },
      {},
    ]);

    const stats = await service.getAttributionStats(30);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ select: expect.objectContaining({ referrer: true }) }),
    );
    expect(stats.totalSignups).toBe(7);
    expect(stats.withAttribution).toBe(5);
    expect(stats.withReferrerSource).toBe(3);
    expect(bucket(stats.bySource, 'fb')).toEqual({ key: 'fb', signups: 2, paid: 1 });
    expect(bucket(stats.bySource, 'youtube')).toEqual({ key: 'youtube', signups: 2, paid: 1 });
    expect(bucket(stats.bySource, 'nsfwaitool.com')).toEqual({ key: 'nsfwaitool.com', signups: 1, paid: 0 });
    expect(bucket(stats.bySource, '')).toEqual({ key: '', signups: 2, paid: 0 });
    expect(bucket(stats.byMedium, 'referral')).toEqual({ key: 'referral', signups: 3, paid: 1 });
    expect(bucket(stats.byMedium, 'paid')).toEqual({ key: 'paid', signups: 2, paid: 1 });
    // bySourceReferral: só os derivados do referrer; o fb pago e o sem origem ficam de fora
    expect(stats.bySourceReferral).toEqual([
      { key: 'youtube', signups: 2, paid: 1 },
      { key: 'nsfwaitool.com', signups: 1, paid: 0 },
    ]);
  });

  it('recent mantém o utm_source cru gravado e acrescenta o efetivo, sem expor o referrer', async () => {
    const { service } = buildService([
      { utmSource: 'chatgpt.comjLj6a95', referrer: 'https://www.google.com/' },
      { referrer: 'https://t.co/abc' },
    ]);

    const stats = await service.getAttributionStats(30);

    expect(stats.recent[0]).toMatchObject({
      utmSource: 'chatgpt.comjLj6a95',
      effectiveSource: 'chatgpt.com',
      effectiveMedium: null,
      sourceFromReferrer: false,
    });
    expect(stats.recent[1]).toMatchObject({
      utmSource: null,
      effectiveSource: 'x',
      effectiveMedium: 'referral',
      sourceFromReferrer: true,
    });
    expect(stats.recent[1]).not.toHaveProperty('referrer');
  });

  it('segue a regra do cadastro: src, gclid e fbclid seguram a derivação do referrer', async () => {
    const { service, findMany } = buildService([
      { referrer: 'https://www.google.com/', landingPage: '/en?src=aff_ABC' },
      { referrer: 'https://www.google.com/', gclid: 'Cj0' },
      { referrer: 'https://lm.facebook.com/', fbclid: 'IwAR1' },
      { referrer: 'https://www.google.com/', landingPage: '/en' },
    ]);

    const stats = await service.getAttributionStats(30);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ fbclid: true, gclid: true, landingPage: true }),
      }),
    );
    expect(stats.withReferrerSource).toBe(1);
    expect(stats.withAttribution).toBe(1);
    expect(bucket(stats.bySource, 'google')).toEqual({ key: 'google', signups: 1, paid: 0 });
    expect(bucket(stats.bySource, 'facebook')).toBeUndefined();
    expect(bucket(stats.byMedium, 'referral')).toEqual({ key: 'referral', signups: 1, paid: 0 });
    expect(stats.recent[0]).toMatchObject({ effectiveSource: null, effectiveMedium: null, sourceFromReferrer: false });
    expect(stats.recent[1]).toMatchObject({ effectiveSource: null, effectiveMedium: null, sourceFromReferrer: false });
    expect(stats.recent[2]).toMatchObject({ effectiveSource: null, effectiveMedium: null, sourceFromReferrer: false });
  });
});
