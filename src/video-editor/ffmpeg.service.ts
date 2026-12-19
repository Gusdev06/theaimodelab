import { Injectable, Logger } from '@nestjs/common';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

const PROBE_TIMEOUT_MS = 30_000;
/** prazo da montagem inteira, não de cada clipe */
const RENDER_TIMEOUT_MS = 40 * 60_000;
const MAX_OUTPUT_MS = 5 * 60_000;
const MAX_INPUT_SIDE = 4096;
const MAX_OUTPUT_SIDE = 1920;
const CLIP_FORMATS = 'mov,matroska';
const CLIP_INPUT_ARGS = ['-protocol_whitelist', 'file', '-format_whitelist', CLIP_FORMATS];
const CONCAT_INPUT_ARGS = [
  '-protocol_whitelist', 'file', '-format_whitelist', `concat,${CLIP_FORMATS}`, '-f', 'concat', '-safe', '0',
];
/** quanto o fim pedido pode faltar para o fim do clipe e ainda contar como clipe inteiro */
const END_TOLERANCE_MS = 100;
const DEFAULT_FPS = 30;
const MAX_FPS = 60;

/** Limite que a cliente consegue resolver: a mensagem vai para ela. */
export class ClipLimitError extends Error {}

export interface ClipInput {
  filePath: string;
  startMs: number;
  endMs?: number;
}

interface ClipInfo {
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  /** vídeo e som que cabem em MP4 sem reencodar */
  fitsMp4: boolean;
}

interface VideoShape {
  width: number;
  height: number;
  fps: number;
}

@Injectable()
export class FfmpegService {
  private readonly logger = new Logger(FfmpegService.name);

  async trimAndConcat(clips: ClipInput[], outputPath: string): Promise<void> {
    const deadline = Date.now() + RENDER_TIMEOUT_MS;
    const tempDir = path.join(os.tmpdir(), `ffmpeg-${randomUUID()}`);
    fs.mkdirSync(tempDir, { recursive: true });

    try {
      const infos: ClipInfo[] = [];
      let outputMs = 0;
      for (const [i, clip] of clips.entries()) {
        const info = await this.probe(clip.filePath);
        const endMs = Math.min(clip.endMs ?? info.durationMs, info.durationMs);
        if (endMs <= clip.startMs) throw new ClipLimitError(`O corte do clip ${i + 1} fica fora do video. Ajuste e tente de novo.`);
        if (Math.max(info.width, info.height) > MAX_INPUT_SIDE) {
          throw new ClipLimitError(`O clip ${i + 1} e grande demais. Use videos de ate 4K.`);
        }
        outputMs += endMs - clip.startMs;
        if (outputMs > MAX_OUTPUT_MS) throw new ClipLimitError('O video montado pode ter ate 5 minutos. Tire ou corte alguns clips.');
        infos.push(info);
      }

      const [first] = clips;
      const isWholeClip = first.startMs === 0 && (first.endMs == null || first.endMs >= infos[0].durationMs - END_TOLERANCE_MS);
      if (clips.length === 1 && isWholeClip && infos[0].fitsMp4) {
        await this.run([
          ...CLIP_INPUT_ARGS, '-i', first.filePath, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', outputPath,
        ], deadline);
        return;
      }

      // juntar por cópia só é seguro entre arquivos do mesmo codificador: deixa todos no formato do primeiro
      const shape = this.outputShape(infos[0]);
      const normalized: string[] = [];
      for (const [i, clip] of clips.entries()) {
        const file = path.join(tempDir, `clip-${i}.mp4`);
        await this.normalizeClip(clip, infos[i], shape, file, deadline);
        normalized.push(file);
      }
      await this.concat(normalized, outputPath, tempDir, deadline);
    } finally {
      // Clean up temp directory
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (e) {
        this.logger.warn(`Failed to clean up temp dir ${tempDir}: ${(e as Error).message}`);
      }
    }
  }

  /** Duração em ms, lida pelo próprio ffmpeg (a imagem de produção não tem ffprobe). Arquivo que não é vídeo: erro. */
  async getVideoDuration(filePath: string): Promise<number> {
    return (await this.probe(filePath)).durationMs;
  }

