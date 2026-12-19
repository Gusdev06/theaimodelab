import { Injectable, Logger } from '@nestjs/common';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

const PROBE_TIMEOUT_MS = 30_000;
const RENDER_TIMEOUT_MS = 10 * 60_000;
const CLIP_FORMATS = 'mov,matroska';
const CLIP_INPUT_ARGS = ['-protocol_whitelist', 'file', '-format_whitelist', CLIP_FORMATS];
const CONCAT_INPUT_ARGS = [
  '-protocol_whitelist', 'file', '-format_whitelist', `concat,${CLIP_FORMATS}`, '-f', 'concat', '-safe', '0',
];
/** quanto o fim pedido pode faltar para o fim do clipe e ainda contar como clipe inteiro */
const END_TOLERANCE_MS = 100;
const DEFAULT_FPS = 30;
const MAX_FPS = 60;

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
  /** clipes com a mesma assinatura podem ser juntados sem reencodar */
  signature: string;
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
    const tempDir = path.join(os.tmpdir(), `ffmpeg-${randomUUID()}`);
    fs.mkdirSync(tempDir, { recursive: true });

    try {
      const infos: ClipInfo[] = [];
      for (const [i, clip] of clips.entries()) {
        const info = await this.probe(clip.filePath);
        const endMs = Math.min(clip.endMs ?? info.durationMs, info.durationMs);
        if (endMs <= clip.startMs) throw new Error(`clip ${i}: cut outside the video`);
        infos.push(info);
      }

      const untouched = clips.every(
        (clip, i) => clip.startMs === 0 && (clip.endMs == null || clip.endMs >= infos[i].durationMs - END_TOLERANCE_MS),
      );
      const sameShape = infos.every((info) => info.signature === infos[0].signature);

      if (untouched && clips.length === 1) {
        await this.run([...CLIP_INPUT_ARGS, '-i', clips[0].filePath, '-c', 'copy', outputPath]);
        return;
      }
      if (untouched && sameShape) {
        await this.concat(clips.map((clip) => clip.filePath), outputPath, tempDir);
        return;
      }

      // corte exato ou formatos diferentes: deixa todos no formato do primeiro antes de juntar
      const normalized: string[] = [];
      for (const [i, clip] of clips.entries()) {
        const file = path.join(tempDir, `clip-${i}.mp4`);
        await this.normalizeClip(clip, infos[i], infos[0], file);
        normalized.push(file);
      }
      await this.concat(normalized, outputPath, tempDir);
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
    const duration = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(report);
    const video = /Stream #.*Video:\s*(\w+).*?,\s*(\d{2,5})x(\d{2,5})/.exec(report);
    if (!duration || !video) throw new Error('unreadable video file');

    const audio = /Stream #.*Audio:\s*(\w+).*?,\s*(\d+) Hz,\s*([^,\r\n]+)/.exec(report);
    const fps = Number(/Stream #.*Video:.*?,\s*(\d+(?:\.\d+)?) fps/.exec(report)?.[1] ?? DEFAULT_FPS);
    const rotation = Math.abs(Number(/displaymatrix: rotation of (-?\d+(?:\.\d+)?)/.exec(report)?.[1] ?? 0));
    const sideways = rotation === 90 || rotation === 270;
    const [width, height] = sideways ? [Number(video[3]), Number(video[2])] : [Number(video[2]), Number(video[3])];
    return {
      durationMs: Math.round((Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3])) * 1000),
      width,
      height,
      fps: fps > 0 ? Math.min(fps, MAX_FPS) : DEFAULT_FPS,
      hasAudio: !!audio,
      signature: [video[1], width, height, rotation, fps, ...(audio ? audio.slice(1) : ['mudo'])].join('|'),
    };
  }

  /** Corta no ponto exato e deixa o clipe em H.264 e AAC no formato pedido, com silêncio quando não há som. */
  private async normalizeClip(clip: ClipInput, info: ClipInfo, shape: VideoShape, outputPath: string): Promise<void> {
    const seconds = (Math.min(clip.endMs ?? info.durationMs, info.durationMs) - clip.startMs) / 1000;
    const width = shape.width - (shape.width % 2);
    const height = shape.height - (shape.height % 2);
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
    ]);
  }

  private async concat(filePaths: string[], outputPath: string, tempDir: string): Promise<void> {
    const listPath = path.join(tempDir, 'concat.txt');
    await fs.promises.writeFile(
      listPath,
      filePaths.map((file) => `file '${file.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`).join('\n'),
    );
    await this.run([...CONCAT_INPUT_ARGS, '-i', listPath, '-c', 'copy', outputPath]);
  }

  private run(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(
        ffmpegInstaller.path,
        ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args],
        { timeout: RENDER_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 },
        (error, _stdout, stderr) =>
          error ? reject(new Error(`ffmpeg: ${String(stderr).trim().slice(-300) || error.message}`)) : resolve(),
      );
    });
  }
}
