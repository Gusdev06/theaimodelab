import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UploadsService } from '../../uploads/uploads.service';
import { GenerationResult } from './theaimodelab.provider';
import { WAN_ANIMATE_KIE_MODEL, WAN3_REFERENCE_KIE_MODEL, wan3PromptForKie } from '../motion-control-engine';
import { adultSafePrompt } from '../../content-safety/adult-anchor';

/** Texto do Wan 3.0 na kie (a kie aceita até 20.000; o mesmo teto da WaveSpeed com a âncora 18+). */
const WAN3_KIE_PROMPT_MAX = 2500;

/** Onde o Wan 3.0 da kie parou: `create`/`fail` = nada cobrado, pode ir à WaveSpeed; `unknown` = não repetir. */
export class Wan3KieError extends Error {
  constructor(
    message: string,
    readonly stage: 'create' | 'fail' | 'unknown',
  ) {
    super(message);
    this.name = 'Wan3KieError';
  }
}

export interface WanAnimateReplaceInput {
  id: string;
  videoUrl: string;
  imageUrl: string;
  resolution: string;
  prompt?: string;
}

interface CreateTaskResponse {
  code: number;
  msg: string;
  data: { taskId: string };
}

interface RecordInfoResponse {
  code: number;
  msg: string;
  data: {
    taskId: string;
    model: string;
    state: 'waiting' | 'success' | 'fail';
    resultJson: string | null;
    failCode: string | null;
    failMsg: string | null;
  };
}

