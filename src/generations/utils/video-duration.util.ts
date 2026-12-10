import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';

const FFMPEG_READ_TIMEOUT_MS = 15_000;

/**
 * Duração em segundos inteiros (para cima) de um vídeo enviado pela cliente. Lê o cabeçalho MP4/MOV e, quando ele não
 * traz a duração (MP4 fragmentado, MKV, WebM), pergunta ao ffmpeg. null = arquivo que nenhum dos dois leu.
 */
export async function readVideoSeconds(buffer: Buffer): Promise<number | null> {
  try {
    const seconds = getVideoDurationSeconds(buffer);
    if (seconds > 0) return seconds;
  } catch {
    // contêiner sem cabeçalho MP4/MOV legível: o ffmpeg lê abaixo
  }
  return readVideoSecondsWithFfmpeg(buffer);
}

async function readVideoSecondsWithFfmpeg(buffer: Buffer): Promise<number | null> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'video-seconds-'));
  const file = path.join(dir, 'input');
  try {
    await fs.promises.writeFile(file, buffer);
    // sem arquivo de saída o ffmpeg sempre termina em erro; a duração vem no texto que ele imprime
    const report = await new Promise<string>((resolve) => {
      execFile(
        ffmpegInstaller.path,
        ['-hide_banner', '-protocol_whitelist', 'file', '-i', file],
        { timeout: FFMPEG_READ_TIMEOUT_MS },
        (_error, _stdout, stderr) => resolve(String(stderr ?? '')),
      );
    });
    const match = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(report);
    if (!match) return null;
    const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    return seconds > 0 ? Math.ceil(seconds) : null;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

/**
 * Parses the duration (in whole seconds) of an MP4 or QuickTime video buffer
 * by reading the moov/mvhd box — no external dependencies required.
 *
 * Throws if the container is not MP4/MOV or if the mvhd box cannot be found.
 */
export function getVideoDurationSeconds(buffer: Buffer): number {
  let offset = 0;

  while (offset + 8 <= buffer.length) {
    const boxSize = buffer.readUInt32BE(offset);
    const boxType = buffer.toString('ascii', offset + 4, offset + 8);

    if (boxSize < 8) break;

    if (boxType === 'moov') {
      const duration = parseMvhd(buffer, offset + 8, offset + boxSize);
      if (duration !== null) return Math.ceil(duration);
    }

    offset += boxSize;
  }

  throw new Error(
    'Não foi possível determinar a duração do vídeo. Use o formato MP4 ou MOV.',
  );
}

function parseMvhd(
  buffer: Buffer,
  moovStart: number,
  moovEnd: number,
): number | null {
  let offset = moovStart;

  while (offset + 8 <= moovEnd) {
    const boxSize = buffer.readUInt32BE(offset);
    const boxType = buffer.toString('ascii', offset + 4, offset + 8);

    if (boxSize < 8) break;

    if (boxType === 'mvhd') {
      const version = buffer.readUInt8(offset + 8);

      if (version === 1) {
        // 64-bit timestamps
        const timescale = buffer.readUInt32BE(offset + 28);
        const durationHi = buffer.readUInt32BE(offset + 32);
        const durationLo = buffer.readUInt32BE(offset + 36);
        const duration = durationHi * 0x100000000 + durationLo;
        return timescale > 0 ? duration / timescale : null;
      } else {
        // 32-bit timestamps
        const timescale = buffer.readUInt32BE(offset + 20);
        const duration = buffer.readUInt32BE(offset + 24);
        return timescale > 0 ? duration / timescale : null;
      }
    }

    offset += boxSize;
  }

  return null;
}
