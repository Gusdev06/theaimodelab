import { Injectable, Logger } from '@nestjs/common';
import * as sharp from 'sharp';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import {
  CURIOSITY_LOCK_MAX_COMPLETED,
  curiosityAbBucketFor,
  isCuriosityLockEligible,
  curiosityPreviewPath,
  parseCuriosityMediaEntries,
  pickCuriosityMedia,
  type CuriosityAbBucket,
  type CuriosityMediaEntry,
} from './curiosity-lock.rules';

export interface CuriosityLockStatus {
  eligible: boolean;
  /** gerações concluídas, contadas até CURIOSITY_LOCK_MAX_COMPLETED + 1 (não é o total da conta) */
  completedGenerations: number;
  /** balde do A/B (medição); a variante servida é sempre a A enquanto a B não existir */
  abBucket: CuriosityAbBucket;
  variant: 'A';
  /**
   * Prévia BORRADA da mídia do acervo escolhida pelo dono (caminho na API, imagem já borrada no servidor); o arquivo
   * original nunca sai na resposta. null = sem acervo: o card usa o próprio resultado dela, borrado.
   */
  mediaUrl: string | null;
  /** o acervo é vídeo? (o card só mostra play e "Vídeo privado" quando é) */
  mediaIsVideo: boolean;
}

/** Prévia: largura pequena + borrão forte = só forma e cor, nada legível. */
const PREVIEW_WIDTH = 240;
const PREVIEW_BLUR_SIGMA = 28;
const PREVIEW_SOURCE_MAX_BYTES = 15 * 1024 * 1024;
const PREVIEW_FETCH_TIMEOUT_MS = 10_000;
const PREVIEW_CACHE_MAX = 32;

/**
 * Leitura do paywall de curiosidade (L02). Só leitura, sem efeito colateral: o card só aparece com
 * NEXT_PUBLIC_CURIOSITY_LOCK=on no site, que é quem chama esta rota.
 */
@Injectable()
export class CuriosityLockService {
  private readonly logger = new Logger(CuriosityLockService.name);
  private readonly previewCache = new Map<string, Buffer>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async statusFor(userId: string): Promise<CuriosityLockStatus> {
    const [completed, paid, paidSubscription] = await Promise.all([
      this.prisma.generation.findMany({
        where: { userId, status: 'COMPLETED' },
        select: { id: true },
        take: CURIOSITY_LOCK_MAX_COMPLETED + 1,
      }),
      this.prisma.payment.findFirst({ where: { userId, status: 'COMPLETED' }, select: { id: true } }),
      this.prisma.subscription.findFirst({
        where: { userId, status: 'ACTIVE', plan: { priceCents: { gt: 0 } } },
        select: { id: true },
      }),
    ]);

    const media = this.mediaEntries();
    const eligible = isCuriosityLockEligible({
      completedGenerations: completed.length,
      everPaid: !!paid,
      hasPaidPlan: !!paidSubscription,
    });
    return {
      eligible,
      completedGenerations: completed.length,
      abBucket: curiosityAbBucketFor(userId, this.config.get<string>('CURIOSITY_LOCK_REAL_VIDEO_PCT')),
      variant: 'A',
      ...this.mediaFor(eligible ? pickCuriosityMedia(userId, media) : null),
    };
  }

  private mediaEntries(): CuriosityMediaEntry[] {
    return parseCuriosityMediaEntries(this.config.get<string>('CURIOSITY_LOCK_MEDIA_URLS'));
  }

  private mediaFor(entry: CuriosityMediaEntry | null): Pick<CuriosityLockStatus, 'mediaUrl' | 'mediaIsVideo'> {
    if (!entry) return { mediaUrl: null, mediaIsVideo: false };
    return { mediaUrl: curiosityPreviewPath(entry.token), mediaIsVideo: entry.isVideo };
  }

  /**
   * Prévia borrada (JPEG) de uma mídia do acervo, pelo id opaco. Só o que está na env vira prévia (sem URL vinda de
   * fora: nada de SSRF). null = id desconhecido ou fonte fora do ar (a rota responde 404). Cache em memória.
   */
  async previewFor(token: string): Promise<Buffer | null> {
    const entry = this.mediaEntries().find((item) => item.token === token);
    if (!entry) return null;
    const cached = this.previewCache.get(token);
    if (cached) return cached;
    try {
      const response = await fetch(entry.sourceImageUrl, { signal: AbortSignal.timeout(PREVIEW_FETCH_TIMEOUT_MS) });
      if (!response.ok) return null;
      const declared = Number(response.headers.get('content-length') ?? 0);
      if (declared > PREVIEW_SOURCE_MAX_BYTES) return null;
      const source = Buffer.from(await response.arrayBuffer());
      if (source.length === 0 || source.length > PREVIEW_SOURCE_MAX_BYTES) return null;
      const preview = await sharp(source)
        .rotate()
        .resize({ width: PREVIEW_WIDTH, withoutEnlargement: true })
        .blur(PREVIEW_BLUR_SIGMA)
        .jpeg({ quality: 55 })
        .toBuffer();
      if (this.previewCache.size >= PREVIEW_CACHE_MAX) this.previewCache.clear();
      this.previewCache.set(token, preview);
      return preview;
    } catch (error) {
      this.logger.warn(`prévia do acervo falhou: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
}
