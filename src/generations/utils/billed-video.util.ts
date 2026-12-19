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
/** sem teto do modelo, até onde vale decodificar para medir */
const MAX_DECODED_SECONDS = 61;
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
    const copied = await measureContentSeconds(input);
    const whole = await measureContentSeconds(input, { ignoreEditList: true });
    if (copied === null || whole === null) return null;

    let full = declared;
    if (copied > declared + CONTENT_TOLERANCE_SECONDS) {
      // em vídeo aparado a leitura sem decodificar passa do corte até o quadro-chave seguinte: só o decodificado diz o que aparece
      const visible = await measureContentSeconds(input, { decodeUpTo: Math.min(maxSeconds, MAX_DECODED_SECONDS) + 1 });
      if (visible === null) return null;
      if (visible > declared + CONTENT_TOLERANCE_SECONDS) full = Math.ceil(visible);
    }
    const seconds = Math.min(full, maxSeconds);
    // sobra depois do fim (não os quadros escondidos antes do corte): tolera menos antes de regravar
    const allowedExtra = copied > declared + CONTENT_TOLERANCE_SECONDS ? 1 : HIDDEN_TOLERANCE_SECONDS;
    const matches = full === declared && full <= maxSeconds && whole <= seconds + allowedExtra;
    if (matches) return { buffer, seconds, rewritten: false };

    const limit = full > maxSeconds ? maxSeconds - TRIM_MARGIN_SECONDS : seconds;
    const rewriteWith = async (codecArgs: string[]): Promise<boolean> => {
      const { ok } = await runFfmpeg([
        ...inputArgs(input, false),
        '-map', '0:v:0', '-map', '0:a:0?', '-t', String(limit), ...codecArgs, '-movflags', '+faststart', '-y', output,
      ]);
      return ok && (await fitsBilledSeconds(output, seconds));
    };
    // a cópia é instantânea, mas só corta em quadro-chave; quando sobra conteúdo, reencoda o trecho
    const rewritten = (await rewriteWith(['-c', 'copy'])) || (ext !== 'webm' && (await rewriteWith(REENCODE_ARGS)));
    return rewritten ? { buffer: await fs.promises.readFile(output), seconds, rewritten: true } : null;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

const REENCODE_ARGS = [
  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-threads', '2', '-c:a', 'aac',
];

async function fitsBilledSeconds(file: string, seconds: number): Promise<boolean> {
  const shown = await measureContentSeconds(file);
  const whole = await measureContentSeconds(file, { ignoreEditList: true });
  const declared = await readVideoSeconds(await fs.promises.readFile(file));
  return (
    shown !== null && whole !== null && declared !== null &&
    declared <= seconds + HIDDEN_TOLERANCE_SECONDS && shown <= seconds + CONTENT_TOLERANCE_SECONDS && whole <= seconds + HIDDEN_TOLERANCE_SECONDS
  );
}

function inputArgs(file: string, ignoreEditList: boolean): string[] {
  return [
    '-hide_banner', '-nostdin', '-protocol_whitelist', 'file', '-format_whitelist', INPUT_FORMATS,
    ...(ignoreEditList ? ['-ignore_editlist', '1'] : []),
    '-i', file,
  ];
}

/**
 * Último instante do conteúdo. Padrão: lê todos os pacotes sem decodificar. `decodeUpTo`: decodifica o vídeo até esse
 * segundo, exato mas mais caro.
 */
async function measureContentSeconds(
  file: string,
  { ignoreEditList = false, decodeUpTo }: { ignoreEditList?: boolean; decodeUpTo?: number } = {},
): Promise<number | null> {
  const args = (withEditListOption: boolean) => [
    ...inputArgs(file, withEditListOption),
    ...(decodeUpTo
      ? ['-map', '0:v:0', '-t', String(decodeUpTo), '-threads', '2']
      : ['-map', '0:v', '-map', '0:a?', '-c', 'copy']),
    '-f', 'null', '-',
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