@Injectable()
export class WanProvider {
  private readonly logger = new Logger(WanProvider.name);
  private readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly uploadsService: UploadsService,
  ) {
    this.baseUrl = this.configService.get<string>(
      'NANO_BANANA_BASE_URL',
      'https://api.kie.ai',
    );
    this.apiKey = this.configService.get<string>('NANO_BANANA_API_KEY', '');
  }

  async generateAnimateReplace(
    input: WanAnimateReplaceInput,
  ): Promise<GenerationResult> {
    this.logger.log(
      `Creating Kling 2.6 Motion Control task — mode ${input.resolution}`,
    );

    const body: Record<string, unknown> = {
      model: 'kling-2.6/motion-control',
      input: {
        input_urls: [input.imageUrl],
        video_urls: [input.videoUrl],
        character_orientation: 'video',
        mode: input.resolution,
        ...(input.prompt ? { prompt: input.prompt } : {}),
      },
    };

    this.logger.log(
      `[MOTION_CONTROL] Creating task: mode=${input.resolution} imageUrl=${input.imageUrl} videoUrl=${input.videoUrl} prompt="${input.prompt ?? ''}"`,
    );

    const createResponse = await this.fetchWithTimeout(
      `${this.baseUrl}/api/v1/jobs/createTask`,
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
      },
      60_000,
    );

    if (!createResponse.ok) {
      const errorText = await createResponse.text();
      throw new Error(
        `Kling createTask error (${createResponse.status}): ${errorText}`,
      );
    }

    const createData = (await createResponse.json()) as CreateTaskResponse;
    if (createData.code !== 200) {
      throw new Error(
        `Kling createTask failed: ${createData.msg} (code ${createData.code})`,
      );
    }

    const taskId = createData.data.taskId;
    this.logger.log(`Kling task created: ${taskId}`);

    const resultUrls = await this.pollTaskStatus(taskId);

    const outputUrls: string[] = [];
    for (let i = 0; i < resultUrls.length; i++) {
      const url = await this.downloadAndUpload(resultUrls[i], input.id, i);
      outputUrls.push(url);
    }

    if (!outputUrls.length) {
      throw new Error('Kling Motion Control returned no videos.');
    }

    this.logger.log(`${outputUrls.length} video(s) uploaded to S3`);
    return { outputUrls, modelUsed: 'kling-2.6/motion-control' };
  }

  /**
   * Wan 2.2 Animate `replace` na kie (TKT-245): a pessoa do vídeo vira a da foto, o resto fica. Mesma fila, mesmo
   * acompanhamento e mesma saída (S3) do Kling acima. `nsfw_checker: false` = sem filtro extra da kie (padrão da API).
   * Vídeo e foto até 10 MB cada (quem chama confere); a kie não tem campo de texto neste modelo.
   */
  async generateWanAnimateReplace(input: {
    id: string;
    videoUrl: string;
    imageUrl: string;
    resolution: '480p' | '720p';
  }): Promise<GenerationResult> {
    const body = {
      model: WAN_ANIMATE_KIE_MODEL,
      input: {
        video_url: input.videoUrl,
        image_url: input.imageUrl,
        resolution: input.resolution,
        nsfw_checker: false,
      },
    };
    this.logger.log(`[WAN_ANIMATE_KIE] ${input.id} createTask resolution=${input.resolution}`);

    const createResponse = await this.fetchWithTimeout(
      `${this.baseUrl}/api/v1/jobs/createTask`,
      { method: 'POST', headers: this.headers(), body: JSON.stringify(body) },
      60_000,
    );
    if (!createResponse.ok) {
      const errorText = await createResponse.text();
      throw new Error(`Wan Animate (kie) createTask error (${createResponse.status}): ${errorText}`);
    }
    const createData = (await createResponse.json()) as CreateTaskResponse;
    if (createData.code !== 200 || !createData.data?.taskId) {
      throw new Error(`Wan Animate (kie) createTask failed: ${createData.msg} (code ${createData.code})`);
    }

    const resultUrls = await this.pollTaskStatus(createData.data.taskId, 120, 5_000, 'Wan Animate (kie)');
    const outputUrls: string[] = [];
    for (let i = 0; i < resultUrls.length; i++) {
      outputUrls.push(await this.downloadAndUpload(resultUrls[i], input.id, i));
    }
    if (!outputUrls.length) throw new Error('Wan Animate (kie) returned no videos.');
    return { outputUrls, modelUsed: WAN_ANIMATE_KIE_MODEL };
  }

  /**
   * Wan 3.0 por referência na kie (estudo 05/12/2026): "Image1" = a foto (quem), "Video1" = o vídeo (movimento e
   * cena). Mesmo contrato do `generateWan3Reference` da WaveSpeed. `nsfw_checker: false` = sem filtro extra da kie.
   * O erro diz em que ponto parou (`Wan3KieError.stage`): só `create` e `fail` deixam o processador ir à WaveSpeed;
   * depois de a tarefa existir sem resposta clara (`unknown`), ir à WaveSpeed pagaria 2 vezes.
   */
  async generateWan3ReferenceKie(input: {
    id: string;
    prompt: string;
    imageUrls: string[];
    videoUrls: string[];
    resolution: '480p' | '720p' | '1080p';
    aspectRatio: '16:9' | '9:16' | '1:1' | '4:3' | '3:4';
    durationSeconds: number;
    /** voz da modelo ("Audio1" no texto); a kie aceita até 5, somando no máximo 15 s */
    audioUrls?: string[];
  }): Promise<GenerationResult> {
    const body = {
      model: WAN3_REFERENCE_KIE_MODEL,
      input: {
        prompt: wan3PromptForKie(adultSafePrompt(input.prompt, WAN3_KIE_PROMPT_MAX)),
        reference_image_urls: input.imageUrls.slice(0, 10),
        reference_video_urls: input.videoUrls.slice(0, 5),
        ...(input.audioUrls?.length ? { reference_audio_urls: input.audioUrls.slice(0, 5) } : {}),
        resolution: input.resolution.toUpperCase(),
        aspect_ratio: input.aspectRatio,
        // a kie limita referência + saída a 30 s; a referência já vem cortada em 15 s (generateMotionControl)
        duration: Math.min(15, Math.max(2, Math.round(input.durationSeconds))),
        audio: true,
        nsfw_checker: false,
      },
    };
    this.logger.log(
      `[WAN3_REF_KIE] ${input.id} createTask resolution=${input.resolution} duration=${body.input.duration}s images=${body.input.reference_image_urls.length} videos=${body.input.reference_video_urls.length} audios=${input.audioUrls?.length ?? 0}`,
    );

    let taskId: string;
    try {
      const createResponse = await this.fetchWithTimeout(
        `${this.baseUrl}/api/v1/jobs/createTask`,
        { method: 'POST', headers: this.headers(), body: JSON.stringify(body) },
        60_000,
      );
      if (!createResponse.ok) {
        const errorText = await createResponse.text();
        throw new Error(`createTask error (${createResponse.status}): ${errorText.slice(0, 300)}`);
      }
      const createData = (await createResponse.json()) as CreateTaskResponse;
      if (createData.code !== 200 || !createData.data?.taskId) {
        throw new Error(`createTask failed: ${createData.msg} (code ${createData.code})`);
      }
      taskId = createData.data.taskId;
    } catch (error) {
      throw new Wan3KieError(`Wan 3.0 (kie) ${(error as Error).message}`, 'create');
    }

    let resultUrls: string[];
    try {
      resultUrls = await this.pollTaskStatus(taskId, 180, 5_000, 'Wan 3.0 (kie)');
    } catch (error) {
      const message = (error as Error).message;
      // só a falha declarada pela kie ("state: fail") é segura para tentar de novo noutro provedor
      const stage = message.startsWith('Wan 3.0 (kie) generation failed:') ? 'fail' : 'unknown';
      throw new Wan3KieError(`${message} (task ${taskId})`, stage);
    }
    const outputUrls: string[] = [];
    try {
      for (let i = 0; i < resultUrls.length; i++) {
        outputUrls.push(await this.downloadAndUpload(resultUrls[i], input.id, i));
      }
    } catch (error) {
      throw new Wan3KieError(`Wan 3.0 (kie) download: ${(error as Error).message} (task ${taskId})`, 'unknown');
    }
    if (!outputUrls.length) throw new Wan3KieError(`Wan 3.0 (kie) returned no videos (task ${taskId}).`, 'unknown');
    return { outputUrls, modelUsed: WAN3_REFERENCE_KIE_MODEL };
  }

  private async pollTaskStatus(
    taskId: string,
    maxAttempts = 120,
    intervalMs = 5_000,
    label = 'Kling',
  ): Promise<string[]> {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }

      const response = await this.fetchWithTimeout(
        `${this.baseUrl}/api/v1/jobs/recordInfo?taskId=${taskId}`,
        { headers: this.headers() },
        30_000,
      );

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(
          `${label} recordInfo error (${response.status}): ${errorText}`,
        );
      }

      const data = (await response.json()) as RecordInfoResponse;

      if (data.data.state === 'waiting') {
        this.logger.debug(
          `${label} task still processing... (attempt ${attempt + 1}/${maxAttempts})`,
        );
        continue;
      }

      if (data.data.state === 'fail') {
        throw new Error(
          `${label} generation failed: ${data.data.failMsg ?? data.data.failCode ?? 'unknown error'}`,
        );
      }

      if (data.data.state === 'success') {
        if (!data.data.resultJson) {
          throw new Error(`${label} succeeded but returned no resultJson.`);
        }
        const result = JSON.parse(data.data.resultJson) as {
          resultUrls?: string[];
        };
        if (!result.resultUrls?.length) {
          throw new Error(`${label} succeeded but returned no video URLs.`);
        }
        return result.resultUrls;
      }
    }

    throw new Error(`${label} generation timed out.`);
  }

  private async downloadAndUpload(
    sourceUrl: string,
    generationId: string,
    index: number,
  ): Promise<string> {
    const response = await this.fetchWithTimeout(sourceUrl, {}, 120_000);
    if (!response.ok) {
      throw new Error(
        `Failed to download video from Kling (${response.status}): ${sourceUrl}`,
      );
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    return this.uploadsService.uploadBuffer(
      buffer,
      `generations/${generationId}`,
      `output_${index}.mp4`,
      'video/mp4',
    );
  }

  private async fetchWithTimeout(
    url: string,
    options: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

  private headers(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${this.apiKey}`,
    };
  }
}
