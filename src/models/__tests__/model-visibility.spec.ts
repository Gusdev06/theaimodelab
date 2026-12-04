import type { AiModelResponseDto } from '../dto/ai-model-response.dto';
import { presentModelsFor, withoutInternalModelFields } from '../model-visibility';

const models = (): AiModelResponseDto[] => [
  {
    slug: 'modelo-a',
    label: 'Modelo A',
    description: 'nota interna de operação',
    provider: 'KIE' as AiModelResponseDto['provider'],
    isActive: true,
    statusMessage: null,
    sortOrder: 0,
    isGateway: false,
  },
  {
    slug: 'modelo-b',
    label: 'Modelo B',
    description: null,
    provider: 'THEAIMODELAB' as AiModelResponseDto['provider'],
    isActive: false,
    statusMessage: 'Em manutenção',
    sortOrder: 1,
    isGateway: true,
  },
];

describe('MODELS_HIDE_PROVIDER', () => {
  it('desligado: a mesma lista de hoje para todo mundo, sem cabeçalho privado', () => {
    const list = models();
    for (const env of [{}, { MODELS_HIDE_PROVIDER: 'off' }, { MODELS_HIDE_PROVIDER: '1' }]) {
      const out = presentModelsFor(list, null, env);
      expect(out.body).toBe(list);
      expect(out.perViewer).toBe(false);
    }
  });

  it('ligado + não admin: sem provider nem description; o resto igual', () => {
    const list = models();
    const before = JSON.stringify(list);
    for (const role of [null, 'USER', 'admin']) {
      const out = presentModelsFor(list, role, { MODELS_HIDE_PROVIDER: 'on' });
      expect(out.perViewer).toBe(true);
      expect(out.body).toEqual([
        { slug: 'modelo-a', label: 'Modelo A', isActive: true, statusMessage: null, sortOrder: 0, isGateway: false },
        { slug: 'modelo-b', label: 'Modelo B', isActive: false, statusMessage: 'Em manutenção', sortOrder: 1, isGateway: true },
      ]);
      for (const item of out.body) {
        expect(item).not.toHaveProperty('provider');
        expect(item).not.toHaveProperty('description');
      }
    }
    expect(JSON.stringify(list)).toBe(before);
  });

  it('ligado + ADMIN: tudo como hoje', () => {
    const list = models();
    const out = presentModelsFor(list, 'ADMIN', { MODELS_HIDE_PROVIDER: 'on' });
    expect(out.body).toBe(list);
    expect(out.perViewer).toBe(true);
  });

  it('withoutInternalModelFields trabalha sobre cópia', () => {
    const item = Object.freeze(models()[0]);
    const copy = withoutInternalModelFields(item);
    expect(copy).not.toBe(item);
    expect(item.provider).toBe('KIE');
  });
});
