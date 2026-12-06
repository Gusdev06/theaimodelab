import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UploadsService } from '../uploads/uploads.service';
import {
  AiModelProvider,
  GenerationStatus,
  GenerationType,
  VoiceProfileStatus,
} from '@prisma/client';
import { CreateVoiceDto } from './dto/create-voice.dto';
import { RenameVoiceDto } from './dto/rename-voice.dto';
import { UploadVoiceDto } from './dto/upload-voice.dto';
import {
  VoiceListResponseDto,
  VoiceResponseDto,
} from './dto/voice-response.dto';
import { voiceQuotaForPlan } from './voices.constants';
import {
  WAN3_VOICE_MAX_SECONDS,
  WAN3_VOICE_MAX_UPLOAD_BYTES,
  WAN3_VOICE_MIN_SECONDS,
} from '../generations/motion-control-engine';
import { normalizeVoiceSample } from '../generations/utils/voice-sample.util';

/** Leitura da amostra salva para usar numa geração: arquivo do próprio bucket, pequeno (WAV de até 14,5 s). */
const SAVED_SAMPLE_FETCH_TIMEOUT_MS = 20_000;

@Injectable()
export class VoicesService {
  private readonly logger = new Logger(VoicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadsService: UploadsService,
  ) {}

  async list(userId: string): Promise<VoiceListResponseDto> {
    const [voices, quota] = await Promise.all([
      this.prisma.voiceProfile.findMany({
        where: { userId, isDeleted: false },
        orderBy: { createdAt: 'desc' },
      }),
      this.getQuota(userId),
    ]);

    return {
      voices: voices.map((v) => this.toResponse(v)),
      quota,
    };
  }

  async create(
    userId: string,
    dto: CreateVoiceDto,
  ): Promise<VoiceResponseDto> {
    this.assertQuota(await this.getQuota(userId));

    const generation = await this.prisma.generation.findFirst({
      where: {
        id: dto.generationId,
        userId,
      },
      select: {
        id: true,
        type: true,
        status: true,
        prompt: true,
        parameters: true,
        outputs: {
          orderBy: { order: 'asc' },
          take: 1,
          select: { url: true, mimeType: true },
        },
      },
    });

    if (!generation) {
      throw new NotFoundException('Geração não encontrada.');
    }
    if (generation.type !== GenerationType.VOICE_CLONE) {
      throw new BadRequestException(
        'Só é possível salvar uma voz a partir de uma clonagem (voice-clone).',
      );
    }
    if (generation.status !== GenerationStatus.COMPLETED) {
      throw new BadRequestException(
        'A clonagem precisa ter sido concluída antes de ser salva como voz.',
      );
    }

    const params =
      generation.parameters && typeof generation.parameters === 'object'
        ? (generation.parameters as Record<string, unknown>)
        : {};
    const sampleUrl = typeof params.sampleUrl === 'string' ? params.sampleUrl : null;
    const sampleMime =
      typeof params.sampleMime === 'string' ? params.sampleMime : null;
    const language =
      typeof params.language === 'string' ? params.language : 'pt-BR';

    if (!sampleUrl) {
      throw new BadRequestException(
        'Sample da voz não está mais disponível. Refaça a clonagem para salvar.',
      );
    }

    // Copy sample from generation-scoped path to user-scoped persistent path
    const persistentUrl = await this.copySampleToPersistent(
      sampleUrl,
      sampleMime,
      userId,
    );

    // Copy the synthesized output (preview) to a persistent path so it survives
    // even if the user later deletes the source generation.
    const output = generation.outputs[0];
    let previewUrl: string | null = null;
    if (output?.url) {
      try {
        previewUrl = await this.copyPreviewToPersistent(
          output.url,
          output.mimeType,
          userId,
        );
      } catch (err) {
        this.logger.warn(
          `Could not persist preview audio for voice (gen ${generation.id}): ${
            err instanceof Error ? err.message : err
          }`,
        );
      }
    }

    const voice = await this.prisma.voiceProfile.create({
      data: {
        userId,
        name: dto.name.trim(),
        provider: AiModelProvider.WAVESPEED,
        sampleUrl: persistentUrl,
        sampleMime: sampleMime ?? undefined,
        previewUrl: previewUrl ?? undefined,
        previewText: generation.prompt?.trim() || undefined,
        language,
        status: VoiceProfileStatus.READY,
      },
    });

    this.logger.log(
      `Voice profile ${voice.id} created for user ${userId} from generation ${generation.id}`,
    );

    return this.toResponse(voice);
  }

