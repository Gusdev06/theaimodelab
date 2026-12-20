import { ConfigService } from '@nestjs/config';
import { UploadPurpose } from '../dto/presigned-url.dto';
import { UploadsService } from '../uploads.service';

it('o link de envio só vale para o tipo pedido: content-type entra na assinatura', async () => {
  const env: Record<string, string> = { S3_ENDPOINT: 'https://storage.teste', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b', S3_BUCKET_NAME: 'c' };
  const service = new UploadsService({ get: (key: string, fallback?: string) => env[key] ?? fallback } as unknown as ConfigService);
  const { uploadUrl } = await service.generatePresignedUrl({ filename: 'a.mp3', contentType: 'audio/mpeg', purpose: UploadPurpose.AVATAR_AUDIO });
  expect(new URL(uploadUrl).searchParams.get('X-Amz-SignedHeaders')).toBe('content-type;host');
});
