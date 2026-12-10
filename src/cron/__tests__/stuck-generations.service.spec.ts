import { Test, TestingModule } from '@nestjs/testing';
import {
  STUCK_DIRECT_ORPHAN_FLOOR_MINUTES,
  STUCK_IMAGE_FLOOR_MINUTES,
  STUCK_THRESHOLD_MINUTES,
  StuckGenerationsService,
  stuckThresholdsFromEnv,
} from '../stuck-generations.service';
import { PrismaService } from '../../prisma/prisma.service';
import { CronLoggerService } from '../cron-logger.service';

// ── Fixtures ─────────────────────────────────────────────────────────

const makeGeneration = (overrides: Record<string, any> = {}) => ({
  id: 'gen-1',
  userId: 'user-1',
  status: 'PROCESSING',
  type: 'TEXT_TO_IMAGE',
  creditsConsumed: 150,
  usedFreeGeneration: false,
  usedFreeGenerationType: null,
  createdAt: new Date('2026-03-01T10:00:00Z'),
  processingStartedAt: new Date('2026-03-01T10:01:00Z'),
  ...overrides,
});

const mockCreditBalance = {
  userId: 'user-1',
  planCreditsRemaining: 5000,
  bonusCreditsRemaining: 2000,
  planCreditsUsed: 5000,
};

// ── Mocks ────────────────────────────────────────────────────────────

const createMockPrisma = () => {
  const tx = {
    generation: {
      update: jest.fn().mockResolvedValue({}),
    },
    userFreeGeneration: {
      upsert: jest.fn().mockResolvedValue({}),
    },
    creditTransaction: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'ct-1' }),
    },
    creditBalance: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };

  return {
    generation: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    $transaction: jest.fn((fn) => fn(tx)),
    _tx: tx,
  };
};

const createMockCronLogger = () => ({
  wrap: jest.fn((_meta: unknown, fn: () => Promise<unknown>) => fn()),
});

let mockPrisma: ReturnType<typeof createMockPrisma>;