  /**
   * Salva a voz que a cliente subiu (a voz da modelo no Wan 3.0) sem passar por um voice-clone: o áudio vira WAV mono
   * de até 14,5 s (o mesmo que vai à kie) num caminho da conta. Com `model_id` a voz fica presa à "Minha modelo": a voz
   * nova dela substitui a anterior (1 por modelo) e a troca não conta no limite do plano.
   */
  async upload(userId: string, dto: UploadVoiceDto): Promise<VoiceResponseDto> {
    // o id da modelo é só um rótulo dentro da conta (toda leitura filtra por userId): não precisa ser uma geração
    const modelId = dto.model_id?.trim() || null;
    const replaced = modelId
      ? await this.prisma.voiceProfile.findMany({
          where: { userId, modelId, isDeleted: false },
          select: { id: true },
        })
      : [];
    this.assertQuota(await this.getQuota(userId), replaced.length);

    const raw = Buffer.from(dto.audio, 'base64');
    if (!raw.length || raw.length > WAN3_VOICE_MAX_UPLOAD_BYTES) {
      throw new BadRequestException('O áudio da voz precisa ter até 10 MB.');
    }
    let sample: { wav: Buffer; seconds: number };
    try {
      sample = await normalizeVoiceSample(raw, WAN3_VOICE_MAX_SECONDS);
    } catch (error) {
      this.logger.warn(`voz não lida (upload de ${userId}): ${(error as Error).message}`);
      throw new BadRequestException('Não consegui ler o áudio da voz. Envie MP3, WAV ou M4A.');
    }
    if (sample.seconds < WAN3_VOICE_MIN_SECONDS) {
      throw new BadRequestException('O áudio da voz precisa ter pelo menos 1 segundo de fala.');
    }

    const sampleUrl = await this.uploadsService.uploadBuffer(sample.wav, `voices/${userId}`, 'sample.wav', 'audio/wav');
    const voice = await this.prisma.voiceProfile.create({
      data: {
        userId,
        name: dto.name.trim(),
        provider: AiModelProvider.KIE,
        sampleUrl,
        sampleMime: 'audio/wav',
        status: VoiceProfileStatus.READY,
        modelId,
      },
    });
    // Dois uploads ao mesmo tempo (duas abas, envio repetido) se acertam DEPOIS de gravar, sem trava no banco:
    // da mesma modelo fica só a voz mais nova (as mais velhas saem; empate de horário desempata pelo id), e se vozes de
    // modelos diferentes passaram juntas do limite do plano, a que acabou de entrar sai e a cliente recebe o 403.
    const replacedCount = modelId
      ? (
          await this.prisma.voiceProfile.updateMany({
            where: {
              userId,
              modelId,
              isDeleted: false,
              OR: [
                { createdAt: { lt: voice.createdAt } },
                { createdAt: voice.createdAt, id: { lt: voice.id } },
              ],
            },
            data: { isDeleted: true, deletedAt: new Date() },
          })
        ).count
      : 0;
    if (replacedCount === 0) {
      const after = await this.getQuota(userId);
      if (after.used > after.limit) {
        await this.prisma.voiceProfile.update({
          where: { id: voice.id },
          data: { isDeleted: true, deletedAt: new Date() },
        });
        this.logger.warn(`Voice profile ${voice.id} desfeita: ${userId} passou do limite (${after.used}/${after.limit}) em uploads simultâneos`);
        this.assertQuota(after);
      }
    }
    this.logger.log(
      `Voice profile ${voice.id} uploaded for user ${userId} (${sample.seconds.toFixed(1)} s${modelId ? `, modelo ${modelId}` : ''}${replacedCount ? `, substituiu ${replacedCount}` : ''})`,
    );
    return this.toResponse(voice);
  }

