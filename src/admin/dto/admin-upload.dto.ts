import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsNotEmpty, IsString } from 'class-validator';

/** Só mídia e PDF: o arquivo fica público, então nada que o navegador execute (html, svg). */
export const ADMIN_UPLOAD_CONTENT_TYPES = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/heic',
  'image/heif',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/x-m4a',
  'audio/wav',
  'audio/webm',
  'audio/ogg',
  'application/pdf',
];

export class AdminUploadDto {
  @ApiProperty({ example: 'hero-image.jpg' })
  @IsString()
  @IsNotEmpty()
  filename: string;

  @ApiProperty({ example: 'image/jpeg', enum: ADMIN_UPLOAD_CONTENT_TYPES })
  @IsIn(ADMIN_UPLOAD_CONTENT_TYPES, {
    message: `contentType deve ser um dos seguintes: ${ADMIN_UPLOAD_CONTENT_TYPES.join(', ')}`,
  })
  contentType: string;

  @ApiProperty({
    example: 'landing',
    description: 'Subpasta dentro de admin_assets (ex: landing, gallery, testimonials)',
  })
  @IsString()
  @IsNotEmpty()
  folder: string;
}
