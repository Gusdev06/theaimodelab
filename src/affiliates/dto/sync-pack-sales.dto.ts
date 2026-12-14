import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  PACK_AFFILIATE_CODE_PATTERN,
  PACK_MAX_CENTS,
  PACK_OPAQUE_REF_PATTERN,
  PACK_SALE_CURRENCIES,
  PACK_SALE_STATUSES,
  PACK_SALES_MAX_ITEMS,
  PackSaleStatus,
} from '../affiliate-pack-sales';

export class PackSaleItemDto {
  @ApiProperty({ example: 'a1b2c3d4e5f6a1b2c3d4e5f6', description: '24 hex opacos (hash do token da venda)' })
  @Matches(PACK_OPAQUE_REF_PATTERN)
  saleRef: string;

  @ApiPropertyOptional({ nullable: true, example: '0f1e2d3c4b5a69788796a5b4', description: '24 hex opacos do comprador' })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Matches(PACK_OPAQUE_REF_PATTERN)
  buyerRef?: string | null;

  @ApiProperty({ example: 'SEAYDAAGO' })
  @Matches(PACK_AFFILIATE_CODE_PATTERN)
  affiliateCode: string;

  @ApiProperty({ enum: PACK_SALE_CURRENCIES })
  @IsIn(PACK_SALE_CURRENCIES)
  currency: (typeof PACK_SALE_CURRENCIES)[number];

  @ApiProperty({ description: 'Bruto que o cliente pagou' })
  @IsInt()
  @Min(0)
  @Max(PACK_MAX_CENTS)
  saleAmountCents: number;

  @ApiProperty({ description: 'Líquido da Perfect Pay (base da comissão)' })
  @IsInt()
  @Min(0)
  @Max(PACK_MAX_CENTS)
  netAmountCents: number;

  @ApiProperty({ example: 35 })
  @IsInt()
  @Min(0)
  @Max(100)
  commissionPercent: number;

  @ApiProperty()
  @IsInt()
  @Min(0)
  @Max(PACK_MAX_CENTS)
  commissionCents: number;

  @ApiProperty({ enum: PACK_SALE_STATUSES })
  @IsIn(PACK_SALE_STATUSES)
  status: PackSaleStatus;

  @ApiProperty({ example: '2026-12-11T15:00:00.000Z' })
  @IsISO8601({ strict: true })
  approvedAt: string;

  @ApiPropertyOptional({ nullable: true, description: 'Obrigatório quando status = PAID' })
  @ValidateIf((item: PackSaleItemDto, value) => item.status === 'PAID' || (value !== null && value !== undefined))
  @IsISO8601({ strict: true })
  paidAt?: string | null;
}

/** Lista COMPLETA das vendas do Pack por afiliada, mandada pelo cockpit de hora em hora. */
export class SyncPackSalesDto {
  @ApiProperty({ type: [PackSaleItemDto] })
  @IsArray()
  @ArrayMaxSize(PACK_SALES_MAX_ITEMS)
  @ValidateNested({ each: true })
  @Type(() => PackSaleItemDto)
  sales: PackSaleItemDto[];

  @ApiPropertyOptional({ description: 'Apaga as vendas que não vieram no corpo' })
  @IsOptional()
  @IsBoolean()
  replace?: boolean;

  @ApiPropertyOptional({ description: 'Com replace, deixa a lista vazia apagar a tabela inteira' })
  @IsOptional()
  @IsBoolean()
  allowEmpty?: boolean;
}