describe('StuckGenerationsService', () => {
  let service: StuckGenerationsService;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockPrisma = createMockPrisma();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StuckGenerationsService,
        { provide: PrismaService, useValue: mockPrisma },
        { provide: CronLoggerService, useValue: createMockCronLogger() },
      ],
    }).compile();

    service = module.get<StuckGenerationsService>(StuckGenerationsService);
  });

  // ══════════════════════════════════════════════════════════════════
  // JANELA (TKT-107): processingStartedAt por família, não createdAt
  // ══════════════════════════════════════════════════════════════════

  describe('buildStuckConditions', () => {
    it('conta a janela a partir de processingStartedAt, por família, e trata quem nunca começou', () => {
      const now = new Date('2026-10-14T12:00:00Z');
      const conditions = StuckGenerationsService.buildStuckConditions(now);

      const minutesAgo = (date: Date) => (now.getTime() - date.getTime()) / 60_000;
      const image = conditions.find((c: any) => c.type?.in?.includes('TEXT_TO_IMAGE')) as any;
      const video = conditions.find((c: any) => c.type?.in?.includes('IMAGE_TO_VIDEO')) as any;
      const queued = conditions.find((c: any) => c.processingStartedAt === null) as any;

      expect(minutesAgo(image.processingStartedAt.lt)).toBe(STUCK_THRESHOLD_MINUTES.image);
      expect(minutesAgo(video.processingStartedAt.lt)).toBe(STUCK_THRESHOLD_MINUTES.video);
      expect(video.type.in).toEqual(expect.arrayContaining(['MOTION_CONTROL', 'REFERENCE_VIDEO']));
      expect(minutesAgo(queued.createdAt.lt)).toBe(STUCK_THRESHOLD_MINUTES.queued);
      expect(STUCK_THRESHOLD_MINUTES.video).toBeGreaterThan(STUCK_THRESHOLD_MINUTES.image);
    });

    it('órfã do Unlocked (roda fora da fila, nunca começou): cai em 10 min, não em 60', () => {
      const now = new Date('2026-11-30T12:00:00Z');
      const conditions = StuckGenerationsService.buildStuckConditions(now) as any[];
      const orphan = conditions.find((c) => c.modelUsed?.in?.includes('sem-censura'));

      expect(orphan).toBeDefined();
      expect(orphan.processingStartedAt).toBeNull();
      expect(orphan.type.in).toEqual(['TEXT_TO_IMAGE', 'IMAGE_TO_IMAGE']);
      // o face swap do Unlocked vai pela fila e pode esperar nela
      expect(orphan.type.in).not.toContain('FACE_SWAP');
      expect((now.getTime() - orphan.createdAt.lt.getTime()) / 60_000).toBe(
        STUCK_THRESHOLD_MINUTES.directOrphan,
      );
    });

    it('linha paga que nunca foi cobrada cai em 10 min, de qualquer tipo', () => {
      const now = new Date('2026-12-10T22:00:00Z');
      const conditions = StuckGenerationsService.buildStuckConditions(now) as any[];
      const uncharged = conditions.find((c) => c.creditTransactions);

      expect(uncharged).toEqual({
        processingStartedAt: null,
        usedFreeGeneration: false,
        creditsConsumed: { gt: 0 },
        creditTransactions: { none: { type: 'GENERATION_DEBIT' } },
        createdAt: { lt: new Date('2026-12-10T21:50:00Z') },
      });
      // sem tipo nem modelo: o vídeo de referência esperava a janela inteira da fila
      expect(uncharged.type).toBeUndefined();
      expect(uncharged.modelUsed).toBeUndefined();
    });

    it('STUCK_DIRECT_ORPHAN_MINUTES=0 desliga também a da linha nunca cobrada', () => {
      const thresholds = stuckThresholdsFromEnv({ STUCK_DIRECT_ORPHAN_MINUTES: '0' });
      const conditions = StuckGenerationsService.buildStuckConditions(new Date(), thresholds) as any[];
      expect(conditions.some((c) => c.creditTransactions)).toBe(false);
    });

    it('STUCK_DIRECT_ORPHAN_MINUTES=0 desliga a janela de órfã (volta ao comportamento antigo)', () => {
      const thresholds = stuckThresholdsFromEnv({ STUCK_DIRECT_ORPHAN_MINUTES: '0' });
      const conditions = StuckGenerationsService.buildStuckConditions(new Date(), thresholds) as any[];
      expect(thresholds.directOrphan).toBe(0);
      expect(conditions.some((c) => c.modelUsed)).toBe(false);
      expect(conditions).toHaveLength(4);
    });

    it('janelas por env: padrão sem env, valor da env, piso da imagem e valor inválido', () => {
      expect(stuckThresholdsFromEnv({})).toEqual({ ...STUCK_THRESHOLD_MINUTES });
      const t = stuckThresholdsFromEnv({
        STUCK_IMAGE_MINUTES: '10',
        STUCK_VIDEO_MINUTES: '50',
        STUCK_QUEUED_MINUTES: 'abc',
        STUCK_DIRECT_ORPHAN_MINUTES: '5',
      });
      // 10 min mataria a reserva da kie do Unlocked (principal até 5 + reserva até 8): sobe para o piso
      expect(t.image).toBe(STUCK_IMAGE_FLOOR_MINUTES);
      expect(t.video).toBe(50);
      expect(t.queued).toBe(STUCK_THRESHOLD_MINUTES.queued);
      expect(t.directOrphan).toBe(5);
    });

    it('pisos: vídeo, áudio e fila só sobem pela env; órfã nunca abaixo de 5 min (0 = desligada)', () => {
      const t = stuckThresholdsFromEnv({
        STUCK_VIDEO_MINUTES: '5',
        STUCK_AUDIO_MINUTES: '1',
        STUCK_QUEUED_MINUTES: '15',
        STUCK_DIRECT_ORPHAN_MINUTES: '1',
      });
      // vídeo encerrado antes da hora = estorno de geração que o provedor ainda cobra
      expect(t.video).toBe(STUCK_THRESHOLD_MINUTES.video);
      expect(t.audio).toBe(STUCK_THRESHOLD_MINUTES.audio);
      // imagens de outros modelos esperam até ~19 min na fila
      expect(t.queued).toBe(STUCK_THRESHOLD_MINUTES.queued);
      // 1 min pegaria a linha no meio do upload, antes da cobrança: cobrado sem imagem e sem estorno
      expect(t.directOrphan).toBe(STUCK_DIRECT_ORPHAN_FLOOR_MINUTES);
      expect(
        stuckThresholdsFromEnv({ STUCK_QUEUED_MINUTES: '90' }).queued,
      ).toBe(90);
    });

    it('ilimitado sem início ainda na fila própria não cai como órfã', () => {
      const now = new Date('2026-11-30T12:00:00Z');
      const createdAt = new Date(now.getTime() - 15 * 60_000);
      expect(
        StuckGenerationsService.isStuck(
          { processingStartedAt: null, createdAt, parameters: { unlimited: true } },
          now,
        ),
      ).toBe(false);
      expect(
        StuckGenerationsService.isStuck(
          { processingStartedAt: null, createdAt, parameters: { provider: 'theaimodelab' } },
          now,
        ),
      ).toBe(true);
      expect(
        StuckGenerationsService.isStuck(
          {
            processingStartedAt: null,
            createdAt: new Date(now.getTime() - 61 * 60_000),
            parameters: { unlimited: true },
          },
          now,
        ),
      ).toBe(true);
    });

    it('não encerra o ilimitado jovem que a consulta trouxe pela janela de órfã', async () => {
      const young = makeGeneration({
        id: 'gen-unl',
        processingStartedAt: null,
        createdAt: new Date(Date.now() - 12 * 60_000),
        parameters: { unlimited: true },
      });
      const orphan = makeGeneration({
        id: 'gen-orfa',
        processingStartedAt: null,
        createdAt: new Date(Date.now() - 12 * 60_000),
        parameters: { provider: 'theaimodelab' },
        creditsConsumed: 235,
      });
      mockPrisma.generation.findMany.mockResolvedValue([young, orphan]);

      const result = await service.handleStuckGenerations();

      expect(result).toEqual({ stuckFound: 1, recovered: 1, failed: 0 });
      expect(mockPrisma._tx.generation.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'gen-orfa' } }),
      );
      expect(mockPrisma._tx.generation.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'gen-unl' } }),
      );
    });

    it('consulta só PROCESSING com as condições por família', async () => {
      await service.handleStuckGenerations();

      expect(mockPrisma.generation.findMany).toHaveBeenCalledWith({
        where: {
          status: 'PROCESSING',
          OR: expect.arrayContaining([
            expect.objectContaining({ processingStartedAt: null }),
          ]),
        },
      });
    });
  });

  // ══════════════════════════════════════════════════════════════════
  // GERAÇÕES TRAVADAS
  // ══════════════════════════════════════════════════════════════════

  describe('handleStuckGenerations', () => {
    it('deve marcar geração travada como FAILED com código GENERATION_TIMEOUT', async () => {
      const gen = makeGeneration();
      mockPrisma.generation.findMany.mockResolvedValue([gen]);

      await service.handleStuckGenerations();

      expect(mockPrisma._tx.generation.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'gen-1' },
          data: expect.objectContaining({
            status: 'FAILED',
            errorCode: 'GENERATION_TIMEOUT',
          }),
        }),
      );
    });

    it('deve estornar créditos do plano a partir de transações de débito do plano', async () => {
      const gen = makeGeneration({ creditsConsumed: 150 });
      mockPrisma.generation.findMany.mockResolvedValue([gen]);

      mockPrisma._tx.creditTransaction.findMany.mockResolvedValue([
        { id: 'ct-debit-1', source: 'plan', amount: -100, type: 'GENERATION_DEBIT' },
        { id: 'ct-debit-2', source: 'plan', amount: -50, type: 'GENERATION_DEBIT' },
      ]);

      await service.handleStuckGenerations();

      expect(mockPrisma._tx.creditBalance.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId: 'user-1' },
          data: expect.objectContaining({
            planCreditsRemaining: { increment: 150 },
            planCreditsUsed: { decrement: 150 },
          }),
        }),
      );

      expect(mockPrisma._tx.creditTransaction.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            userId: 'user-1',
            type: 'GENERATION_REFUND',
            amount: 150,
            source: 'plan',
            generationId: 'gen-1',
          }),
        }),
      );
    });

    it('deve estornar créditos bônus a partir de transações de débito bônus', async () => {
      const gen = makeGeneration({ creditsConsumed: 100 });
      mockPrisma.generation.findMany.mockResolvedValue([gen]);

      mockPrisma._tx.creditTransaction.findMany.mockResolvedValue([
        { id: 'ct-debit-1', source: 'plan', amount: -60, type: 'GENERATION_DEBIT' },
        { id: 'ct-debit-2', source: 'bonus', amount: -40, type: 'GENERATION_DEBIT' },
      ]);

      await service.handleStuckGenerations();

      expect(mockPrisma._tx.creditBalance.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            planCreditsRemaining: { increment: 60 },
            bonusCreditsRemaining: { increment: 40 },
            planCreditsUsed: { decrement: 60 },
          }),
        }),
      );

      expect(mockPrisma._tx.creditTransaction.create).toHaveBeenCalledTimes(2);
    });

    it('NÃO estorna nada quando não há registro de débito (TKT-096: nada de bônus do nada)', async () => {
      const gen = makeGeneration({ creditsConsumed: 200 });
      mockPrisma.generation.findMany.mockResolvedValue([gen]);
      mockPrisma._tx.creditTransaction.findMany.mockResolvedValue([]);

      await service.handleStuckGenerations();

      expect(mockPrisma._tx.generation.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'FAILED' }) }),
      );
      expect(mockPrisma._tx.creditBalance.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma._tx.creditTransaction.create).not.toHaveBeenCalled();
    });

    it('não estorna de novo o que já foi estornado (TKT-111)', async () => {
      const gen = makeGeneration({ creditsConsumed: 150 });
      mockPrisma.generation.findMany.mockResolvedValue([gen]);
      mockPrisma._tx.creditTransaction.findMany.mockResolvedValue([
        { id: 'ct-debit-1', source: 'plan', amount: -150, type: 'GENERATION_DEBIT' },
        { id: 'ct-refund-1', source: 'plan', amount: 150, type: 'GENERATION_REFUND' },
      ]);

      await service.handleStuckGenerations();

      expect(mockPrisma._tx.creditBalance.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma._tx.creditTransaction.create).not.toHaveBeenCalled();
    });

    it('devolve a cota de geração grátis em vez de créditos', async () => {
      const gen = makeGeneration({
        creditsConsumed: 0,
        usedFreeGeneration: true,
        usedFreeGenerationType: 'UPSCALE',
      });
      mockPrisma.generation.findMany.mockResolvedValue([gen]);

      await service.handleStuckGenerations();

      expect(mockPrisma._tx.userFreeGeneration.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { userId_type: { userId: 'user-1', type: 'UPSCALE' } },
        }),
      );
      expect(mockPrisma._tx.creditBalance.updateMany).not.toHaveBeenCalled();
    });

    it('deve pular estorno quando creditsConsumed é 0', async () => {
      const gen = makeGeneration({ creditsConsumed: 0 });
      mockPrisma.generation.findMany.mockResolvedValue([gen]);

      await service.handleStuckGenerations();

      expect(mockPrisma._tx.generation.update).toHaveBeenCalled();
      expect(mockPrisma._tx.creditBalance.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma._tx.creditTransaction.create).not.toHaveBeenCalled();
    });

    it('não deve fazer nada quando não há gerações travadas', async () => {
      mockPrisma.generation.findMany.mockResolvedValue([]);

      await service.handleStuckGenerations();

      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it('deve continuar processando se uma geração falhar', async () => {
      const gen1 = makeGeneration({ id: 'gen-1' });
      const gen2 = makeGeneration({ id: 'gen-2' });
      mockPrisma.generation.findMany.mockResolvedValue([gen1, gen2]);
      mockPrisma.$transaction
        .mockRejectedValueOnce(new Error('boom'))
        .mockImplementationOnce((fn: any) => fn(mockPrisma._tx));

      const result = await service.handleStuckGenerations();

      expect(result).toEqual({ stuckFound: 2, recovered: 1, failed: 1 });
    });

    it('deve lidar graciosamente quando creditBalance não existe', async () => {
      const gen = makeGeneration({ creditsConsumed: 150 });
      mockPrisma.generation.findMany.mockResolvedValue([gen]);
      mockPrisma._tx.creditTransaction.findMany.mockResolvedValue([
        { id: 'ct-debit-1', source: 'plan', amount: -150, type: 'GENERATION_DEBIT' },
      ]);
      mockPrisma._tx.creditBalance.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.handleStuckGenerations()).resolves.toMatchObject({ stuckFound: 1, failed: 0 });

      // A transação de estorno ainda é registrada (auditoria), como antes.
      expect(mockPrisma._tx.creditTransaction.create).toHaveBeenCalledTimes(1);
    });
  });
});