  private async probe(filePath: string): Promise<ClipInfo> {
    // sem arquivo de saída o ffmpeg sempre termina em erro; a ficha do vídeo vem no texto que ele imprime
    const report = await new Promise<string>((resolve) => {
      execFile(
        ffmpegInstaller.path,
        ['-hide_banner', '-nostdin', ...CLIP_INPUT_ARGS, '-i', filePath],
        { timeout: PROBE_TIMEOUT_MS },
        (_error, _stdout, stderr) => resolve(String(stderr ?? '')),
      );
    });
    // só as linhas da ficha, pelo recuo: texto livre gravado no arquivo aparece sempre depois de "nome : "
    const lines = report.split('\n');
    const durationLine = lines.find((line) => line.startsWith('  Duration: ')) ?? '';
    const videoLine = lines.find((line) => /^    Stream #0:\d+.*?: Video: /.test(line)) ?? '';
    const audioLine = lines.find((line) => /^    Stream #0:\d+.*?: Audio: /.test(line)) ?? '';
    const rotationLine = lines.find((line) => line.startsWith('      displaymatrix: ')) ?? '';

    const duration = /(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(durationLine);
    const video = /Video:\s*(\w+).*?,\s*(\d{2,5})x(\d{2,5})/.exec(videoLine);
    if (!duration || !video) throw new Error('unreadable video file');

    const audio = /Audio:\s*(\w+)/.exec(audioLine);
    const fps = Number(/,\s*(\d+(?:\.\d+)?) fps/.exec(videoLine)?.[1] ?? DEFAULT_FPS);
    const rotation = Math.abs(Number(/rotation of (-?\d+(?:\.\d+)?)/.exec(rotationLine)?.[1] ?? 0));
    const sideways = rotation === 90 || rotation === 270;
    const [width, height] = sideways ? [Number(video[3]), Number(video[2])] : [Number(video[2]), Number(video[3])];
    return {
      durationMs: Math.round((Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])) * 1000),
      width,
      height,
      fps: fps > 0 ? Math.min(fps, MAX_FPS) : DEFAULT_FPS,
      hasAudio: !!audio,
      fitsMp4: ['h264', 'hevc'].includes(video[1]) && (!audio || ['aac', 'mp3'].includes(audio[1])),
    };
  }

  /** Corta no ponto exato e deixa o clipe em H.264 e AAC no formato pedido, com silêncio quando não há som. */
  private async normalizeClip(clip: ClipInput, info: ClipInfo, shape: VideoShape, outputPath: string, deadline: number): Promise<void> {
    const seconds = (Math.min(clip.endMs ?? info.durationMs, info.durationMs) - clip.startMs) / 1000;
    const { width, height } = shape;
    await this.run([
      '-ss', String(clip.startMs / 1000), ...CLIP_INPUT_ARGS, '-i', clip.filePath,
      ...(info.hasAudio ? [] : ['-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000']),
      '-map', '0:v:0', '-map', info.hasAudio ? '0:a:0' : '1:a:0',
      '-t', String(seconds),
      '-vf',
      `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${shape.fps}`,
      ...(info.hasAudio ? ['-af', 'aresample=async=1:first_pts=0,apad'] : []),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-threads', '1',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-video_track_timescale', '90000',
      outputPath,
    ], deadline);
  }

  /** Formato do primeiro clipe, com lados pares e no máximo Full HD. */
  private outputShape({ width, height, fps }: VideoShape): VideoShape {
    const ratio = Math.min(1, MAX_OUTPUT_SIDE / Math.max(width, height));
    const even = (side: number) => Math.max(2, Math.round((side * ratio) / 2) * 2);
    return { width: even(width), height: even(height), fps };
  }

  private async concat(filePaths: string[], outputPath: string, tempDir: string, deadline: number): Promise<void> {
    const listPath = path.join(tempDir, 'concat.txt');
    await fs.promises.writeFile(
      listPath,
      filePaths.map((file) => `file '${file.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`).join('\n'),
    );
    await this.run([...CONCAT_INPUT_ARGS, '-i', listPath, '-c', 'copy', outputPath], deadline);
  }

  private run(args: string[], deadline: number): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(
        ffmpegInstaller.path,
        ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args],
        { timeout: Math.max(1, deadline - Date.now()), killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 },
        (error, _stdout, stderr) =>
          error ? reject(new Error(`ffmpeg: ${String(stderr).trim().slice(-300) || error.message}`)) : resolve(),
      );
    });
  }
}
