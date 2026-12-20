import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';

const FFMPEG_TIMEOUT_MS = 30_000;

/** Segundos que o áudio toca de verdade (decodificado). null = arquivo ilegível. */
export async function measureAudioSeconds(audio: Buffer): Promise<number | null> {
  const file = path.join(os.tmpdir(), `audio-${randomUUID()}`);
  try {
    await fs.promises.writeFile(file, audio);
    const report = await new Promise<string | null>((resolve) => {
      execFile(
        ffmpegInstaller.path,
        ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file', '-i', file, '-map', '0:a:0', '-f', 'null', '-'],
        { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
        (error, _stdout, stderr) => resolve(error ? null : String(stderr ?? '')),
      );
    });
    const last = [...(report ?? '').matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g)].pop();
    return last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) : null;
  } finally {
    await fs.promises.rm(file, { force: true });
  }
}
