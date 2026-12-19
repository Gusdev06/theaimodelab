import { execFile } from 'child_process';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { readVideoSeconds } from './video-duration.util';

const FFMPEG_TIMEOUT_MS = 60_000;
/** contêineres aceitos; lista de reprodução e afins nunca chegam ao ffmpeg */
const INPUT_FORMATS = 'mov,matroska,avi,mpegts';
/** diferença normal entre a duração do cabeçalho e o último quadro */
const CONTENT_TOLERANCE_SECONDS = 0.5;
/** vídeo cortado no celular guarda alguns quadros antes do corte, que não aparecem ao tocar */
const HIDDEN_TOLERANCE_SECONDS = 2;
/** o corte sem reencodar pode passar alguns ms do pedido */
const TRIM_MARGIN_SECONDS = 0.5;

export interface BilledVideo {
  /** o arquivo que vai ao provedor: o original ou, quando precisou, regravado só com os segundos cobrados */
  buffer: Buffer;
  /** segundos inteiros que entram no preço */
  seconds: number;
  rewritten: boolean;
}

/**
 * Deixa o arquivo enviado ao provedor com os mesmos segundos que entram no preço. A duração informada no cabeçalho
 * continua valendo como mínimo; quando o conteúdo é mais longo, vale o conteúdo. Passou de `maxSeconds`: corta.
 *
 * null = arquivo ilegível ou que não dá para deixar com a duração certa: quem chama devolve 400 antes de cobrar.
 */
export async function prepareBilledVideo(
  buffer: Buffer,
  ext: string,
  maxSeconds = Number.POSITIVE_INFINITY,
): Promise<BilledVideo | null> {
  const declared = await readVideoSeconds(buffer);
  if (!declared) return null;

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `billed-${randomUUID()}-`));
  const input = path.join(dir, `in.${ext}`);
  const output = path.join(dir, `out.${ext}`);
  try {
    await fs.promises.writeFile(input, buffer);
    const visible = await measureContentSeconds(input, false);
    const whole = await measureContentSeconds(input, true);
    if (visible === null || whole === null) return null;

    const full = visible > declared + CONTENT_TOLERANCE_SECONDS ? Math.ceil(visible) : declared;
    const seconds = Math.min(full, maxSeconds);
    const matches = full === declared && full <= maxSeconds && whole <= seconds + HIDDEN_TOLERANCE_SECONDS;
    if (matches) return { buffer, seconds, rewritten: false };

    const limit = full > maxSeconds ? maxSeconds - TRIM_MARGIN_SECONDS : seconds;
    const rewrite = await runFfmpeg([
      ...inputArgs(input, false),
      '-t', String(limit), '-c', 'copy', '-movflags', '+faststart', '-y', output,
    ]);
    if (!rewrite.ok) return null;
    const sent = await measureContentSeconds(output, true);
    if (sent === null || sent > seconds + HIDDEN_TOLERANCE_SECONDS) return null;
    return { buffer: await fs.promises.readFile(output), seconds, rewritten: true };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

function inputArgs(file: string, ignoreEditList: boolean): string[] {
  return [
    '-hide_banner', '-nostdin', '-protocol_whitelist', 'file', '-format_whitelist', INPUT_FORMATS,
    ...(ignoreEditList ? ['-ignore_editlist', '1'] : []),
    '-i', file,
  ];
}

/** Último instante do conteúdo, lendo todos os pacotes sem decodificar. */
async function measureContentSeconds(file: string, ignoreEditList: boolean): Promise<number | null> {
  const args = (withEditListOption: boolean) => [
    ...inputArgs(file, withEditListOption),
    '-map', '0:v', '-map', '0:a?', '-c', 'copy', '-f', 'null', '-',
  ];
  let run = await runFfmpeg(args(ignoreEditList));
  // a opção só existe no leitor de MP4/MOV
  if (!run.ok && ignoreEditList && /ignore_editlist/.test(run.report)) run = await runFfmpeg(args(false));
  if (!run.ok) return null;
  const times = [...run.report.matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g)];
  const last = times[times.length - 1];
  return last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) : null;
}

function runFfmpeg(args: string[]): Promise<{ ok: boolean; report: string }> {
  return new Promise((resolve) => {
    execFile(
      ffmpegInstaller.path,
      args,
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 },
      (error, _stdout, stderr) => resolve({ ok: !error, report: String(stderr ?? '') }),
    );
  });
}
