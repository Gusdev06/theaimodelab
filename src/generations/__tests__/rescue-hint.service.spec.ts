import {
  RESCUE_HINT_MIN_RESCUES,
  RESCUE_HINT_WINDOW_MS,
  RESCUE_MODEL_USED,
  RescueHintService,
} from '../rescue-hint.service';

/**
 * Resgate → Unlocked direto (TKT-401): 2 resgates em 7 dias abrem o gerador no Unlocked 2K. A consulta é um count por
 * usuário (índice de userId), e a flag desligada não toca no banco.
 */
describe('RescueHintService · resgate → Unlocked direto', () => {
  const NOW = new Date('2026-11-30T12:00:00.000Z');
  const ORIGINAL_FLAG = process.env.RESCUE_TO_UNLOCKED;

  afterEach(() => {
    if (ORIGINAL_FLAG === undefined) delete process.env.RESCUE_TO_UNLOCKED;
    else process.env.RESCUE_TO_UNLOCKED = ORIGINAL_FLAG;
  });

  function make(rescues: number | Error) {
    const count = jest.fn(async () => {
      if (rescues instanceof Error) throw rescues;
      return rescues;
    });
    const prisma = { generation: { count } };
    return { service: new RescueHintService(prisma as any), count };
  }

  it('conta só os resgates do próprio usuário na janela de 7 dias', async () => {
    delete process.env.RESCUE_TO_UNLOCKED;
    const { service, count } = make(0);

    await service.getHint('u-1', NOW);

    expect(count).toHaveBeenCalledTimes(1);
    expect(count).toHaveBeenCalledWith({
      where: {
        userId: 'u-1',
        modelUsed: RESCUE_MODEL_USED,
        createdAt: { gte: new Date(NOW.getTime() - RESCUE_HINT_WINDOW_MS) },
      },
    });
    expect(RESCUE_MODEL_USED).toBe('sem-censura-fallback');
    expect(RESCUE_HINT_WINDOW_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it.each([
    [0, false],
    [1, false],
    [RESCUE_HINT_MIN_RESCUES, true],
    [411, true],
  ])('%i resgates na semana → suggestUnlocked %s', async (rescues, expected) => {
    delete process.env.RESCUE_TO_UNLOCKED;
    const { service } = make(rescues);

    await expect(service.getHint('u-1', NOW)).resolves.toEqual({ suggestUnlocked: expected, count: rescues });
  });

  it('RESCUE_TO_UNLOCKED=off: não sugere e não consulta o banco', async () => {
    process.env.RESCUE_TO_UNLOCKED = 'off';
    const { service, count } = make(50);

    await expect(service.getHint('u-1', NOW)).resolves.toEqual({ suggestUnlocked: false, count: 0 });
    expect(count).not.toHaveBeenCalled();
  });

  it('qualquer outro valor da flag mantém ligado (só "off" desliga)', async () => {
    process.env.RESCUE_TO_UNLOCKED = 'on';
    const { service } = make(3);

    await expect(service.getHint('u-1', NOW)).resolves.toEqual({ suggestUnlocked: true, count: 3 });
  });

  it('erro do banco sobe (a tela trata erro no hint como "nada muda")', async () => {
    delete process.env.RESCUE_TO_UNLOCKED;
    const { service } = make(new Error('connection reset'));

    await expect(service.getHint('u-1', NOW)).rejects.toThrow('connection reset');
  });
});
