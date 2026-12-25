import {
  IsString,
  IsOptional,
  IsEnum,
  IsIn,
  IsArray,
  IsBoolean,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Resolution } from '@prisma/client';

export class ImageInputDto {
  @ApiProperty({ description: 'Imagem em base64' })
  @IsString()
  base64: string;

  @ApiPropertyOptional({
    description: 'MIME type da imagem',
    default: 'image/png',
  })
  @IsOptional()
  @IsString()
  @IsIn(['image/jpeg', 'image/png'])
  mime_type?: string;
}

export class GenerateImageDto {
  @ApiProperty({
    description: 'Prompt de texto para gerar/editar a imagem',
    example: 'A futuristic cityscape at sunset, cyberpunk style',
  })
  @IsString()
  prompt: string;

  @ApiProperty({
    description: 'Modelo a utilizar',
    enum: [
      'gemini-3-pro-image-preview',
      'gemini-3.1-flash-image-preview',
      'sem-censura',
      'gpt-image-2',
      'gpt-image-2-5',
      'seedream-5-lite',
      'deepdeep',
    ],
  })
  @IsString()
  @IsIn([
    'gemini-3-pro-image-preview',
    'gemini-3.1-flash-image-preview',
    'sem-censura',
    'gpt-image-2',
    'gpt-image-2-5',
    'seedream-5-lite',
    'deepdeep',
  ])
  model: string;

  @ApiProperty({ enum: Resolution })
  @IsEnum(Resolution)
  resolution: Resolution;

  @ApiPropertyOptional({
    description: 'Proporcao da imagem',
    enum: [
      '1:1',
      '3:2',
      '2:3',
      '3:4',
      '4:3',
      '4:5',
      '5:4',
      '9:16',
      '16:9',
      '21:9',
    ],
  })
  @IsOptional()
  @IsString()
  @IsIn([
    '1:1',
    '3:2',
    '2:3',
    '3:4',
    '4:3',
    '4:5',
    '5:4',
    '9:16',
    '16:9',
    '21:9',
  ])
  aspect_ratio?: string;

  @ApiPropertyOptional({
    description: 'MIME type da imagem de saida',
    example: 'image/png',
  })
  @IsOptional()
  @IsString()
  @IsIn(['image/png', 'image/jpeg'])
  mime_type?: string;

  @ApiPropertyOptional({
    description:
      'Imagens de input para edicao/referencia. Se presente, o tipo sera IMAGE_TO_IMAGE.',
    type: [ImageInputDto],
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ImageInputDto)
  images?: ImageInputDto[];

  @ApiPropertyOptional({
    description: 'Variante do modelo (NB2, NBP)',
  })
  @IsOptional()
  @IsString()
  model_variant?: string;

  @ApiPropertyOptional({
    description:
      'Se true, processa a geração no modo ilimitado (sem consumir créditos). Requer plano com modo ilimitado habilitado para o modelo/resolução.',
    default: false,
  })
  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  unlimited?: boolean;

  @ApiPropertyOptional({
    description:
      'Atestado de imagem (ContentSafetyInterceptor): a foto é de uma pessoa gerada por IA ou de um adulto que autorizou o uso da própria imagem. Obrigatório na ferramenta de despir (model deepdeep) e no modelo sem censura (sem-censura) com foto: sem true, 400 CONSENT_REQUIRED. Nos demais modelos, opcional: enviado com foto, fica ligado à geração e é o que permite o fallback para o modelo sem censura usar a foto quando o provedor bloqueia.',
  })
  @IsOptional()
  @IsBoolean()
  consent_confirmed?: boolean;

  @ApiPropertyOptional({
    description:
      'Se true, o resultado sai vestido. Vale quando a foto enviada não é uma criação da própria conta: o pedido nunca cai no modelo sem censura; se o provedor bloquear, a reserva mantém a roupa e usa o filtro do provedor. Foto que a API reconhece como criação da conta segue como hoje. Sem o campo, nada muda.',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  clothed_only?: boolean;

  @ApiPropertyOptional({
    description:
      'Correção de uma foto (fluxo Corrigir): id da geração de origem. No Unlocked, a 1ª correção de uma foto paga sai grátis quando a origem é elegível (GET /generations/:id/free-fix); fora disso, cobra normal.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  fix_of_generation_id?: string;
}
