import { FoldersService } from '../../folders/folders.service';
import { GenerationsService } from '../generations.service';
import { publicGenerationParameters } from '../utils/public-parameters';

const RAW = {
  resolution: '1k',
  mode: 'image',
  freeFix: true,
  provider: 'x',
  model: 'x/y',
  unlockedEngine: 'lite',
  seedreamSafetyFallback: true,
  seedreamFallbackFrom: 'a:b',
  fallbackFrom: 'a',
  fallbackAttempt: { from: 'a', to: 'b' },
  refinedBySafetyAgent: true,
  lineageSourceIds: ['g0'],
};
const CLEAN = { resolution: '1k', mode: 'image', freeFix: true };

const generation = () => ({
  id: 'g1',
  userId: 'u1',
  type: 'TEXT_TO_IMAGE',
  status: 'COMPLETED',
  resolution: 'RES_1K',
  hasAudio: false,
  hasWatermark: false,
  creditsConsumed: 1,
  isFavorited: false,
  createdAt: new Date(),
  parameters: { ...RAW },
  outputs: [],
});

describe('parameters na resposta da API', () => {
  it('tira as chaves internas, mantém o resto e não mexe no original', () => {
    const raw = { ...RAW };
    expect(publicGenerationParameters(raw)).toEqual(CLEAN);
    expect(raw).toEqual(RAW);
  });

  it('sem parameters = undefined, como antes', () => {
    expect(publicGenerationParameters(null)).toBeUndefined();
    expect(publicGenerationParameters(undefined)).toBeUndefined();
  });

  it('galeria: a geração sai limpa', async () => {
    const prisma = { generation: { findFirst: jest.fn(async () => generation()) } };
    const service = Object.create(GenerationsService.prototype) as GenerationsService;
    Object.assign(service, { prisma });
    const dto = await service.findById('u1', 'g1');
    expect(dto.parameters).toEqual(CLEAN);
  });

  it('pasta: as gerações saem limpas', async () => {
    const prisma = {
      folder: {
        findUnique: jest.fn(async () => ({ id: 'f1', userId: 'u1', name: 'x', _count: { generationFolders: 1 } })),
      },
      generation: { findMany: jest.fn(async () => [generation()]), count: jest.fn(async () => 1) },
    };
    const service = new FoldersService(prisma as never);
    const result = await service.findOne('u1', 'f1', { page: 1, limit: 10, skip: 0 } as never);
    expect(result.generations.data[0].parameters).toEqual(CLEAN);
  });
});
