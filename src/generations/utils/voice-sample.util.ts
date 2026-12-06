import * as ffmpeg from 'fluent-ffmpeg';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

const SAMPLE_RATE = 24_000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2; // mono, 16 bits

/**
 * Converte a amostra de voz que a cliente subiu (m4a do celular, mp3, wav, ogg, webm) em WAV mono 24 kHz cortado em
 * `maxSeconds`: é o formato que a kie aceita em `reference_audio_urls` (wav ou mp3, 1 a 15 s). Devolve também a
 * duração real lida do WAV gerado, para recusar amostra curta antes de cobrar. Lança erro se o ffmpeg não ler o arquivo.
 */
export async function normalizeVoiceSample(
  buffer: Buffer,
  maxSeconds: number,
): Promise<{ wav: Buffer; seconds: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `voice-${randomUUID()}-`));
  const input = path.join(dir, 'in.bin');
  const output = path.join(dir, 'out.wav');
  try {
    fs.writeFileSync(input, buffer);
    await new Promise<void>((resolve, reject) => {
      ffmpeg(input)
        .noVideo()
        .audioChannels(1)
        .audioFrequency(SAMPLE_RATE)
        .audioCodec('pcm_s16le')
        .outputOptions(['-t', String(maxSeconds), '-map_metadata', '-1', '-fflags', '+bitexact'])
        .format('wav')
        .output(output)
        .on('end', () => resolve())
        .on('error', reject)
        .run();
    });
    const wav = fs.readFileSync(output);
    return { wav, seconds: wavDataBytes(wav) / BYTES_PER_SECOND };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Tamanho do bloco `data` do WAV (o cabeçalho pode ter blocos extras antes dele). */
function wavDataBytes(wav: Buffer): number {
  let offset = 12;
  while (offset + 8 <= wav.length) {
    const chunkId = wav.toString('ascii', offset, offset + 4);
    const chunkSize = wav.readUInt32LE(offset + 4);
    if (chunkId === 'data') return Math.min(chunkSize, wav.length - offset - 8);
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  return 0;
}
