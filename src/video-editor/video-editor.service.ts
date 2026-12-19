import {
  Injectable,
  Logger,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UploadsService } from '../uploads/uploads.service';
import { ClipLimitError, FfmpegService, ClipInput } from './ffmpeg.service';
import { downloadClip, parseClipSource } from './clip-source';
import { CreateProjectDto } from './dto/create-project.dto';
import { UpdateProjectDto } from './dto/update-project.dto';
import { AddClipDto } from './dto/add-clip.dto';
import { UpdateClipDto } from './dto/update-clip.dto';
import { ProjectResponseDto, ClipResponseDto } from './dto/project-response.dto';
import { PaginationDto } from '../common/dto/pagination.dto';
import { PaginatedResponseDto } from '../common/dto/paginated-response.dto';
import { VideoProjectStatus } from '@prisma/client';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

const MAX_CLIPS_PER_PROJECT = 30;
const MAX_CLIP_BYTES = 200 * 1024 * 1024;
const MAX_PROJECT_BYTES = 400 * 1024 * 1024;
/** a montagem roda no mesmo servidor da API */
const MAX_CONCURRENT_RENDERS = 2;
/** montagem parada há mais tempo que isso ficou órfã de um reinício e pode ser refeita */
const STALE_RENDER_MS = 2 * 60 * 60_000;
const RENDER_FAILED_MESSAGE = 'Nao foi possivel montar o video. Confira os clips e tente de novo.';

