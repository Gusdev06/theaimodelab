import {
  mergeVosTraceParams,
  randomVosSeed,
  VOS_SEED_MAX,
  vosTraceEnabled,
  vosTraceFor,
  vosTaskSeedOf,
  vosTraceToPersist,
  withVosTaskSeed,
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

  // R3 (revisão): o rastro só nasce com a chave ligada no envio; a conclusão não relê a chave (troca no meio da
  // geração não perde a seed que já foi ao fornecedor)
  it('vosTraceToPersist grava o rastro objeto que o envio produziu, sem reler a chave', () => {
    const result = { outputUrls: [], modelUsed: 'm', vosTrace: { seed: 1 } };
    expect(vosTraceToPersist(result)).toEqual({ seed: 1 });
    expect(
      vosTraceToPersist({ outputUrls: [], modelUsed: 'm' }),
    ).toBeUndefined();
    expect(vosTraceToPersist({ vosTrace: 'x' })).toBeUndefined();
    expect(vosTraceToPersist({ vosTrace: [1] })).toBeUndefined();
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

// R1 (revisão): seed da previsão guardada junto do id, para a retomada do head-swap gravar a seed que de fato foi
describe('seed da tarefa guardada', () => {
  it('withVosTaskSeed sem seed devolve o mesmo objeto (chave off = gravação de sempre)', () => {
    const params = { provider_tasks: { head: 'h1' } };
    expect(withVosTaskSeed(params, 'head', undefined)).toBe(params);
  });

  it('withVosTaskSeed mescla em vos_trace.task_seeds sem perder o resto', () => {
    const params = {
      a: 1,
      provider_tasks: { head: 'h1' },
      vos_trace: { other: true, task_seeds: { face: 3 } },
    };
    expect(withVosTaskSeed(params, 'head', 99)).toEqual({
      a: 1,
      provider_tasks: { head: 'h1' },
      vos_trace: { other: true, task_seeds: { face: 3, head: 99 } },
    });
    expect(params.vos_trace.task_seeds).toEqual({ face: 3 });
    expect(withVosTaskSeed({ vos_trace: 'lixo' }, 'head', 5)).toEqual({
      vos_trace: { task_seeds: { head: 5 } },
    });
  });

  it('withVosTaskSeed não grava seed fora de [0, 2147483647]', () => {
    const params = { a: 1 };
    expect(withVosTaskSeed(params, 'head', -1)).toBe(params);
    expect(withVosTaskSeed(params, 'head', VOS_SEED_MAX + 1)).toBe(params);
    expect(withVosTaskSeed(params, 'head', 1.5)).toBe(params);
  });

  it('vosTaskSeedOf lê só seed válida', () => {
    expect(
      vosTaskSeedOf({ vos_trace: { task_seeds: { head: 42 } } }, 'head'),
    ).toBe(42);
    expect(
      vosTaskSeedOf({ vos_trace: { task_seeds: { head: 42 } } }, 'face'),
    ).toBeUndefined();
    expect(
      vosTaskSeedOf({ vos_trace: { task_seeds: { head: '42' } } }, 'head'),
    ).toBeUndefined();
    expect(
      vosTaskSeedOf({ vos_trace: { task_seeds: { head: -1 } } }, 'head'),
    ).toBeUndefined();
    expect(vosTaskSeedOf(null, 'head')).toBeUndefined();
    expect(vosTaskSeedOf({ vos_trace: [1] }, 'head')).toBeUndefined();
  });
});
