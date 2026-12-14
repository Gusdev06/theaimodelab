import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { AiModel, AiModelProvider, AiModelType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { MULTIPLE_ANGLES_MODEL, MULTIPLE_ANGLES_SLUG } from '../generations/multiple-angles.constants';
import { HEAD_SWAP_MODEL, HEAD_SWAP_SLUG } from '../generations/motion-control-engine';
import { TALKING_AVATAR_MODEL, TALKING_AVATAR_SLUG } from '../generations/talking-avatar.constants';

const CACHE_TTL_MS = 60_000; // 60s

@Injectable()
export class ModelsService implements OnModuleInit {
  private readonly logger = new Logger(ModelsService.name);
  private videoCache: { data: AiModel[]; expiresAt: number } | null = null;
  private imageCache: { data: AiModel[]; expiresAt: number } | null = null;
  private audioCache: { data: AiModel[]; expiresAt: number } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Garante que entradas-gateway existam no banco. Como o seed nem sempre roda
   * em produção, fazemos upsert no startup. Falhas são apenas logadas — não
   * bloqueiam o boot.
   */
  async onModuleInit(): Promise<void> {
    try {
      await this.prisma.aiModel.upsert({
        where: { slug: 'audio-generation' },
        update: {},
        create: {
          slug: 'audio-generation',
          label: 'Geração de áudio',
          description:
            'Gateway para geração de áudio (TTS Inworld 1.5 Max + clonagem OmniVoice). Desativar este modelo bloqueia todas as gerações de áudio temporariamente.',
          provider: AiModelProvider.WAVESPEED,
          modelVariant: 'wavespeed/inworld+omnivoice',
          sortOrder: 100,
          type: AiModelType.AUDIO,
          isActive: true,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to ensure 'audio-generation' AiModel row: ${
          err instanceof Error ? err.message : err
        }. If the error mentions the AUDIO enum, run "ALTER TYPE \\"AiModelType\\" ADD VALUE IF NOT EXISTS 'AUDIO';" in your database.`,
      );
    }

    try {
      await this.prisma.aiModel.upsert({
        where: { slug: 'avatar-video' },
        update: {},
        create: {
          slug: 'avatar-video',
          label: 'Vídeo com avatar (HeyGen)',
          description:
            'Gateway para geração de vídeo com avatares clonados. Desativar bloqueia o botão "Gerar vídeo" nos cards de avatar e mantém o painel acessível em modo manutenção.',
          provider: AiModelProvider.HEYGEN,
          modelVariant: 'heygen/avatar_iv+avatar_v',
          sortOrder: 101,
          type: AiModelType.VIDEO,
          isActive: true,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to ensure 'avatar-video' AiModel row: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }

    try {
      await this.prisma.aiModel.upsert({
        where: { slug: 'motion-control' },
        update: {},
        create: {
          slug: 'motion-control',
          label: 'Motion Control (Kling)',
          description:
            'Gateway para o painel Motion Control (imagem + vídeo de referência → vídeo). Desativar coloca o botão "Gerar" em manutenção.',
          provider: AiModelProvider.KIE,
          modelVariant: 'kling-2.6/motion-control',
          sortOrder: 102,
          type: AiModelType.VIDEO,
          isActive: true,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to ensure 'motion-control' AiModel row: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }

    // Wan 2.2 Animate (POST /generations/motion-control com engine wan-*): interruptor próprio. O site só mostra
    // "Trocar a pessoa do vídeo" quando GET /models/videos traz este slug ativo.
    try {
      await this.prisma.aiModel.upsert({
        where: { slug: 'wan-animate' },
        update: {},
        create: {
          slug: 'wan-animate',
          label: 'Trocar pessoa no vídeo (Wan 2.2 Animate)',
          description:
            'Motor do Motion Control que troca a pessoa do vídeo pela da foto (replace) ou anima a foto com o movimento do vídeo (animate). WaveSpeed, por segundo do vídeo, sem geração grátis. Desativar esconde a opção no site.',
          provider: AiModelProvider.WAVESPEED,
          modelVariant: 'wavespeed-ai/wan-2.2/animate',
          sortOrder: 104,
          type: AiModelType.VIDEO,
          isActive: true,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to ensure 'wan-animate' AiModel row: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }

    // Avatar falante (POST /generations/talking-avatar, OmniHuman 2.0). Só existia no seed, que não roda em produção:
    // sem a linha a rota responde MODEL_NOT_FOUND e o site nunca mostra a "Fala v2". Nasce DESLIGADO; o dono liga em
    // /admin/modelos. update vazio preserva o interruptor do admin.
    try {
      await this.prisma.aiModel.upsert({
        where: { slug: TALKING_AVATAR_SLUG },
        update: {},
        create: {
          slug: TALKING_AVATAR_SLUG,
          label: 'Avatar falante (OmniHuman 2.0)',
          description:
            'A pessoa da foto diz o texto, com voz e boca sincronizada (TTS Inworld + OmniHuman 2.0 na WaveSpeed). Cobra por segundo de fala, sem geração grátis; planos liberados pela env TALKING_AVATAR_PLANS.',
          provider: AiModelProvider.WAVESPEED,
          modelVariant: TALKING_AVATAR_MODEL,
          sortOrder: 103,
          type: AiModelType.VIDEO,
          isActive: false,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to ensure '${TALKING_AVATAR_SLUG}' AiModel row: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }

    // Wan 3.0 reference-to-video (engine wan3-reference): a cena do vídeo gerada de novo com a pessoa da foto.
    // Nasce DESLIGADO: o dono liga em /admin/modelos depois de conferir que o conteúdo 18+ passa no provedor.
    try {
      await this.prisma.aiModel.upsert({
        where: { slug: 'wan3-reference' },
        update: {},
        create: {
          slug: 'wan3-reference',
          label: 'Cena com a sua modelo (Wan 3.0 por referência)',
          description:
            'Motor do Motion Control que gera a cena do vídeo de novo com a pessoa da foto (Image 1 = quem, Video 1 = cena), como os templates do Genspicy. WaveSpeed, cobra referência + saída por segundo, sem geração grátis. Ligar só depois de testar o 18+ no provedor.',
          provider: AiModelProvider.WAVESPEED,
          modelVariant: 'alibaba/wan-3.0/reference-to-video',
          sortOrder: 105,
          type: AiModelType.VIDEO,
          isActive: false,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to ensure 'wan3-reference' AiModel row: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }

    // Troca só do rosto no vídeo (engine head-swap): cabeça + passe de rosto na WaveSpeed, roupa e cena do vídeo ficam.
    // Nasce DESLIGADO (liga em /admin/modelos). A WaveSpeed recusou a cabeça = troca de pessoa na kie (o processador).
    try {
      await this.prisma.aiModel.upsert({
        where: { slug: HEAD_SWAP_SLUG },
        update: {},
        create: {
          slug: HEAD_SWAP_SLUG,
          label: 'Trocar só o rosto no vídeo (head-swap)',
          description:
            'Motor do Motion Control que troca só a cabeça e o rosto da pessoa do vídeo pelos da foto, mantendo roupa, corpo, cenário, câmera e som (WaveSpeed video-head-swap + video-face-swap). 480p 170 cr/s, 720p 300 cr/s, até 15 s, sem geração grátis. Recusa da WaveSpeed (conteúdo, rosto não achado) = troca de pessoa na kie, sem cobrar de novo.',
          provider: AiModelProvider.WAVESPEED,
          modelVariant: HEAD_SWAP_MODEL,
          sortOrder: 106,
          type: AiModelType.VIDEO,
          isActive: false,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to ensure '${HEAD_SWAP_SLUG}' AiModel row: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }

    // Ângulos da mesma foto (POST /generations/multiple-angles, o "giro 360" do hub da modelo). Nasce DESLIGADO aqui
    // (o deploy não roda o seed, e o seed sobrescreve planos e pacotes): o dono liga em /admin/modelos depois do teste.
    try {
      await this.prisma.aiModel.upsert({
        where: { slug: MULTIPLE_ANGLES_SLUG },
        update: {},
        create: {
          slug: MULTIPLE_ANGLES_SLUG,
          label: 'Ângulos (Qwen Multiple Angles)',
          description:
            'Giro 360 do hub da modelo: a mesma foto vista de outro ângulo de câmera. Só aceita foto que a modelo de IA nasceu na plataforma, e o texto da origem passa pela trava de menor. WaveSpeed, 100 créditos por foto, sem geração grátis. Ligar só depois de testar com a chave.',
          provider: AiModelProvider.WAVESPEED,
          modelVariant: MULTIPLE_ANGLES_MODEL,
          sortOrder: 50,
          type: AiModelType.IMAGE,
          isActive: false,
        },
      });
    } catch (err) {
      this.logger.warn(
        `Failed to ensure '${MULTIPLE_ANGLES_SLUG}' AiModel row: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }
  }

  async deactivateTheaimodelabVideoModels(statusMessage: string): Promise<number> {
    const result = await this.prisma.aiModel.updateMany({
      where: {
        provider: AiModelProvider.THEAIMODELAB,
        type: AiModelType.VIDEO,
        isActive: true,
      },
      data: { isActive: false, statusMessage },
    });

    if (result.count > 0) {
      this.logger.warn(
        `Auto-disabled ${result.count} The AI Model Lab video model(s): ${statusMessage}`,
      );
      this.invalidateCache();
    }

    return result.count;
  }

  async listVideoModels(): Promise<AiModel[]> {
    const now = Date.now();
    if (this.videoCache && this.videoCache.expiresAt > now) {
      return this.videoCache.data;
    }

    const models = await this.prisma.aiModel.findMany({
      where: { type: AiModelType.VIDEO },
      orderBy: { sortOrder: 'asc' },
    });

    this.videoCache = { data: models, expiresAt: now + CACHE_TTL_MS };
    return models;
  }

  async listImageModels(): Promise<AiModel[]> {
    const now = Date.now();
    if (this.imageCache && this.imageCache.expiresAt > now) {
      return this.imageCache.data;
    }

    const models = await this.prisma.aiModel.findMany({
      where: { type: AiModelType.IMAGE },
      orderBy: { sortOrder: 'asc' },
    });

    this.imageCache = { data: models, expiresAt: now + CACHE_TTL_MS };
    return models;
  }

  async listAudioModels(): Promise<AiModel[]> {
    const now = Date.now();
    if (this.audioCache && this.audioCache.expiresAt > now) {
      return this.audioCache.data;
    }

    const models = await this.prisma.aiModel.findMany({
      where: { type: AiModelType.AUDIO },
      orderBy: { sortOrder: 'asc' },
    });

    this.audioCache = { data: models, expiresAt: now + CACHE_TTL_MS };
    return models;
  }

  async assertActiveBySlug(slug: string, type: AiModelType): Promise<AiModel> {
    const models =
      type === AiModelType.VIDEO
        ? await this.listVideoModels()
        : type === AiModelType.IMAGE
          ? await this.listImageModels()
          : type === AiModelType.AUDIO
            ? await this.listAudioModels()
            : [];
    const model = models.find((m) => m.slug === slug);

    if (!model) {
      throw new HttpException(
        {
          code: 'MODEL_NOT_FOUND',
          message: `O modelo "${slug}" não existe. Escolha outro e tente novamente.`,
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    if (!model.isActive) {
      throw new HttpException(
        {
          code: 'MODEL_DISABLED',
          message:
            model.statusMessage ??
            `O modelo "${model.label}" está temporariamente indisponível. Escolha outro e tente novamente.`,
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    return model;
  }

  invalidateCache(): void {
    this.videoCache = null;
    this.imageCache = null;
    this.audioCache = null;
  }
}
