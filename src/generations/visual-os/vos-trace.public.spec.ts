import { publicGenerationParameters } from '../utils/public-parameters';

/** O rastro do fornecedor (modelo efetivo, seed, prompt entregue) é bastidor: não sai na resposta da API. */
describe('parameters.vos_trace na resposta da API', () => {
  it('sai da resposta e o resto fica', () => {
    const raw = {
      resolution: '1080p',
      vos_trace: {
        requested_model: 'veo3',
        effective_model: 'veo3_lite',
        seed: 7,
      },
    };
    expect(publicGenerationParameters(raw)).toEqual({ resolution: '1080p' });
    expect(raw.vos_trace).toEqual({
      requested_model: 'veo3',
      effective_model: 'veo3_lite',
      seed: 7,
    });
  });
});
