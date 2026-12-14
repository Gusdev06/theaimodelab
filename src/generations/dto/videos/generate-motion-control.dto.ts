import { IsString, IsOptional, IsIn, IsBoolean, MaxLength, IsArray, ArrayMaxSize, Matches } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  WAN3_REFERENCE_MAX_EXTRA_IMAGES,
  WAN3_REFERENCE_PROMPT_MAX_LENGTH,
  WAN3_SPEECH_MAX_LENGTH,
  WAN3_VOICE_MAX_UPLOAD_BYTES,
} from '../../motion-control-engine';

export class GenerateMotionControlDto {
  @ApiProperty({ description: 'Vídeo de referência em base64' })
  @IsString()
  video: string;

  @ApiPropertyOptional({
    description: 'MIME type do vídeo',
    enum: ['video/mp4', 'video/quicktime', 'video/x-matroska'],
    default: 'video/mp4',
  })
  @IsOptional()
  @IsString()
  @IsIn(['video/mp4', 'video/quicktime', 'video/x-matroska'])
  video_mime_type?: string;

  @ApiProperty({ description: 'Imagem de substituição em base64' })
  @IsString()
  image: string;

  @ApiPropertyOptional({
    description: 'MIME type da imagem',
    enum: ['image/jpeg', 'image/png', 'image/webp'],
    default: 'image/jpeg',
  })
  @IsOptional()
  @IsString()
  @IsIn(['image/jpeg', 'image/png', 'image/webp'])
  image_mime_type?: string;

  @ApiPropertyOptional({
    description:
      "Só no 'wan3-reference': fotos das outras pessoas da cena, em base64 (até 2). Viram 'Image 2' e 'Image 3', na ordem. É o casal e o trio dos templates do Genspicy.",
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(WAN3_REFERENCE_MAX_EXTRA_IMAGES)
  @IsString({ each: true })
  extra_images?: string[];

  @ApiPropertyOptional({
    description: 'MIME type de cada foto de `extra_images`, na mesma ordem (padrão image/jpeg).',
    type: [String],
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(WAN3_REFERENCE_MAX_EXTRA_IMAGES)
  @IsIn(['image/jpeg', 'image/png', 'image/webp'], { each: true })
  extra_image_mime_types?: string[];

  @ApiPropertyOptional({
    description: 'Resolução do vídeo gerado. Kling: 720p ou 1080p. Wan 2.2 Animate: 480p ou 720p.',
    enum: ['480p', '720p', '1080p'],
    default: '720p',
  })
  @IsOptional()
  @IsString()
  @IsIn(['480p', '720p', '1080p'])
  resolution?: string;

  @ApiPropertyOptional({
    description:
      "Motor. 'kling' (padrão): a pessoa da foto faz o movimento do vídeo (Kling 2.6, com filtro). 'wan-replace': troca a pessoa do vídeo pela da foto, mantendo movimento, cenário, câmera e luz (Wan 2.2 Animate na WaveSpeed). 'wan-animate': a foto ganha o movimento do vídeo (Wan 2.2 Animate). 'wan3-reference': gera a cena do vídeo de novo com a pessoa da foto (Wan 3.0 reference-to-video, 'Image 1' = quem, 'Video 1' = cena; cobra referência + saída). 'head-swap': troca só a cabeça e o rosto da pessoa do vídeo pelos da foto, mantendo roupa, corpo, cenário, câmera e som (WaveSpeed video-head-swap + video-face-swap; 480p ou 720p, até 15 s). Os Wan e o head-swap cobram por segundo e não usam geração grátis.",
    enum: ['kling', 'wan-replace', 'wan-animate', 'wan3-reference', 'head-swap'],
    default: 'kling',
  })
  @IsOptional()
  @IsString()
  @IsIn(['kling', 'wan-replace', 'wan-animate', 'wan3-reference', 'head-swap'])
  engine?: string;

  @ApiPropertyOptional({
    description:
      'Só no Wan: orientação curta (ex.: "mantenha a roupa e o fundo do vídeo"). Wan 2.2: até 600 caracteres (o resto é cortado); Wan 3.0: até 1.500 (o papel de cada pessoa da cena).',
    example: 'Keep the exact motion, outfit, background and lighting of the video.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(WAN3_REFERENCE_PROMPT_MAX_LENGTH)
  prompt?: string;

  @ApiPropertyOptional({
    description:
      "Só no 'wan3-reference': amostra da voz da modelo em base64 (m4a, mp3, wav, ogg ou webm; até 10 MB). A API usa os primeiros 14,5 s (mínimo 1 s) e manda à kie como 'Audio 1'. Na reserva da WaveSpeed a voz não vai.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(Math.ceil((WAN3_VOICE_MAX_UPLOAD_BYTES * 4) / 3) + 4)
  reference_audio?: string;

  @ApiPropertyOptional({
    description:
      "Só no 'wan3-reference': id de uma voz salva da conta (GET /api/v1/voices) no lugar de `reference_audio`. Com os dois, vale o `reference_audio`.",
  })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{1,64}$/)
  voice_profile_id?: string;

  @ApiPropertyOptional({ description: 'MIME type da amostra de voz (só informativo; o arquivo é lido pelo conteúdo).' })
  @IsOptional()
  @IsString()
  @Matches(/^audio\/[a-z0-9.+-]+(;.*)?$/i)
  reference_audio_mime_type?: string;

  @ApiPropertyOptional({
    description: "Só no 'wan3-reference': a frase que a modelo fala no vídeo, na língua em que foi escrita (até 300 caracteres).",
    example: 'Oi, amor. Eu sou a Mia, feita só pra você.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(WAN3_SPEECH_MAX_LENGTH)
  speech_text?: string;

  @ApiPropertyOptional({
    description:
      'Atestado de imagem (ContentSafetyInterceptor): a foto é de uma pessoa gerada por IA ou de um adulto que autorizou o uso da própria imagem. Obrigatório (true) nesta rota; sem ele, 400 CONSENT_REQUIRED.',
  })
  @IsOptional()
  @IsBoolean()
  consent_confirmed?: boolean;
}
