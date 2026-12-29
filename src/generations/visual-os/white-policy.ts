import { COMMERCIAL_WHITE_SCOPE, VosConfigReader, permittedScopeOf } from './vos-scope';

/**
 * R49 · A1 (TRD-06, TRD-17, TRO-05) · recusa terminal no escopo white (`VOS_WHITE_POLICY_TERMINAL`).
 *
 * Hoje, quando o filtro do provedor recusa um pedido, o processor desvia: troca de fornecedor (`tryFallback`, ex.: Veo
 * → MiniMax), manda ao modelo sem censura (`fallbackToSeedream`) ou reescreve o texto com IA e tenta de novo
 * (`retryWithRefinedPrompt`). Na TAML é o comportamento combinado. No pedido white da Funvmake é o contrário do
 * pedido: a recusa tem que encerrar a geração.
 *
 * Com a chave `on` e a geração carimbada com `parameters.vos_scope.permitted_scope = 'commercial_white'` (ver
 * `vos-scope.ts`), a recusa de política segue o caminho que já existe para "bloqueio sem desvio": o erro ORIGINAL do
 * provedor encerra a geração (irrecuperável, sem retry do BullMQ), com o código de falha que ele já teria e o estorno
 * de toda falha (`handleFailure`). As travas de menor de idade e de texto que cita menor decidem antes e continuam
 * iguais. A regra do white vem antes da conferência das fotos (atestado, foto própria): no white o atestado não destrava
 * desvio nenhum, então a recusa encerra com o código de política, sem conferir nem gravar a trilha de um desvio que não
 * acontece. Falha TÉCNICA (não é recusa de política) segue o desvio de hoje, mesmo no white e mesmo com foto própria.
 *
 * Pedido da TAML, pedido sem carimbo e chave desligada: desvio e reescrita como hoje, sem nenhuma leitura a mais.
 */

export const VOS_WHITE_POLICY_TERMINAL_KEY = 'VOS_WHITE_POLICY_TERMINAL';

/** Só `on` liga; ausente ou qualquer outro valor = desligado. Lida a cada recusa (desliga sem deploy). */
export function whitePolicyTerminalEnabled(config: VosConfigReader): boolean {
  return config.get(VOS_WHITE_POLICY_TERMINAL_KEY, 'off') === 'on';
}

export function isCommercialWhiteScope(parameters: unknown): boolean {
  return permittedScopeOf(parameters) === COMMERCIAL_WHITE_SCOPE;
}

/** Quem já tem os parâmetros da geração na mão (o `tryFallback`): decisão sem banco. */
export function whitePolicyBlocksFallback(config: VosConfigReader, parameters: unknown): boolean {
  return whitePolicyTerminalEnabled(config) && isCommercialWhiteScope(parameters);
}

export interface WhitePolicyDeps {
  config: VosConfigReader;
  prisma: {
    generation: {
      findUnique(args: {
        where: { id: string };
        select: { parameters: true };
      }): Promise<{ parameters: unknown } | null>;
    };
  };
  logger: { warn(message: string): void };
}

/**
 * Para os desvios dentro do handler (`fallbackToSeedream`, `retryWithRefinedPrompt`), que não têm os parâmetros: lê
 * só `parameters` da geração, e só com a chave ligada. Erro de banco nunca libera o desvio (mesma regra da guarda de
 * segurança): conta como white.
 */
export async function whitePolicyBlocksFallbackFor(
  deps: WhitePolicyDeps,
  generationId: string,
): Promise<boolean> {
  if (!whitePolicyTerminalEnabled(deps.config)) return false;
  try {
    const row = await deps.prisma.generation.findUnique({
      where: { id: generationId },
      select: { parameters: true },
    });
    return isCommercialWhiteScope(row?.parameters);
  } catch (error) {
    // Só o código: a mensagem do Prisma pode trazer os parâmetros (e o prompt).
    const code = (error as { code?: unknown } | null)?.code;
    deps.logger.warn(
      `[VOS_WHITE] gen=${generationId}: escopo ilegível (${typeof code === 'string' ? code : 'sem código'}) — sem desvio`,
    );
    return true;
  }
}

/** Linha de log do encerramento (sem prompt nem texto do provedor). */
export function whitePolicyLogLine(generationId: string, where: string): string {
  return `[VOS_WHITE] gen=${generationId} ${where}: recusa de política no escopo commercial_white — terminal, sem desvio de fornecedor nem reescrita do texto`;
}
