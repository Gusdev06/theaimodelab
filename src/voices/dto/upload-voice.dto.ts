import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsNotEmpty, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { WAN3_VOICE_MAX_UPLOAD_BYTES } from '../../generations/motion-control-engine';
import { VOICE_NAME_MAX_LENGTH, VOICE_NAME_MIN_LENGTH } from '../voices.constants';

/** Voz salva a partir de um áudio que a cliente subiu (a voz da modelo no Wan 3.0), sem passar por um voice-clone. */
export class UploadVoiceDto {
  @ApiProperty({ description: 'Amostra da voz em base64 (m4a, mp3, wav, ogg ou webm; até 10 MB). Fica salva em WAV com até 14,5 s.' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(Math.ceil((WAN3_VOICE_MAX_UPLOAD_BYTES * 4) / 3) + 4)
  audio: string;

  @ApiPropertyOptional({ description: 'MIME type da amostra (só informativo; o arquivo é lido pelo conteúdo).' })
  @IsOptional()
  @IsString()
  @Matches(/^audio\/[a-z0-9.+-]+(;.*)?$/i)
  audio_mime_type?: string;

  @ApiProperty({ description: 'Nome da voz (ex.: o nome da modelo)', minLength: VOICE_NAME_MIN_LENGTH, maxLength: VOICE_NAME_MAX_LENGTH })
  @IsString()
  @MinLength(VOICE_NAME_MIN_LENGTH)
  @MaxLength(VOICE_NAME_MAX_LENGTH)
  name: string;

  @ApiPropertyOptional({
    description:
      'Id da geração da foto base da "Minha modelo" dona da voz. A voz nova de uma modelo substitui a anterior dela (1 voz por modelo).',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  model_id?: string;
}
