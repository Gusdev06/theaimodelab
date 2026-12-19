import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  S3Client,
  PutObjectCommand,
  PutObjectCommandInput,
  GetObjectCommand,
  ListObjectsV2Command,
  ListObjectsV2CommandOutput,
  DeleteObjectsCommand,
  DeleteObjectsCommandOutput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'crypto';
import * as sharp from 'sharp';
import * as ffmpeg from 'fluent-ffmpeg';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import * as fs from 'fs';
import * as path from 'path';

ffmpeg.setFfmpegPath(ffmpegInstaller.path);
import { PresignedUrlDto } from './dto/presigned-url.dto';
import { storedContentType } from './stored-content-type';
import { PresignedUrlResponseDto } from './dto/presigned-url-response.dto';

/** Quantas chaves recusadas entram na mensagem do erro (a lista completa fica em `failedKeys`). */
const STRICT_DELETE_KEYS_IN_MESSAGE = 5;

/**
 * Falha do deleteByPrefixStrict: a pasta NÃO está confirmada como apagada. `deleted` diz quantos objetos o bucket
 * confirmou antes da falha; `failedKeys`, quais ele recusou (Errors[] do DeleteObjects).
 */
export class StorageDeleteError extends Error {
  constructor(
    message: string,
    readonly prefix: string,
    readonly deleted: number,
    readonly failedKeys: string[],
  ) {
    super(message);
    this.name = 'StorageDeleteError';
  }
}

function describeStorageFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

/** Espera antes de cada nova tentativa de envio (a primeira sai na hora). */
export const STORAGE_PUT_RETRY_DELAYS_MS: readonly number[] = [700, 2_500];

/**
 * Passado este tempo não repete mais. Storage que demora para falhar não pode segurar o pedido: a geração ainda sem
 * cobrança é encerrada em 10 min (cron de presas).
 */
export const STORAGE_PUT_RETRY_WINDOW_MS = 60_000;

/**
 * Vale repetir o envio? Recusa definitiva (4xx, fora 408 e 429) não muda repetindo. O resto costuma passar: rede, 5xx
 * e resposta que não é XML (página de erro em texto puro), que o SDK não repete quando o status é fora do padrão.
 */
export function isRetryableStorageError(error: unknown): boolean {
  const failure = error as {
    $metadata?: { httpStatusCode?: number };
    $response?: { statusCode?: number };
  } | null;
  const status =
    failure?.$metadata?.httpStatusCode ?? failure?.$response?.statusCode;
  if (status === undefined) return true;
  return status >= 500 || status === 408 || status === 429;
}

