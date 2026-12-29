import { GenerationStatus, Prisma } from '@prisma/client';

/**
 * R49 · E-03 · guardas do razão de créditos sob concorrência (TKT-733).
 *
 * Tudo aqui só age com `VOS_LEDGER_GUARDS=on`, lida na hora da chamada. Ausente ou qualquer outro valor = off, e com
 * off o código chamador segue exatamente o caminho de antes (as funções abaixo nem são chamadas).
 *
 *  - A2: o estorno lê o razão DEPOIS da trava do saldo, na mesma transação (`CreditsService.refundUnderLock`).
 *  - A3: a passagem para estado terminal é condicional (`updateMany` com status não-terminal); quem perde a corrida
 *    não grava nem estorna.
 *    Cobre o processor da fila `generation` e o vigia. NÃO cobre o vídeo de avatar: o webhook da HeyGen
 *    (`heygen-webhook.service.ts`) e o `failGeneration` do `avatar.processor` ainda gravam o estado terminal só por id.
 *    Ficou fora de propósito (revisão E03-R2): outras PRs do lote mexem nos providers, e o caso exige o webhook chegar
 *    perto do prazo de vídeo do vigia. Próximo item: chamar `transitionGenerationToTerminal` nesses dois pontos.
 *  - A11: o evento de falha anuncia o estorno que de fato aconteceu.
 */
export const VOS_LEDGER_GUARDS = 'VOS_LEDGER_GUARDS';

/** A4: varredura de FAILED com débito acima do estornado. off = nada · dry = só registra · on = estorna o que falta. */
export const VOS_REFUND_SWEEP = 'VOS_REFUND_SWEEP';

/** O mínimo do ConfigService que as guardas usam (o mesmo `get(chave, padrão)` do processor). */
export interface FlagReader {
  get<T = string>(key: string, defaultValue?: T): T | undefined;
}

function readFlag(
  config: FlagReader | undefined,
  key: string,
  fallback: string,
): string {
  const raw = config ? config.get<string>(key, fallback) : process.env[key];
  return (raw ?? fallback).toString().trim().toLowerCase();
}

/** `VOS_LEDGER_GUARDS=on` liga; ausente, vazio ou qualquer outro valor = off (comportamento de antes). */
export function ledgerGuardsOn(config?: FlagReader): boolean {
  return readFlag(config, VOS_LEDGER_GUARDS, 'off') === 'on';
}

export type RefundSweepMode = 'off' | 'dry' | 'on';

/** `VOS_REFUND_SWEEP`: só `dry` e `on` contam; ausente ou valor desconhecido = off. */
export function refundSweepMode(config?: FlagReader): RefundSweepMode {
  const value = readFlag(config, VOS_REFUND_SWEEP, 'off');
  return value === 'on' || value === 'dry' ? value : 'off';
}

/** Estados de onde uma geração ainda pode ir para COMPLETED ou FAILED. */
export const NON_TERMINAL_GENERATION_STATUSES: GenerationStatus[] = [
  GenerationStatus.PENDING,
  GenerationStatus.PROCESSING,
];

type GenerationWriter = {
  generation: Pick<Prisma.TransactionClient['generation'], 'updateMany'>;
};

/**
 * Passa a geração para um estado terminal só se ela ainda não terminou (A3). Devolve `true` se ESTA chamada fez a
 * passagem; `false` se outra (job, vigia, conclusão) chegou antes, e aí quem chamou não grava nem estorna nada.
 */
export async function transitionGenerationToTerminal(
  client: GenerationWriter,
  generationId: string,
  data: Prisma.GenerationUpdateManyMutationInput,
): Promise<boolean> {
  const { count } = await client.generation.updateMany({
    where: {
      id: generationId,
      status: { in: NON_TERMINAL_GENERATION_STATUSES },
    },
    data,
  });
  return count === 1;
}

type CompletionClient = {
  $transaction<R>(fn: (tx: Prisma.TransactionClient) => Promise<R>): Promise<R>;
};

export interface GuardedCompletionInput {
  generationId: string;
  /** O mesmo `updateData` montado pelo completeGeneration (status, modelUsed, tempos, parameters mesclado). */
  updateData: Record<string, unknown>;
  outputRows: Prisma.GenerationOutputCreateManyInput[];
  expiresAt: Date | null;
}

/**
 * Conclusão com transição condicional (A3), na mesma transação das saídas e do prazo da galeria. Se a geração já
 * terminou (o vigia a encerrou e estornou, ou outra conclusão chegou antes), nada é gravado e volta `null`: a cliente
 * não fica com a saída E com os créditos. Devolve o dono da geração para o evento SSE.
 */
export async function completeGenerationGuarded(
  prisma: CompletionClient,
  input: GuardedCompletionInput,
): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    const moved = await transitionGenerationToTerminal(
      tx,
      input.generationId,
      input.updateData as Prisma.GenerationUpdateManyMutationInput,
    );
    if (!moved) return null;
    await tx.generationOutput.createMany({ data: input.outputRows });
    if (input.expiresAt) {
      // mesma trava da conta ativa na escrita do caminho de antes (guarda legal)
      await tx.generation.updateMany({
        where: { id: input.generationId, user: { isActive: true } },
        data: { expiresAt: input.expiresAt },
      });
    }
    const owner = await tx.generation.findUnique({
      where: { id: input.generationId },
      select: { userId: true },
    });
    return owner?.userId ?? null;
  });
}

/**
 * Créditos anunciados no evento de falha (A11). Com a guarda off, o anúncio de antes (o valor cobrado); com on, o
 * que o estorno de fato devolveu (0 quando não havia débito ou já tinha sido estornado).
 */
export function failureEventRefundedCredits(input: {
  guardsOn: boolean;
  usedFreeGeneration?: boolean;
  creditsConsumed: number;
  refundedCredits: number | undefined;
}): number {
  if (input.usedFreeGeneration) return 0;
  if (!input.guardsOn) return input.creditsConsumed;
  return typeof input.refundedCredits === 'number' ? input.refundedCredits : 0;
}
