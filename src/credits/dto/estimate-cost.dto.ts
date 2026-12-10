import { IsEnum, IsOptional, IsInt, IsBoolean, IsNumber, IsString, Max, MaxLength, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { FreeGenerationType, GenerationType, Resolution } from '@prisma/client';

export class EstimateCostDto {
  @ApiProperty({ enum: GenerationType })
  @IsEnum(GenerationType)
  type: GenerationType;

  @ApiProperty({ enum: Resolution })
  @IsEnum(Resolution)
  resolution: Resolution;

  @ApiPropertyOptional({ description: 'Duration in seconds (for video types)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  durationSeconds?: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  hasAudio?: boolean;

  @ApiPropertyOptional({ description: 'Number of samples to generate', default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  sampleCount?: number;

  @ApiPropertyOptional({ description: 'Model variant (e.g. NB2, NBP, VEO_FAST, VEO_MAX)' })
  @IsOptional()
  @IsString()
  modelVariant?: string;

  @ApiPropertyOptional({
    description:
      'Nome do modelo (ex.: veo3_fast, nano-banana-2). Quando enviado, a variante de cobrança é derivada dele no servidor e modelVariant só é conferido (400 MODEL_VARIANT_MISMATCH se divergir).',
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiPropertyOptional({
    description: 'Indica se a geração inclui um vídeo de input (afeta pricing do Gemini Omni)',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  hasVideoInput?: boolean;

  @ApiPropertyOptional({
    description: 'Segundos do vídeo de referência enviado (o Seedance conta esses segundos no preço)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(600)
  referenceVideoSeconds?: number;

  @ApiPropertyOptional({
    enum: FreeGenerationType,
    description: 'Override do tipo de geração grátis (opcional, normalmente derivado de type + modelVariant)',
  })
  @IsOptional()
  @IsEnum(FreeGenerationType)
  freeGenerationType?: FreeGenerationType;

  @ApiPropertyOptional({
    description:
      'Correção de uma foto: id da geração de origem. Unlocked elegível à 1ª correção grátis = creditsRequired 0.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  fix_of_generation_id?: string;
}

export class EstimateCostResponseDto {
  @ApiProperty()
  creditsRequired: number;

  @ApiProperty()
  hasSufficientBalance: boolean;

  @ApiProperty({ description: 'Se o usuário tem uma geração grátis compatível com este request' })
  canUseFreeGeneration: boolean;

  @ApiPropertyOptional({
    enum: FreeGenerationType,
    description: 'Tipo de geração grátis que seria consumida (se canUseFreeGeneration=true)',
  })
  freeGenerationType: FreeGenerationType | null;

  @ApiProperty({ description: 'Quantas gerações grátis deste tipo o usuário tem' })
  freeGenerationsRemainingForType: number;

  @ApiPropertyOptional({
    description: 'true quando o pedido traz fix_of_generation_id e a 1ª correção grátis do Unlocked vale',
  })
  freeFix?: boolean;

  @ApiPropertyOptional({
    description:
      'Duração máxima (s) que a grátis cobre neste modelo (ex.: 5 no Motion Control e no Kling); null sem teto de duração. Acima disso a geração cobra créditos.',
    nullable: true,
  })
  freeGenerationMaxSeconds?: number | null;

  @ApiPropertyOptional({ description: 'C4: a conta tinha grátis do tipo, mas o pedido passou do teto da grátis (cobra créditos)' })
  freeGenCapExceeded?: boolean;

  @ApiPropertyOptional({ description: 'C4: teto da grátis do tipo (maior resolução aceita e duração máxima)' })
  freeGenCap?: { maxResolution: string | null; maxSeconds: number | null } | null;
}
