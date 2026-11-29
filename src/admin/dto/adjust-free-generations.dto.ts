import { IsEnum, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { FreeGenerationType } from '@prisma/client';

export class AdjustFreeGenerationsDto {
  @ApiProperty({
    enum: FreeGenerationType,
    description: 'Tipo de geração grátis a ajustar',
  })
  @IsEnum(FreeGenerationType)
  type: FreeGenerationType;

  @ApiProperty({
    description: 'Quantidade (valor absoluto) de gerações grátis a definir',
    example: 1,
  })
  @IsInt()
  @Min(0)
  amount: number;

  @ApiPropertyOptional({
    description:
      'Código da venda do Pack na Perfect Pay (reforço da isca). Com PP_BUNDLE_SALE_DEDUPE=on, a venda já entregue pelo webhook não é gravada de novo e o webhook que chegar depois não soma outro bundle.',
    example: 'PPCPMTB123ABC',
  })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  sale_code?: string;
}
