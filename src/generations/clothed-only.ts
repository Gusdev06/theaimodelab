import { BadRequestException } from '@nestjs/common';

/**
 * `clothed_only` (opcional): o resultado de uma foto enviada sai vestido. Hoje, foto recusada pelo provedor com filtro
 * é refeita no modelo sem censura; com o campo, esse desvio mantém a roupa e liga o filtro do provedor. Foto que a API
 * reconhece como criação limpa da própria conta segue como sempre: quem decide isso é a API, nunca o site.
 * O pedido fica em `generation.parameters.clothedOnly`, que sobrevive à troca de provedor e às novas tentativas da fila.
 * Sem o campo, nada muda.
 */
export function clothedOnlyParameters(dto: { clothed_only?: boolean }): { clothedOnly?: true } {
  return dto.clothed_only === true ? { clothedOnly: true } : {};
}

export function isClothedOnly(parameters: unknown): boolean {
  return (
    !!parameters &&
    typeof parameters === 'object' &&
    !Array.isArray(parameters) &&
    (parameters as Record<string, unknown>).clothedOnly === true
  );
}

/** A ferramenta de despir não combina com o campo: recusa antes de gravar e de cobrar. */
export function assertNotClothedOnly(dto: { clothed_only?: boolean }): void {
  if (dto.clothed_only !== true) return;
  throw new BadRequestException({
    code: 'CLOTHED_ONLY_UNSUPPORTED',
    message: 'Este modelo não aceita clothed_only.',
  });
}