@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);
  private readonly s3Client: S3Client | null;
  private readonly bucketName: string;
  private readonly publicUrlBase: string;

  constructor(private readonly configService: ConfigService) {
    const endpoint = this.configService.get<string>('S3_ENDPOINT');
    this.bucketName = this.configService.get<string>(
      'S3_BUCKET_NAME',
      'ai-generations',
    );
    this.publicUrlBase = (
      this.configService.get<string>('S3_PUBLIC_URL', '') || ''
    ).replace(/\/$/, '');

    if (endpoint) {
      this.s3Client = new S3Client({
        endpoint,
        region: this.configService.get<string>('S3_REGION', 'us-east-1'),
        credentials: {
          accessKeyId: this.configService.get<string>('S3_ACCESS_KEY', ''),
          secretAccessKey: this.configService.get<string>(
            'S3_SECRET_KEY',
            '',
          ),
        },
        forcePathStyle: true,
      });
      this.logger.log('S3 client configured');
    } else {
      this.s3Client = null;
      this.logger.warn('S3_ENDPOINT not configured — using mock URLs');
    }
  }

  /**
   * Grava um objeto, repetindo quando a falha é passageira. Sem isto, uma resposta ruim do storage matava o pedido
   * depois de a geração já existir (linha presa em PROCESSING) ou perdia um arquivo que o provedor já tinha entregue.
   */
  private async putObject(input: PutObjectCommandInput): Promise<void> {
    const client = this.s3Client;
    if (!client) throw new Error('storage não configurado');
    const startedAt = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        await client.send(new PutObjectCommand(input));
        return;
      } catch (error) {
        const delay = STORAGE_PUT_RETRY_DELAYS_MS[attempt];
        if (
          delay === undefined ||
          Date.now() - startedAt > STORAGE_PUT_RETRY_WINDOW_MS ||
          !isRetryableStorageError(error)
        ) {
          throw error;
        }
        this.logger.warn(
          `Envio ao storage falhou (tentativa ${attempt + 1}), nova tentativa em ${delay} ms: ${describeStorageFailure(error)}`,
        );
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * Returns a permanent public URL for an S3 object.
   * Requires S3_PUBLIC_URL to be configured.
   */
  getPublicUrl(fileKey: string): string {
    if (!this.publicUrlBase) {
      return `https://mock-s3.local/${this.bucketName}/${fileKey}`;
    }
    return `${this.publicUrlBase}/${fileKey}`;
  }

  async generatePresignedUrl(
    dto: PresignedUrlDto,
  ): Promise<PresignedUrlResponseDto> {
    const sanitizedFilename = dto.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const fileKey = `${dto.purpose}/${randomUUID()}/${sanitizedFilename}`;

    if (!this.s3Client) {
      return {
        uploadUrl: `https://mock-s3.local/${this.bucketName}/${fileKey}?X-Amz-Expires=900`,
        fileKey,
      };
    }

    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: fileKey,
      ContentType: dto.contentType,
    });

    const uploadUrl = await getSignedUrl(this.s3Client, command, {
      expiresIn: 900, // 15 minutes
      // sem isto o tipo do pedido não entra na assinatura, e o link aceitava gravar uma página no endereço da marca
      signableHeaders: new Set(['content-type']),
    });

    return { uploadUrl, fileKey };
  }

  /**
   * Downloads a file from a URL and uploads it to S3.
   * Returns a public URL to access the file.
   */
  async uploadFromUrl(
    sourceUrl: string,
    folder: string,
    filename: string,
  ): Promise<string> {
    const fileKey = `${folder}/${randomUUID()}/${filename}`;

    if (!this.s3Client) {
      this.logger.warn('S3 not configured — returning source URL as-is');
      return sourceUrl;
    }

    // Download
    const response = await fetch(sourceUrl);
    if (!response.ok) {
      throw new Error(
        `Failed to download file from ${sourceUrl}: ${response.status}`,
      );
    }

    let buffer: Buffer = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') ?? 'image/png';

    // For MP4 videos, move moov atom to the beginning for streaming playback
    if (contentType === 'video/mp4') {
      buffer = await this.applyFaststart(buffer);
    }

    // Upload to S3
    await this.putObject({
      Bucket: this.bucketName,
      Key: fileKey,
      Body: buffer,
      ContentType: storedContentType(contentType),
      ContentLength: buffer.length,
      CacheControl: 'public, max-age=31536000, immutable',
    });

    this.logger.log(`Uploaded ${fileKey} (${buffer.length} bytes)`);

    // Return signed URL for reading
    return this.getPublicUrl(fileKey);
  }

  /**
   * Uploads raw buffer to S3 and returns a public URL.
   */
  async uploadBuffer(
    buffer: Buffer,
    folder: string,
    filename: string,
    contentType: string,
  ): Promise<string> {
    const fileKey = `${folder}/${randomUUID()}/${filename}`;

    if (!this.s3Client) {
      return `https://mock-s3.local/${this.bucketName}/${fileKey}`;
    }

    // For MP4 videos, move moov atom to the beginning for streaming playback
    let finalBuffer = buffer;
    if (contentType === 'video/mp4') {
      finalBuffer = await this.applyFaststart(buffer);
    }

    await this.putObject({
      Bucket: this.bucketName,
      Key: fileKey,
      Body: finalBuffer,
      ContentType: storedContentType(contentType),
      ContentLength: finalBuffer.length,
      CacheControl: 'public, max-age=31536000, immutable',
    });

    this.logger.log(`Uploaded ${fileKey} (${finalBuffer.length} bytes)`);
    return this.getPublicUrl(fileKey);
  }

  /**
   * Re-muxes an MP4 buffer with -movflags +faststart so the moov atom
   * is at the beginning of the file, enabling streaming playback.
   */
  /**
   * Transcodes any input audio buffer to MP3 (mono, 96kbps, 24kHz).
   * Used to normalize browser-recorded webm/ogg/m4a samples before sending
   * to providers that only accept mp3/wav (e.g. WaveSpeed OmniVoice).
   */
  async transcodeAudioToMp3(buffer: Buffer): Promise<Buffer> {
    const tempDir = path.join('/tmp', `audio-${randomUUID()}`);
    fs.mkdirSync(tempDir, { recursive: true });
    const inputPath = path.join(tempDir, 'input');
    const outputPath = path.join(tempDir, 'output.mp3');

    try {
      fs.writeFileSync(inputPath, buffer);

      await new Promise<void>((resolve, reject) => {
        ffmpeg(inputPath)
          .audioCodec('libmp3lame')
          .audioChannels(1)
          .audioBitrate('96k')
          .audioFrequency(24000)
          .output(outputPath)
          .on('end', () => resolve())
          .on('error', (err: Error) => reject(err))
          .run();
      });

      const result = fs.readFileSync(outputPath);
      this.logger.log(
        `Audio transcoded to mp3: ${buffer.length} → ${result.length} bytes`,
      );
      return result;
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private async applyFaststart(buffer: Buffer): Promise<Buffer> {
    const tempDir = path.join('/tmp', `faststart-${randomUUID()}`);
    fs.mkdirSync(tempDir, { recursive: true });
    const inputPath = path.join(tempDir, 'input.mp4');
    const outputPath = path.join(tempDir, 'output.mp4');

    try {
      fs.writeFileSync(inputPath, buffer);

      await new Promise<void>((resolve, reject) => {
        ffmpeg(inputPath)
          .outputOptions('-c', 'copy', '-movflags', '+faststart')
          .output(outputPath)
          .on('end', () => resolve())
          .on('error', (err: Error) => reject(err))
          .run();
      });

      const result = fs.readFileSync(outputPath);
      this.logger.log(
        `Faststart applied: ${buffer.length} → ${result.length} bytes`,
      );
      return result;
    } catch (error) {
      this.logger.warn(
        `Failed to apply faststart, uploading original: ${(error as Error).message}`,
      );
      return buffer;
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Generates a thumbnail from an image URL, uploads it to S3 and returns its public URL.
   */
  async generateThumbnail(
    sourceUrl: string,
    folder: string,
    filename: string,
    width = 256,
    height?: number,
    preserveAspect = false,
  ): Promise<string> {
    const fileKey = `${folder}/${randomUUID()}/${filename}`;

    if (!this.s3Client) {
      return `https://mock-s3.local/${this.bucketName}/${fileKey}`;
    }

    try {
      const response = await fetch(sourceUrl);
      if (!response.ok) throw new Error(`Download failed: ${response.status}`);

      const buffer = Buffer.from(await response.arrayBuffer());
      // preserveAspect: encaixa dentro da caixa width×height mantendo a proporção
      // original (sem recorte) — usado na galeria para respeitar 9:16, 16:9 etc.
      const thumbnail = await sharp(buffer)
        .resize(width, height ?? width, {
          fit: preserveAspect ? 'inside' : 'cover',
          withoutEnlargement: preserveAspect,
        })
        .webp({ quality: 70 })
        .toBuffer();

      await this.putObject({
        Bucket: this.bucketName,
        Key: fileKey,
        Body: thumbnail,
        ContentType: 'image/webp',
      });

      this.logger.log(`Thumbnail uploaded ${fileKey} (${thumbnail.length} bytes)`);
      return this.getPublicUrl(fileKey);
    } catch (error) {
      this.logger.warn(`Failed to generate thumbnail: ${(error as Error).message}`);
      return sourceUrl;
    }
  }

  /**
   * Same as generateThumbnail but throws on failure instead of returning sourceUrl.
   */
  async generateThumbnailDirect(
    sourceUrl: string,
    folder: string,
    filename: string,
    width = 256,
    height?: number,
    preserveAspect = false,
  ): Promise<string> {
    const fileKey = `${folder}/${randomUUID()}/${filename}`;

    if (!this.s3Client) {
      return `https://mock-s3.local/${this.bucketName}/${fileKey}`;
    }

    const response = await fetch(sourceUrl);
    if (!response.ok) throw new Error(`Download failed: ${response.status}`);

    const buffer = Buffer.from(await response.arrayBuffer());
    const thumbnail = await sharp(buffer)
      .resize(width, height ?? width, {
        fit: preserveAspect ? 'inside' : 'cover',
        withoutEnlargement: preserveAspect,
      })
      .webp({ quality: 70 })
      .toBuffer();

    await this.putObject({
      Bucket: this.bucketName,
      Key: fileKey,
      Body: thumbnail,
      ContentType: 'image/webp',
    });

    this.logger.log(`Thumbnail uploaded ${fileKey} (${thumbnail.length} bytes)`);
    return this.getPublicUrl(fileKey);
  }

  /**
   * Generates a thumbnail from a video URL by extracting the first frame with ffmpeg.
   * Downloads video → extracts frame at 0s → resizes with sharp → uploads to S3.
   */
  async generateVideoThumbnail(
    videoUrl: string,
    folder: string,
    filename: string,
    size = 256,
    /** com altura máxima, mantém a proporção do vídeo (largura `size`, sem corte) em vez do quadrado */
    maxHeight?: number,
  ): Promise<string> {
    const fileKey = `${folder}/${randomUUID()}/${filename}`;

    if (!this.s3Client) {
      return `https://mock-s3.local/${this.bucketName}/${fileKey}`;
    }

    const tempDir = path.join('/tmp', `vidthumb-${randomUUID()}`);
    fs.mkdirSync(tempDir, { recursive: true });
    const videoPath = path.join(tempDir, 'input.mp4');
    const framePath = path.join(tempDir, 'frame.jpg');

    try {
      // Download video to temp file first (more reliable than streaming from URL)
      const response = await fetch(videoUrl);
      if (!response.ok) {
        throw new Error(`Failed to download video: ${response.status}`);
      }
      const videoBuffer = Buffer.from(await response.arrayBuffer());
      fs.writeFileSync(videoPath, videoBuffer);

      // Extract first frame from local file
      await new Promise<void>((resolve, reject) => {
        ffmpeg(videoPath)
          .seekInput(0)
          .frames(1)
          .output(framePath)
          .on('end', () => resolve())
          .on('error', (err: Error) => reject(err))
          .run();
      });

      // Resize with sharp and upload
      const frameBuffer = fs.readFileSync(framePath);
      const thumbnail = await sharp(frameBuffer)
        .resize(size, maxHeight ?? size, maxHeight ? { fit: 'inside', withoutEnlargement: true } : { fit: 'cover' })
        .webp({ quality: 70 })
        .toBuffer();

      await this.putObject({
        Bucket: this.bucketName,
        Key: fileKey,
        Body: thumbnail,
        ContentType: 'image/webp',
      });

      this.logger.log(`Video thumbnail uploaded ${fileKey} (${thumbnail.length} bytes)`);
      return this.getPublicUrl(fileKey);
    } catch (error) {
      this.logger.warn(`Failed to generate video thumbnail: ${(error as Error).message}`);
      throw error;
    } finally {
      // Cleanup temp files
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
  }

  /**
   * Uploads raw buffer to S3 and returns both a public URL (for external APIs)
   * and a signed URL (for internal use / display).
   * With public bucket, both URLs are the same permanent public URL.
   */
  async uploadBufferPublic(
    buffer: Buffer,
    folder: string,
    filename: string,
    contentType: string,
  ): Promise<{ publicUrl: string; signedUrl: string }> {
    const fileKey = `${folder}/${randomUUID()}/${filename}`;

    if (!this.s3Client) {
      const mockUrl = `https://mock-s3.local/${this.bucketName}/${fileKey}`;
      return { publicUrl: mockUrl, signedUrl: mockUrl };
    }

    // For MP4 videos, move moov atom to the beginning for streaming playback
    let finalBuffer = buffer;
    if (contentType === 'video/mp4') {
      finalBuffer = await this.applyFaststart(buffer);
    }

    await this.putObject({
      Bucket: this.bucketName,
      Key: fileKey,
      Body: finalBuffer,
      ContentType: storedContentType(contentType),
      ContentLength: finalBuffer.length,
      CacheControl: 'public, max-age=31536000, immutable',
    });

    this.logger.log(`Uploaded (public) ${fileKey} (${finalBuffer.length} bytes)`);

    const publicUrl = this.getPublicUrl(fileKey);
    return { publicUrl, signedUrl: publicUrl };
  }

  /**
   * Generates a signed read URL for an S3 object.
   * Only used by backfill scripts to re-sign expired URLs from old data.
   */
  async getSignedReadUrl(fileKey: string): Promise<string> {
    if (!this.s3Client) {
      return `https://mock-s3.local/${this.bucketName}/${fileKey}`;
    }

    const command = new GetObjectCommand({
      Bucket: this.bucketName,
      Key: fileKey,
    });

    return getSignedUrl(this.s3Client, command, {
      expiresIn: 7 * 24 * 60 * 60,
    });
  }

  /**
   * Deletes all S3 objects under a given prefix (folder).
   * E.g., deleteByPrefix('inputs/abc123/') removes all files in that folder.
   */
  async deleteByPrefix(prefix: string): Promise<number> {
    if (!this.s3Client) {
      this.logger.warn('S3 not configured — skipping deleteByPrefix');
      return 0;
    }

    let totalDeleted = 0;
    let continuationToken: string | undefined;

    do {
      const listResult = await this.s3Client.send(
        new ListObjectsV2Command({
          Bucket: this.bucketName,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      const objects = listResult.Contents;
      if (!objects?.length) break;

      await this.s3Client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucketName,
          Delete: { Objects: objects.map((o) => ({ Key: o.Key! })) },
        }),
      );

      totalDeleted += objects.length;
      continuationToken = listResult.IsTruncated
        ? listResult.NextContinuationToken
        : undefined;
    } while (continuationToken);

    if (totalDeleted > 0) {
      this.logger.log(`Deleted ${totalDeleted} objects under prefix "${prefix}"`);
    }

    return totalDeleted;
  }

  /**
   * Versão estrita do deleteByPrefix, para quando a exclusão precisa ser confirmada (exclusão de conta, LGPD): só
   * devolve (o total apagado) quando o bucket confirmou cada objeto da pasta. Lança StorageDeleteError quando o S3 não
   * está configurado, a pasta não tem a forma `<raiz>/.../` (nunca apaga o bucket inteiro), a listagem ou o
   * DeleteObjects falham, ou o DeleteObjects devolve Errors[] para alguma chave. Depois de uma chave recusada, segue
   * apagando as páginas seguintes e lança no fim: a pasta conta como não apagada e a próxima rodada tenta de novo.
   */
  async deleteByPrefixStrict(prefix: string): Promise<number> {
    if (!this.s3Client) {
      throw new StorageDeleteError(
        'S3 não configurado (S3_ENDPOINT): nada foi apagado.',
        prefix,
        0,
        [],
      );
    }
    // pasta de verdade (`raiz/.../`): prefixo vazio, solto ou começando na raiz apagaria o bucket inteiro
    if (
      typeof prefix !== 'string' ||
      prefix !== prefix.trim() ||
      prefix.length < 2 ||
      prefix.startsWith('/') ||
      !prefix.endsWith('/')
    ) {
      throw new StorageDeleteError(
        `Pasta inválida para exclusão: "${String(prefix)}".`,
        String(prefix),
        0,
        [],
      );
    }

    let deleted = 0;
    const failedKeys: string[] = [];
    let unnamedFailures = 0;
    let continuationToken: string | undefined;
    const seenTokens = new Set<string>();

    do {
      let listResult: ListObjectsV2CommandOutput;
      try {
        listResult = await this.s3Client.send(
          new ListObjectsV2Command({
            Bucket: this.bucketName,
            Prefix: prefix,
            ContinuationToken: continuationToken,
          }),
        );
      } catch (error) {
        throw new StorageDeleteError(
          `Listagem da pasta "${prefix}" falhou: ${describeStorageFailure(error)}`,
          prefix,
          deleted,
          failedKeys,
        );
      }

      const keys = (listResult.Contents ?? [])
        .map((object) => object.Key)
        .filter(
          (key): key is string => typeof key === 'string' && key.length > 0,
        );

      if (keys.length) {
        let deleteResult: DeleteObjectsCommandOutput;
        try {
          deleteResult = await this.s3Client.send(
            new DeleteObjectsCommand({
              Bucket: this.bucketName,
              Delete: { Objects: keys.map((Key) => ({ Key })) },
            }),
          );
        } catch (error) {
          throw new StorageDeleteError(
            `Exclusão na pasta "${prefix}" falhou: ${describeStorageFailure(error)}`,
            prefix,
            deleted,
            failedKeys,
          );
        }

        const pageKeys = new Set(keys);
        const refusedHere = new Set<string>();
        for (const failure of deleteResult.Errors ?? []) {
          if (failure?.Key && pageKeys.has(failure.Key))
            refusedHere.add(failure.Key);
          else unnamedFailures++;
        }
        failedKeys.push(...refusedHere);
        deleted += keys.length - refusedHere.size;
      }

      if (listResult.IsTruncated) {
        const next = listResult.NextContinuationToken;
        // sem token (ou o mesmo de antes) a listagem pararia no meio: a pasta não fica confirmada
        if (!next || seenTokens.has(next)) {
          throw new StorageDeleteError(
            `Listagem da pasta "${prefix}" veio truncada sem continuação válida.`,
            prefix,
            deleted,
            failedKeys,
          );
        }
        seenTokens.add(next);
        continuationToken = next;
      } else {
        continuationToken = undefined;
      }
    } while (continuationToken);

    if (failedKeys.length || unnamedFailures) {
      const sample = failedKeys
        .slice(0, STRICT_DELETE_KEYS_IN_MESSAGE)
        .join(', ');
      throw new StorageDeleteError(
        `O bucket recusou ${failedKeys.length + unnamedFailures} objeto(s) da pasta "${prefix}"` +
          (sample
            ? ` (${sample}${failedKeys.length > STRICT_DELETE_KEYS_IN_MESSAGE ? ', ...' : ''})`
            : '') +
          `; ${deleted} apagado(s).`,
        prefix,
        deleted,
        failedKeys,
      );
    }

    if (deleted > 0) {
      this.logger.log(
        `Deleted ${deleted} objects under prefix "${prefix}" (strict)`,
      );
    }
    return deleted;
  }

  /**
   * Generates a tiny blurred base64 data URL from an image buffer.
   * Used as LQIP (Low Quality Image Placeholder) for instant perceived loading.
   */
  async generateBlurDataUrl(imageBuffer: Buffer): Promise<string> {
    const tiny = await sharp(imageBuffer)
      .resize(16, 16, { fit: 'cover' })
      .blur(2)
      .webp({ quality: 20 })
      .toBuffer();
    return `data:image/webp;base64,${tiny.toString('base64')}`;
  }
}
