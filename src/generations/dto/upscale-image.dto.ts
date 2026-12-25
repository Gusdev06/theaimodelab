import { IsString, IsOptional, IsIn, IsBoolean } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class UpscaleImageDto {
  @ApiProperty({ description: 'Imagem em base64 a ser feita upscale' })
  @IsString()
  image: string;

  @ApiPropertyOptional({
    description: 'MIME type da imagem de entrada',
    default: 'image/png',
  })
  @IsOptional()
  @IsString()
  @IsIn(['image/jpeg', 'image/png'])
  mime_type?: string;

  @ApiProperty({
    description: 'Modelo Gemini a utilizar',
    enum: ['gemini-3-pro-image-preview', 'gemini-3.1-flash-image-preview'],
  })
  @IsString()
  @IsIn(['gemini-3-pro-image-preview', 'gemini-3.1-flash-image-preview'])
  model: string;

  @ApiPropertyOptional({ description: 'Variante do modelo (NB2, NBP)' })
  @IsOptional()
  @IsString()
  model_variant?: string;

  @ApiPropertyOptional({
    description:
      'Atestado de imagem (ContentSafetyInterceptor): a foto/vídeo enviado é de uma pessoa gerada por IA ou de um adulto que autorizou o uso da própria imagem. Opcional: enviado com mídia, fica ligado à geração e é o que permite o fallback para o modelo sem censura usar a foto quando o provedor bloqueia.',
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
}
