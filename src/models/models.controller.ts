import { Controller, Get, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AiModel } from '@prisma/client';
import { ModelsService } from './models.service';
import { AiModelResponseDto } from './dto/ai-model-response.dto';
import { Public } from '../common/decorators/public.decorator';
import {
  MaybeAuthenticatedRequest,
  OptionalAuthWhenFlag,
  viewerOf,
} from '../common/guards/optional-jwt-when-flag.guard';
import { applyPrivateCacheHeaders } from '../common/http/private-response';
import { isAdultModel, isWhiteCatalog } from '../common/white-catalog';
import {
  MODELS_HIDE_PROVIDER_ENV,
  presentModelsFor,
  PublicAiModelView,
} from './model-visibility';

/**
 * Slugs that are admin-only feature flags (not real generation models). The
 * panels' model dropdowns filter these out using the `isGateway` flag, but the
 * gating components (AvatarsDialog, MotionControlPanel, etc.) still look them
 * up by slug to read the on/off state + statusMessage.
 */
const GATEWAY_SLUGS = new Set(['avatar-video', 'motion-control', 'audio-generation', 'wan-animate', 'wan3-reference', 'head-swap']);

function toDto(m: AiModel): AiModelResponseDto {
  return {
    slug: m.slug,
    label: m.label,
    description: m.description,
    provider: m.provider,
    isActive: m.isActive,
    statusMessage: m.statusMessage,
    sortOrder: m.sortOrder,
    isGateway: GATEWAY_SLUGS.has(m.slug),
  };
}

/**
 * MODELS_HIDE_PROVIDER=on: só ADMIN recebe os campos internos (provider, description); a resposta passa a variar por
 * conta, então sai como privada. Desligado = a mesma resposta de antes, para todo mundo.
 */
function present(
  models: AiModel[],
  req: MaybeAuthenticatedRequest | undefined,
  res: Response | undefined,
): AiModelResponseDto[] | PublicAiModelView[] {
  const { body, perViewer } = presentModelsFor(
    models.map(toDto),
    viewerOf(req).role,
  );
  if (perViewer) applyPrivateCacheHeaders(res);
  return body;
}

/** `?catalog=white`: sem os modelos 18+. Filtra uma cópia; o cache do serviço fica inteiro. */
function forCatalog(models: AiModel[], catalog: unknown): AiModel[] {
  return isWhiteCatalog(catalog) ? models.filter((m) => !isAdultModel(m.slug, m.label)) : models;
}

@ApiTags('models')
@Controller('api/v1/models')
export class ModelsController {
  constructor(private readonly modelsService: ModelsService) {}

  @Public()
  @OptionalAuthWhenFlag(MODELS_HIDE_PROVIDER_ENV)
  @Get('videos')
  @ApiOperation({ summary: 'Lista modelos de vídeo disponíveis (público)' })
  @ApiResponse({ status: 200, type: [AiModelResponseDto] })
  async listVideos(
    @Req() req?: MaybeAuthenticatedRequest,
    @Res({ passthrough: true }) res?: Response,
    @Query('catalog') catalog?: unknown,
  ): Promise<AiModelResponseDto[] | PublicAiModelView[]> {
    const models = await this.modelsService.listVideoModels();
    return present(forCatalog(models, catalog), req, res);
  }

  @Public()
  @OptionalAuthWhenFlag(MODELS_HIDE_PROVIDER_ENV)
  @Get('images')
  @ApiOperation({ summary: 'Lista modelos de imagem disponíveis (público)' })
  @ApiResponse({ status: 200, type: [AiModelResponseDto] })
  async listImages(
    @Req() req?: MaybeAuthenticatedRequest,
    @Res({ passthrough: true }) res?: Response,
    @Query('catalog') catalog?: unknown,
  ): Promise<AiModelResponseDto[] | PublicAiModelView[]> {
    const models = await this.modelsService.listImageModels();
    return present(forCatalog(models, catalog), req, res);
  }

  @Public()
  @OptionalAuthWhenFlag(MODELS_HIDE_PROVIDER_ENV)
  @Get('audio')
  @ApiOperation({ summary: 'Lista modelos de áudio disponíveis (público)' })
  @ApiResponse({ status: 200, type: [AiModelResponseDto] })
  async listAudio(
    @Req() req?: MaybeAuthenticatedRequest,
    @Res({ passthrough: true }) res?: Response,
  ): Promise<AiModelResponseDto[] | PublicAiModelView[]> {
    const models = await this.modelsService.listAudioModels();
    return present(models, req, res);
  }
}
