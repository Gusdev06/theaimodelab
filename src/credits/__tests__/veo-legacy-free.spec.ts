import { FreeGenerationType, GenerationType, Resolution } from '@prisma/client';
import { CreditsService } from '../credits.service';
import {
  foldVeoLegacyFree,
  freeGenerationSources,
  isVeoLegacyFreeOnKieEnabled,
  VEO_FAST_FREE_SOURCES,
} from '../veo-legacy-free';

const { VEO_FAST, VEO_MAX, THEAIMODELAB_FAST, THEAIMODELAB_QUALITY, NB2 } = FreeGenerationType;

describe('TKT-496 · grátis do Veo antigo no Veo 3 Fast da kie', () => {
  describe('regras puras', () => {
    it('VEO_FAST consome própria → Fast antiga → Quality antiga; os outros tipos só a própria', () => {
      expect(freeGenerationSources(VEO_FAST, {})).toEqual([VEO_FAST, THEAIMODELAB_FAST, THEAIMODELAB_QUALITY]);
      expect(freeGenerationSources(VEO_MAX, {})).toEqual([VEO_MAX]);
      expect(freeGenerationSources(NB2, {})).toEqual([NB2]);
      expect(freeGenerationSources(THEAIMODELAB_FAST, {})).toEqual([THEAIMODELAB_FAST]);
    });

    it('VEO_LEGACY_FREE_ON_KIE=off desliga sem deploy (ligado por padrão)', () => {
      expect(isVeoLegacyFreeOnKieEnabled({})).toBe(true);
      for (const off of ['off', 'OFF', 'false', '0']) {
        expect(isVeoLegacyFreeOnKieEnabled({ VEO_LEGACY_FREE_ON_KIE: off })).toBe(false);
        expect(freeGenerationSources(VEO_FAST, { VEO_LEGACY_FREE_ON_KIE: off })).toEqual([VEO_FAST]);
      }
    });

    it('saldo: as antigas somam no VEO_FAST e aparecem zeradas; o Pack volta a 38', () => {
      const pack = { VEO_FAST: 2, VEO_MAX: 2, THEAIMODELAB_FAST: 2, THEAIMODELAB_QUALITY: 2, NB2: 2 };
      const folded = foldVeoLegacyFree(pack, {});
      expect(folded).toEqual({ VEO_FAST: 6, VEO_MAX: 2, THEAIMODELAB_FAST: 0, THEAIMODELAB_QUALITY: 0, NB2: 2 });
      expect(pack.VEO_FAST).toBe(2); // não muda o objeto recebido
      const sum = (m: Record<string, number>) => Object.values(m).reduce((a, b) => a + b, 0);
      expect(sum(folded)).toBe(sum(pack));
    });

    it('saldo sem antigas ou com a chave off: igual ao de antes', () => {
      const plain = { VEO_FAST: 1, NB2: 2 };
      expect(foldVeoLegacyFree(plain, {})).toBe(plain);
      const legacy = { VEO_FAST: 0, THEAIMODELAB_FAST: 1 };
      expect(foldVeoLegacyFree(legacy, { VEO_LEGACY_FREE_ON_KIE: 'off' })).toBe(legacy);
    });
  });

  describe('CreditsService', () => {
    const ORIGINAL = process.env.VEO_LEGACY_FREE_ON_KIE;
    afterEach(() => {
      if (ORIGINAL === undefined) delete process.env.VEO_LEGACY_FREE_ON_KIE;
      else process.env.VEO_LEGACY_FREE_ON_KIE = ORIGINAL;
    });

    /** Banco em memória das linhas de grátis da conta; o $executeRaw do consumo baixa 1 se houver saldo. */
    function make(rows: Partial<Record<FreeGenerationType, number>>) {
      const store = new Map<FreeGenerationType, number>(Object.entries(rows) as [FreeGenerationType, number][]);
      const generationUpdate = jest.fn(async () => undefined);
      const tx = {
        $executeRaw: jest.fn(async (_strings: TemplateStringsArray, _userId: string, type: FreeGenerationType) => {
          const left = store.get(type) ?? 0;
          if (left <= 0) return 0;
          store.set(type, left - 1);
          return 1;
        }),
        generation: { update: generationUpdate },
      };
      const prisma = {
        $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
        creditBalance: { findUnique: jest.fn(async () => null) },
        userFreeGeneration: {
          findMany: jest.fn(async (args?: { where?: { type?: { in?: FreeGenerationType[] }; remaining?: unknown } }) => {
            const wanted = args?.where?.type?.in;
            return [...store.entries()]
              .filter(([type, remaining]) => (wanted ? wanted.includes(type) && remaining > 0 : true))
              .map(([type, remaining]) => ({ type, remaining }));
          }),
          findUnique: jest.fn(async (args: { where: { userId_type: { type: FreeGenerationType } } }) => {
            const remaining = store.get(args.where.userId_type.type);
            return remaining === undefined ? null : { remaining };
          }),
        },
      };
      const plansService = { calculateGenerationCost: jest.fn(async () => 1920) };
      const service = new CreditsService(prisma as never, plansService as never);
      jest
        .spyOn(service as unknown as { isLockedByExpiredPrepaid: () => Promise<boolean> }, 'isLockedByExpiredPrepaid')
        .mockResolvedValue(false);
      return { service, store, tx, generationUpdate };
    }

    it('conta do Pack que já gastou as 2 do VEO_FAST: o Veo 3 Fast 1080p segue grátis e gasta a Fast antiga', async () => {
      delete process.env.VEO_LEGACY_FREE_ON_KIE;
      const h = make({ VEO_FAST: 0, THEAIMODELAB_FAST: 2, THEAIMODELAB_QUALITY: 2 });

      const balance = await h.service.getBalance('u1');
      expect(balance.freeGenerations.VEO_FAST).toBe(4);
      expect(balance.freeGenerations.THEAIMODELAB_FAST).toBe(0);

      const estimate = await h.service.estimateCost('u1', GenerationType.TEXT_TO_VIDEO, Resolution.RES_1080P, 8, true, 1, undefined, undefined, false, 'veo3_fast');
      expect(estimate.canUseFreeGeneration).toBe(true);
      expect(estimate.freeGenerationType).toBe(VEO_FAST);
      expect(estimate.freeGenerationsRemainingForType).toBe(4);

      await expect(h.service.hasFreeGeneration('u1', VEO_FAST)).resolves.toBe(true);
      await h.service.consumeFreeGeneration('u1', 'gen-1', VEO_FAST);
      expect(h.store.get(THEAIMODELAB_FAST)).toBe(1);
      expect(h.generationUpdate).toHaveBeenCalledWith({
        where: { id: 'gen-1' },
        data: { usedFreeGeneration: true, usedFreeGenerationType: THEAIMODELAB_FAST },
      });
    });

    it('ordem: própria primeiro, depois Fast antiga, depois Quality antiga; sem saldo = NO_FREE_GENERATIONS', async () => {
      delete process.env.VEO_LEGACY_FREE_ON_KIE;
      const h = make({ VEO_FAST: 1, THEAIMODELAB_FAST: 1, THEAIMODELAB_QUALITY: 1 });
      const used: FreeGenerationType[] = [];
      h.generationUpdate.mockImplementation((async (args: { data: { usedFreeGenerationType: FreeGenerationType } }) => {
        used.push(args.data.usedFreeGenerationType);
      }) as never);
      for (let i = 0; i < VEO_FAST_FREE_SOURCES.length; i++) {
        await h.service.consumeFreeGeneration('u1', `gen-${i}`, VEO_FAST);
      }
      expect(used).toEqual([VEO_FAST, THEAIMODELAB_FAST, THEAIMODELAB_QUALITY]);
      await expect(h.service.hasFreeGeneration('u1', VEO_FAST)).resolves.toBe(false);
      await expect(h.service.consumeFreeGeneration('u1', 'gen-x', VEO_FAST)).rejects.toMatchObject({
        response: { code: 'NO_FREE_GENERATIONS' },
      });
    });

    it('4K no Veo 3 Fast passa do teto da grátis: cobra normal, a antiga não é usada', async () => {
      delete process.env.VEO_LEGACY_FREE_ON_KIE;
      const h = make({ THEAIMODELAB_QUALITY: 2 });
      const estimate = await h.service.estimateCost('u1', GenerationType.TEXT_TO_VIDEO, Resolution.RES_4K, 8, true, 1, undefined, undefined, false, 'veo3_fast');
      expect(estimate.canUseFreeGeneration).toBe(false);
      expect(estimate.creditsRequired).toBe(1920);
    });

    it('Veo 3 Quality (VEO_MAX) não usa as antigas', async () => {
      delete process.env.VEO_LEGACY_FREE_ON_KIE;
      const h = make({ VEO_MAX: 0, THEAIMODELAB_QUALITY: 2 });
      const estimate = await h.service.estimateCost('u1', GenerationType.TEXT_TO_VIDEO, Resolution.RES_1080P, 8, true, 1, undefined, undefined, false, 'veo3');
      expect(estimate.canUseFreeGeneration).toBe(false);
      await expect(h.service.hasFreeGeneration('u1', VEO_MAX)).resolves.toBe(false);
    });

    it('VEO_LEGACY_FREE_ON_KIE=off: as antigas ficam paradas como antes', async () => {
      process.env.VEO_LEGACY_FREE_ON_KIE = 'off';
      const h = make({ VEO_FAST: 0, THEAIMODELAB_FAST: 2 });
      const balance = await h.service.getBalance('u1');
      expect(balance.freeGenerations.VEO_FAST).toBe(0);
      expect(balance.freeGenerations.THEAIMODELAB_FAST).toBe(2);
      await expect(h.service.hasFreeGeneration('u1', VEO_FAST)).resolves.toBe(false);
      await expect(h.service.consumeFreeGeneration('u1', 'gen-1', VEO_FAST)).rejects.toMatchObject({
        response: { code: 'NO_FREE_GENERATIONS' },
      });
      expect(h.store.get(THEAIMODELAB_FAST)).toBe(2);
    });
  });
});
