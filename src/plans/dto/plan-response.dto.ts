import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class PlanResponseDto {
  @ApiProperty() id: string;
  @ApiProperty() slug: string;
  @ApiProperty() name: string;
  @ApiPropertyOptional() description: string | null;
  @ApiProperty({ description: 'Preço em centavos na moeda resolvida' })
  priceCents: number;
  @ApiProperty({ example: 'BRL' }) currency: string;
  @ApiProperty() creditsPerMonth: number;
  @ApiProperty() maxConcurrentGenerations: number;
  @ApiProperty() hasWatermark: boolean;
  @ApiPropertyOptional() galleryRetentionDays: number | null;
  @ApiProperty() hasApiAccess: boolean;
  @ApiProperty({ description: 'Posição na vitrine e ordem de upgrade (plans.sort_order)' })
  sortOrder: number;
  @ApiProperty({ example: 'month', description: "'month' ou 'year' (anual: 12 meses, créditos mensais)" })
  billingInterval: string;
  @ApiPropertyOptional({ description: 'Nos anuais: slug do plano mensal irmão' })
  basePlanSlug?: string | null;
  @ApiPropertyOptional({ description: 'Link de checkout da assinatura mensal (Perfect Pay)' })
  checkoutUrl?: string | null;
  @ApiPropertyOptional({ description: 'Plano de 1º mês de entrada (candy-vitrine): créditos do 1º mês; depois, creditsPerMonth' })
  firstMonthCredits?: number | null;
  @ApiPropertyOptional({ description: 'Planos novos (candy-vitrine): preço do mensal irmão na mesma moeda (renovação do 1º mês, riscado e economia do trimestral)' })
  basePriceCents?: number | null;
}

export class CreditPackageResponseDto {
  @ApiProperty() id: string;
  @ApiProperty() name: string;
  @ApiProperty() credits: number;
  @ApiProperty() priceCents: number;
  @ApiProperty({ example: 'BRL' }) currency: string;
  @ApiPropertyOptional({ description: 'candy-vitrine L28: pacote só para assinante (braço B do A/B); sem link de checkout' })
  locked?: boolean;
}