@Injectable()
export class VideoEditorService {
  private readonly logger = new Logger(VideoEditorService.name);
  private readonly renderingUserIds = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadsService: UploadsService,
    private readonly ffmpegService: FfmpegService,
  ) {}

  async createProject(
    userId: string,
    dto: CreateProjectDto,
  ): Promise<ProjectResponseDto> {
    const project = await this.prisma.videoProject.create({
      data: {
        userId,
        ...(dto.name && { name: dto.name }),
      },
      include: { clips: { orderBy: { order: 'asc' } } },
    });

    return this.toProjectResponse(project);
  }

  async listProjects(
    userId: string,
    pagination: PaginationDto,
  ): Promise<PaginatedResponseDto<ProjectResponseDto>> {
    const where = { userId };

    const [projects, total] = await Promise.all([
      this.prisma.videoProject.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: pagination.skip,
        take: pagination.limit,
        include: { clips: { orderBy: { order: 'asc' } } },
      }),
      this.prisma.videoProject.count({ where }),
    ]);

    const data = projects.map((p) => this.toProjectResponse(p));
    return new PaginatedResponseDto(data, total, pagination.page, pagination.limit);
  }

  async getProject(
    userId: string,
    projectId: string,
  ): Promise<ProjectResponseDto> {
    const project = await this.prisma.videoProject.findUnique({
      where: { id: projectId },
      include: { clips: { orderBy: { order: 'asc' } } },
    });

    if (!project) throw new NotFoundException('Projeto nao encontrado');
    if (project.userId !== userId) throw new ForbiddenException('Acesso negado');

    return this.toProjectResponse(project);
  }

  async updateProject(
    userId: string,
    projectId: string,
    dto: UpdateProjectDto,
  ): Promise<ProjectResponseDto> {
    const project = await this.prisma.videoProject.findUnique({
      where: { id: projectId },
    });

    if (!project) throw new NotFoundException('Projeto nao encontrado');
    if (project.userId !== userId) throw new ForbiddenException('Acesso negado');

    const updated = await this.prisma.videoProject.update({
      where: { id: projectId },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
      },
      include: { clips: { orderBy: { order: 'asc' } } },
    });

    return this.toProjectResponse(updated);
  }

  async deleteProject(userId: string, projectId: string): Promise<void> {
    const project = await this.prisma.videoProject.findUnique({
      where: { id: projectId },
    });

    if (!project) throw new NotFoundException('Projeto nao encontrado');
    if (project.userId !== userId) throw new ForbiddenException('Acesso negado');

    await this.prisma.videoProject.delete({ where: { id: projectId } });
  }

  async addClip(
    userId: string,
    projectId: string,
    dto: AddClipDto,
  ): Promise<ClipResponseDto> {
    const project = await this.prisma.videoProject.findUnique({
      where: { id: projectId },
    });

    if (!project) throw new NotFoundException('Projeto nao encontrado');
    if (project.userId !== userId) throw new ForbiddenException('Acesso negado');

    if (!parseClipSource(dto.sourceUrl)) {
      throw new BadRequestException('Use um video da sua galeria');
    }
    const clipCount = await this.prisma.videoProjectClip.count({ where: { projectId } });
    if (clipCount >= MAX_CLIPS_PER_PROJECT) {
      throw new BadRequestException(`Cada projeto aceita ate ${MAX_CLIPS_PER_PROJECT} clips`);
    }

    let order = dto.order;
    if (order == null) {
      const lastClip = await this.prisma.videoProjectClip.findFirst({
        where: { projectId },
        orderBy: { order: 'desc' },
        select: { order: true },
      });
      order = (lastClip?.order ?? -1) + 1;
    }

    const clip = await this.prisma.videoProjectClip.create({
      data: {
        projectId,
        sourceUrl: dto.sourceUrl,
        thumbnailUrl: dto.thumbnailUrl,
        order,
        startMs: dto.startMs ?? 0,
        endMs: dto.endMs,
        durationMs: dto.durationMs,
      },
    });

    return this.toClipResponse(clip);
  }

  async updateClip(
    userId: string,
    projectId: string,
    clipId: string,
    dto: UpdateClipDto,
  ): Promise<ClipResponseDto> {
    const project = await this.prisma.videoProject.findUnique({
      where: { id: projectId },
    });

    if (!project) throw new NotFoundException('Projeto nao encontrado');
    if (project.userId !== userId) throw new ForbiddenException('Acesso negado');

    const clip = await this.prisma.videoProjectClip.findFirst({
      where: { id: clipId, projectId },
    });

    if (!clip) throw new NotFoundException('Clip nao encontrado');

    const updated = await this.prisma.videoProjectClip.update({
      where: { id: clipId },
      data: {
        ...(dto.startMs !== undefined && { startMs: dto.startMs }),
        ...(dto.endMs !== undefined && { endMs: dto.endMs }),
      },
    });

    return this.toClipResponse(updated);
  }

  async deleteClip(
    userId: string,
    projectId: string,
    clipId: string,
  ): Promise<void> {
    const project = await this.prisma.videoProject.findUnique({
      where: { id: projectId },
    });

    if (!project) throw new NotFoundException('Projeto nao encontrado');
    if (project.userId !== userId) throw new ForbiddenException('Acesso negado');

    const clip = await this.prisma.videoProjectClip.findFirst({
      where: { id: clipId, projectId },
    });

    if (!clip) throw new NotFoundException('Clip nao encontrado');

    await this.prisma.videoProjectClip.delete({ where: { id: clipId } });
  }

  async reorderClips(
    userId: string,
    projectId: string,
    clipIds: string[],
  ): Promise<ProjectResponseDto> {
    const project = await this.prisma.videoProject.findUnique({
      where: { id: projectId },
    });

    if (!project) throw new NotFoundException('Projeto nao encontrado');
    if (project.userId !== userId) throw new ForbiddenException('Acesso negado');

    const uniqueClipIds = [...new Set(clipIds)];
    const ownedClips = await this.prisma.videoProjectClip.count({
      where: { id: { in: uniqueClipIds }, projectId },
    });
    if (ownedClips !== uniqueClipIds.length) throw new NotFoundException('Clip nao encontrado');

    // Update order based on array index
    await this.prisma.$transaction(
      clipIds.map((clipId, index) =>
        this.prisma.videoProjectClip.update({
          where: { id: clipId, projectId },
          data: { order: index },
        }),
      ),
    );

    const updated = await this.prisma.videoProject.findUnique({
      where: { id: projectId },
      include: { clips: { orderBy: { order: 'asc' } } },
    });

    return this.toProjectResponse(updated!);
  }

  async render(userId: string, projectId: string): Promise<ProjectResponseDto> {
    const project = await this.prisma.videoProject.findUnique({
      where: { id: projectId },
      include: { clips: { orderBy: { order: 'asc' } } },
    });

    if (!project) throw new NotFoundException('Projeto nao encontrado');
    if (project.userId !== userId) throw new ForbiddenException('Acesso negado');
    if (project.clips.length === 0) {
      throw new BadRequestException('Projeto nao possui clips');
    }
    if (project.clips.length > MAX_CLIPS_PER_PROJECT) {
      throw new BadRequestException(`Cada projeto aceita ate ${MAX_CLIPS_PER_PROJECT} clips`);
    }
    if (project.clips.some((clip) => !parseClipSource(clip.sourceUrl))) {
      throw new BadRequestException('Use apenas videos da sua galeria');
    }
    if (this.renderingUserIds.has(userId)) {
      throw new HttpException('Voce ja tem um video sendo montado. Espere ele terminar.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (this.renderingUserIds.size >= MAX_CONCURRENT_RENDERS) {
      throw new HttpException('Muitos videos sendo montados agora. Tente de novo em 1 minuto.', HttpStatus.TOO_MANY_REQUESTS);
    }

    this.renderingUserIds.add(userId);
    try {
      const claimed = await this.prisma.videoProject.updateMany({
        where: {
          id: projectId,
          OR: [
            { status: { not: VideoProjectStatus.PROCESSING } },
            { updatedAt: { lt: new Date(Date.now() - STALE_RENDER_MS) } },
          ],
        },
        data: { status: VideoProjectStatus.PROCESSING, errorMessage: null },
      });
      if (claimed.count === 0) {
        throw new BadRequestException('Projeto ja esta sendo processado');
      }
    } catch (error) {
      this.renderingUserIds.delete(userId);
      throw error;
    }

    // Fire and forget
    this.processRender(projectId, project.clips)
      .catch((err) => {
        this.logger.error(`Render failed for project ${projectId}: ${err.message}`);
      })
      .finally(() => this.renderingUserIds.delete(userId));

    return this.toProjectResponse({ ...project, status: VideoProjectStatus.PROCESSING, errorMessage: null });
  }

  private async processRender(
    projectId: string,
    clips: Array<{
      id: string;
      sourceUrl: string;
      startMs: number;
      endMs: number | null;
      durationMs: number;
    }>,
  ): Promise<void> {
    const tempDir = path.join(os.tmpdir(), `render-${randomUUID()}`);
    fs.mkdirSync(tempDir, { recursive: true });

    const downloadedFiles: string[] = [];
    let remainingBytes = MAX_PROJECT_BYTES;

    try {
      // Download all clips
      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i];
        const ext = '.mp4';
        const filePath = path.join(tempDir, `clip-${i}${ext}`);

        remainingBytes -= await downloadClip(clip.sourceUrl, filePath, Math.min(MAX_CLIP_BYTES, remainingBytes));
        // recusa o que não é vídeo antes de qualquer outra leitura do arquivo
        await this.ffmpegService.getVideoDuration(filePath);
        downloadedFiles.push(filePath);
      }

      // Prepare clip inputs
      const clipInputs: ClipInput[] = clips.map((clip, i) => ({
        filePath: downloadedFiles[i],
        startMs: clip.startMs,
        endMs: clip.endMs ?? undefined,
      }));

      // Process with ffmpeg
      const outputPath = path.join(tempDir, 'output.mp4');
      await this.ffmpegService.trimAndConcat(clipInputs, outputPath);

      // Get duration
      const durationMs = await this.ffmpegService.getVideoDuration(outputPath);

      // Upload to S3
      const { size } = await fs.promises.stat(outputPath);
      if (size > MAX_PROJECT_BYTES) throw new Error(`output too large: ${size} bytes`);
      const outputBuffer = await fs.promises.readFile(outputPath);
      const outputUrl = await this.uploadsService.uploadBuffer(
        outputBuffer,
        'video-editor',
        `render-${projectId}.mp4`,
        'video/mp4',
      );

      // Update project
      await this.prisma.videoProject.update({
        where: { id: projectId },
        data: {
          status: VideoProjectStatus.COMPLETED,
          outputUrl,
          durationMs,
        },
      });

      this.logger.log(`Render completed for project ${projectId}`);
    } catch (error) {
      this.logger.error(`Render error for project ${projectId}: ${(error as Error).message}`);

      await this.prisma.videoProject.update({
        where: { id: projectId },
        data: {
          status: VideoProjectStatus.FAILED,
          errorMessage: error instanceof ClipLimitError ? error.message : RENDER_FAILED_MESSAGE,
        },
      });
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (e) {
        this.logger.warn(`Failed to clean up temp dir ${tempDir}: ${(e as Error).message}`);
      }
    }
  }

  private toProjectResponse(project: any): ProjectResponseDto {
    return {
      id: project.id,
      name: project.name,
      status: project.status,
      outputUrl: project.outputUrl ?? undefined,
      outputThumbnailUrl: project.outputThumbnailUrl ?? undefined,
      durationMs: project.durationMs ?? undefined,
      errorMessage: project.errorMessage ?? undefined,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      clips: project.clips?.map((c: any) => this.toClipResponse(c)),
    };
  }

  private toClipResponse(clip: any): ClipResponseDto {
    return {
      id: clip.id,
      sourceUrl: clip.sourceUrl,
      thumbnailUrl: clip.thumbnailUrl ?? undefined,
      order: clip.order,
      startMs: clip.startMs,
      endMs: clip.endMs ?? undefined,
      durationMs: clip.durationMs,
      createdAt: clip.createdAt,
    };
  }
}
