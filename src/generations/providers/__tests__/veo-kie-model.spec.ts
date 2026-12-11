import { ConfigService } from '@nestjs/config';
import { UploadsService } from '../../../uploads/uploads.service';
import { VeoProvider } from '../veo.provider';

const KIE_BASE = 'https://kie.test';

/** Provedor com a kie de mentira: guarda o corpo do pedido e devolve um vídeo pronto. */
function make(env: Record<string, string> = {}, submit: { code: number; msg: string } = { code: 200, msg: 'success' }) {
  const bodies: Array<Record<string, unknown>> = [];
  const json = (value: unknown) =>
    ({ ok: true, status: 200, json: async () => value, text: async () => JSON.stringify(value) }) as Response;

  jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/api/v1/veo/generate')) {
      bodies.push(JSON.parse(String(init?.body)));
      return json({ ...submit, data: submit.code === 200 ? { taskId: 't1' } : null });
    }
    if (url.includes('/record-info')) {
      return json({ code: 200, msg: 'success', data: { taskId: 't1', successFlag: 1, response: { resultUrls: ['https://kie.test/720.mp4'] } } });
    }
    if (url.includes('/get-1080p-video')) {
      return json({ code: 200, msg: 'success', data: { resultUrl: 'https://kie.test/1080.mp4' } });
    }
    return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(8) } as Response;
  });

  const values: Record<string, string> = { NANO_BANANA_BASE_URL: KIE_BASE, NANO_BANANA_API_KEY: 'kie-key', ...env };
  const config = { get: (key: string, fallback?: string) => values[key] ?? fallback } as unknown as ConfigService;
  const uploads = { uploadBuffer: jest.fn(async () => 'https://cdn.test/out.mp4') } as unknown as UploadsService;
  return { provider: new VeoProvider(config, uploads), bodies };
}

const base = { id: 'g1', prompt: 'a red car', resolution: 'RES_1080P', generateAudio: true };

describe('Veo na kie: só o Lite responde desde 09/12/2026', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(['veo3', 'veo3_fast', 'veo-3.1-generate-001', 'veo-3.1-fast-generate-001'])(
    '%s vai como veo3_lite e a cobrança continua vendo o slug escolhido',
    async (model) => {
      const { provider, bodies } = make();
      const result = await provider.generateTextToVideo({ ...base, model });
      expect(bodies[0].model).toBe('veo3_lite');
      expect(result).toEqual({ outputUrls: ['https://cdn.test/out.mp4'], modelUsed: model });
    },
  );

  it('foto para vídeo e referências também vão no Lite', async () => {
    const { provider, bodies } = make();
    const imageUrls = ['https://cdn.test/a.png'];
    await provider.generateImageToVideo({ ...base, model: 'veo3', imageUrls });
    await provider.generateReferenceToVideo({ ...base, model: 'veo3_fast', imageUrls });
    expect(bodies.map((b) => [b.model, b.generationType])).toEqual([
      ['veo3_lite', 'FIRST_AND_LAST_FRAMES_2_VIDEO'],
      ['veo3_lite', 'REFERENCE_2_VIDEO'],
    ]);
  });

  it('VEO_KIE_MODEL troca o modelo sem mudar código; vazia = Lite', async () => {
    const trocado = make({ VEO_KIE_MODEL: ' veo4_lite ' });
    await trocado.provider.generateTextToVideo({ ...base, model: 'veo3' });
    expect(trocado.bodies[0].model).toBe('veo4_lite');
    jest.restoreAllMocks();

    const vazia = make({ VEO_KIE_MODEL: '' });
    await vazia.provider.generateTextToVideo({ ...base, model: 'veo3' });
    expect(vazia.bodies[0].model).toBe('veo3_lite');
  });

  it('recusa da kie segue virando erro (o crédito volta pelo caminho de sempre)', async () => {
    const { provider } = make({}, { code: 505, msg: 'no longer available' });
    await expect(provider.generateTextToVideo({ ...base, model: 'veo3' })).rejects.toThrow('code 505');
  });
});
