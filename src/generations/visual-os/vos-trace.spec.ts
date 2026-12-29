import {
  mergeVosTraceParams,
  randomVosSeed,
  VOS_SEED_MAX,
  vosTraceEnabled,
  vosTraceFor,
  vosTraceToPersist,
  withVosTrace,
} from './vos-trace';

const config = (value?: string) => ({
  get: <T>(key: string, fallback?: T) =>
    key === 'VOS_TRACE_PARAMS' && value !== undefined ? (value as T) : fallback,
});

describe('VOS_TRACE_PARAMS: a chave', () => {
  it.each([
    [undefined, false],
    ['off', false],
    ['', false],
    ['true', false],
    ['1', false],
    ['on', true],
    [' ON ', true],
  ])('%p liga? %p', (value, expected) => {
    expect(vosTraceEnabled(config(value))).toBe(expected);
  });
});

describe('vosTraceFor', () => {
  it('desligada: undefined e o corpo não é tocado', () => {
    const body = { prompt: 'x', seed: -1 };
    expect(
      vosTraceFor(config('off'), body, { drawSeed: true }),
    ).toBeUndefined();
    expect(body).toEqual({ prompt: 'x', seed: -1 });
  });

  it('ligada com drawSeed: a seed sorteada entra no corpo e no rastro', () => {
    const body: Record<string, unknown> = { prompt: 'x', seed: -1 };
    const trace = vosTraceFor(config('on'), body, { drawSeed: true });
    expect(body.seed).toEqual(trace?.seed);
    expect(trace?.prompt_delivered).toBe(true);
  });

  it('ligada sem drawSeed: -1 não vira seed gravada; texto vazio não conta como entregue', () => {
    expect(vosTraceFor(config('on'), { prompt: '   ', seed: -1 })).toEqual({
      prompt_delivered: false,
    });
    expect(vosTraceFor(config('on'), { video_url: 'v' })).toEqual({
      prompt_delivered: false,
    });
  });

  it('campo de seed próprio e modelos', () => {
    expect(
      vosTraceFor(
        config('on'),
        { prompt: 'p', seeds: 12345 },
        {
          seedField: 'seeds',
          requestedModel: 'veo3',
          effectiveModel: 'veo3_lite',
        },
      ),
    ).toEqual({
      requested_model: 'veo3',
      effective_model: 'veo3_lite',
      prompt_delivered: true,
      seed: 12345,
    });
  });
});

describe('seed sorteada', () => {
  it('sempre inteira em [0, 2147483647]', () => {
    for (let i = 0; i < 500; i++) {
      const seed = randomVosSeed();
      expect(Number.isInteger(seed)).toBe(true);
      expect(seed).toBeGreaterThanOrEqual(0);
      expect(seed).toBeLessThanOrEqual(VOS_SEED_MAX);
    }
  });
});

describe('resultado e gravação', () => {
  it('withVosTrace sem rastro devolve o mesmo objeto', () => {
    const result = { outputUrls: ['u'], modelUsed: 'm' };
    expect(withVosTrace(result, undefined)).toBe(result);
    expect(withVosTrace(result, { seed: 1 })).toEqual({
      ...result,
      vosTrace: { seed: 1 },
    });
  });

  it('vosTraceToPersist só com a chave ligada e rastro objeto', () => {
    const result = { outputUrls: [], modelUsed: 'm', vosTrace: { seed: 1 } };
    expect(vosTraceToPersist(config(), result)).toBeUndefined();
    expect(vosTraceToPersist(config('on'), result)).toEqual({ seed: 1 });
    expect(vosTraceToPersist(config('on'), { vosTrace: 'x' })).toBeUndefined();
    expect(vosTraceToPersist(config('on'), { vosTrace: [1] })).toBeUndefined();
  });

  it('mergeVosTraceParams mescla com o vos_trace existente e não muda o original', () => {
    const params = { a: 1, vos_trace: { seed: 3, other: true } };
    expect(mergeVosTraceParams(params, { seed: 9 })).toEqual({
      a: 1,
      vos_trace: { seed: 9, other: true },
    });
    expect(params).toEqual({ a: 1, vos_trace: { seed: 3, other: true } });
    expect(mergeVosTraceParams(params, undefined)).toBe(params);
    expect(mergeVosTraceParams({ vos_trace: 'lixo' }, { seed: 1 })).toEqual({
      vos_trace: { seed: 1 },
    });
  });
});