  /**
   * Bytes da amostra de uma voz salva da conta, para a geração que usa a voz (o Wan 3.0 relê e corta como faria com
   * um upload). null = a voz não existe, é de outra conta ou foi apagada.
   */
  async loadSampleForUse(
    userId: string,
    voiceId: string,
  ): Promise<{ id: string; buffer: Buffer } | null> {
    const voice = await this.getForUse(userId, voiceId);
    if (!voice) return null;
    const response = await fetch(voice.sampleUrl, { signal: AbortSignal.timeout(SAVED_SAMPLE_FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      throw new Error(`amostra da voz salva ${voice.id} ilegível (status ${response.status})`);
    }
    return { id: voice.id, buffer: Buffer.from(await response.arrayBuffer()) };
  }

  async rename(
    userId: string,
    voiceId: string,
    dto: RenameVoiceDto,
  ): Promise<VoiceResponseDto> {
    const voice = await this.prisma.voiceProfile.findFirst({
      where: { id: voiceId, userId, isDeleted: false },
    });
    if (!voice) {
      throw new NotFoundException('Voz não encontrada.');
    }

    const updated = await this.prisma.voiceProfile.update({
      where: { id: voiceId },
      data: { name: dto.name.trim() },
    });
    return this.toResponse(updated);
  }

  async remove(userId: string, voiceId: string): Promise<void> {
    const voice = await this.prisma.voiceProfile.findFirst({
      where: { id: voiceId, userId, isDeleted: false },
    });
    if (!voice) {
      throw new NotFoundException('Voz não encontrada.');
    }

    await this.prisma.voiceProfile.update({
      where: { id: voiceId },
      data: {
        isDeleted: true,
        deletedAt: new Date(),
      },
    });
    this.logger.log(`Voice profile ${voiceId} soft-deleted for user ${userId}`);
  }

  /**
   * Resolves a voice profile for a given user. Used by generations.service
   * when routing TTS with a saved voice (voiceId prefixed with `clone:`).
   */
  async getForUse(
    userId: string,
    voiceId: string,
  ): Promise<{ id: string; sampleUrl: string; sampleMime: string | null; language: string } | null> {
    const voice = await this.prisma.voiceProfile.findFirst({
      where: {
        id: voiceId,
        userId,
        isDeleted: false,
        status: VoiceProfileStatus.READY,
      },
      select: {
        id: true,
        sampleUrl: true,
        sampleMime: true,
        language: true,
      },
    });
    return voice;
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  /** `replacing` = vozes que saem na mesma operação (a voz nova de uma modelo substitui a anterior). */
  private assertQuota(quota: { used: number; limit: number }, replacing = 0): void {
    if (quota.used - replacing < quota.limit) return;
    throw new ForbiddenException(
      quota.limit === 0
        ? 'Seu plano atual não permite salvar vozes. Faça upgrade para criar uma.'
        : `Limite de vozes salvas atingido (${quota.limit}). Exclua uma voz ou faça upgrade do plano.`,
    );
  }

  private async getQuota(
    userId: string,
  ): Promise<{ used: number; limit: number; planSlug: string }> {
    const subscription = await this.prisma.subscription.findFirst({
      where: { userId, status: 'ACTIVE' },
      orderBy: { createdAt: 'desc' },
      select: { plan: { select: { slug: true } } },
    });

    const planSlug = subscription?.plan.slug ?? 'free';
    const limit = voiceQuotaForPlan(planSlug);

    const used = await this.prisma.voiceProfile.count({
      where: { userId, isDeleted: false },
    });

    return { used, limit, planSlug };
  }

  private async copySampleToPersistent(
    sourceUrl: string,
    mimeType: string | null,
    userId: string,
  ): Promise<string> {
    const response = await fetch(sourceUrl);
    if (!response.ok) {
      throw new BadRequestException(
        `Não foi possível ler o sample original (status ${response.status}).`,
      );
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const contentType =
      mimeType ?? response.headers.get('content-type') ?? 'audio/mpeg';
    const ext = this.extFromMime(contentType);

    return this.uploadsService.uploadBuffer(
      buffer,
      `voices/${userId}`,
      `sample.${ext}`,
      contentType,
    );
  }

  private async copyPreviewToPersistent(
    sourceUrl: string,
    mimeType: string | null,
    userId: string,
  ): Promise<string> {
    const response = await fetch(sourceUrl);
    if (!response.ok) {
      throw new Error(`preview fetch failed (status ${response.status})`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const contentType =
      mimeType ?? response.headers.get('content-type') ?? 'audio/mpeg';
    const ext = this.extFromMime(contentType);

    return this.uploadsService.uploadBuffer(
      buffer,
      `voices/${userId}`,
      `preview.${ext}`,
      contentType,
    );
  }

  private extFromMime(mime: string): string {
    const subtype = mime.split('/')[1] ?? 'mpeg';
    if (subtype.includes('wav') || subtype === 'wave') return 'wav';
    if (subtype.includes('webm')) return 'webm';
    if (subtype.includes('ogg')) return 'ogg';
    if (subtype.includes('mp4')) return 'm4a';
    return 'mp3';
  }

  private toResponse(voice: {
    id: string;
    name: string;
    language: string;
    status: VoiceProfileStatus;
    sampleUrl: string;
    previewUrl: string | null;
    previewText: string | null;
    modelId: string | null;
    createdAt: Date;
  }): VoiceResponseDto {
    return {
      id: voice.id,
      name: voice.name,
      language: voice.language,
      status: voice.status,
      sampleUrl: voice.sampleUrl,
      previewUrl: voice.previewUrl,
      previewText: voice.previewText,
      modelId: voice.modelId,
      createdAt: voice.createdAt,
    };
  }
}
