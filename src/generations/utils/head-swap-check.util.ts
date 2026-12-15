import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';

/**
 * Confere a saída da troca "só o rosto" (head-swap) contra o vídeo de origem, sem olhar o conteúdo: só números de
 * quadros em cinza. Pega os 2 defeitos vistos na bancada 18+ de 14/12/2026:
 *  - `pasted`: o rosto da foto colado como um retângulo (4 bordas retas novas que a origem não tinha). Acontece quando a
 *    cabeça do vídeo não é de pessoa real (cena desenhada/3D). Molde C058: linha vertical 0,113 e horizontal 0,167
 *    (mediana) contra no máximo 0,058 e 0,068 nas 7 trocas boas medidas (6 SFW + 1 molde 18+);
 *  - `unchanged`: quase nada mudou (o rosto não foi achado). Molde C073: 1,2% da imagem mudou contra 6,4% a 11,7% nas boas
 *    (o braço só face-swap da bancada SFW, que deixou a pessoa original, deu 0% e 0,03%).
 * Quem chama trata os 2 como recusa: segue na troca de pessoa da kie, sem cobrar de novo.
 */

const FRAME_WIDTH = 288;
const FRAME_HEIGHT = 512;
const FRAME_BYTES = FRAME_WIDTH * FRAME_HEIGHT;
const SAMPLE_FPS = 2;
const MAX_SECONDS = 15;
const MAX_FRAMES = SAMPLE_FPS * MAX_SECONDS + 2;
const SAMPLED_PAIRS = 12;
const MIN_PAIRS = 4;
const FFMPEG_TIMEOUT_MS = 90_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_VIDEO_BYTES = 200 * 1024 * 1024;

const EDGE_THRESHOLD = 40;
const CHANGE_THRESHOLD = 28;
export const PASTED_VERTICAL_MIN = 0.08;
export const PASTED_HORIZONTAL_MIN = 0.11;
export const UNCHANGED_MAX = 0.02;

export type HeadSwapVerdict = 'ok' | 'pasted' | 'unchanged';

export interface FramePairMetrics {
  /** maior linha vertical reta nova, em fração da altura */
  vertical: number;
  /** maior linha horizontal reta nova, em fração da largura */
  horizontal: number;
  /** fração da imagem que mudou */
  changed: number;
}

export interface HeadSwapCheck {
  verdict: HeadSwapVerdict;
  pairs: number;
  vertical: number | null;
  horizontal: number | null;
  changed: number | null;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Bordas retas novas: gradiente forte na saída onde a origem não tinha (tolera 1 px de deslocamento). */
function newStraightLines(source: Uint8Array, output: Uint8Array): { vertical: number; horizontal: number } {
  const width = FRAME_WIDTH;
  const height = FRAME_HEIGHT;
  const size = width * height;
  const sourceGradX = new Uint8Array(size);
  const sourceGradY = new Uint8Array(size);
  const outputGradX = new Uint8Array(size);
  const outputGradY = new Uint8Array(size);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const index = row + x;
      if (x + 1 < width) {
        sourceGradX[index] = Math.abs(source[index + 1] - source[index]);
        outputGradX[index] = Math.abs(output[index + 1] - output[index]);
      }
      if (y + 1 < height) {
        sourceGradY[index] = Math.abs(source[index + width] - source[index]);
        outputGradY[index] = Math.abs(output[index + width] - output[index]);
      }
    }
  }
  const half = EDGE_THRESHOLD / 2;
  const newVertical = new Uint8Array(size);
  const newHorizontal = new Uint8Array(size);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const index = row + x;
      if (outputGradX[index] > EDGE_THRESHOLD) {
        const left = x > 0 ? sourceGradX[index - 1] : 0;
        const right = x + 1 < width ? sourceGradX[index + 1] : 0;
        if (Math.max(left, sourceGradX[index], right) < half) newVertical[index] = 1;
      }
      if (outputGradY[index] > EDGE_THRESHOLD) {
        const up = y > 0 ? sourceGradY[index - width] : 0;
        const down = y + 1 < height ? sourceGradY[index + width] : 0;
        if (Math.max(up, sourceGradY[index], down) < half) newHorizontal[index] = 1;
      }
    }
  }
  // maior sequência contínua; a linha pode oscilar entre 2 colunas (ou linhas) vizinhas por causa da compressão
  let vertical = 0;
  for (let x = 0; x < width; x++) {
    let run = 0;
    for (let y = 0; y < height; y++) {
      const index = y * width + x;
      run = newVertical[index] === 1 || (x > 0 && newVertical[index - 1] === 1) ? run + 1 : 0;
      if (run > vertical) vertical = run;
    }
  }
  let horizontal = 0;
  for (let y = 0; y < height; y++) {
    let run = 0;
    for (let x = 0; x < width; x++) {
      const index = y * width + x;
      run = newHorizontal[index] === 1 || (y > 0 && newHorizontal[index - width] === 1) ? run + 1 : 0;
      if (run > horizontal) horizontal = run;
    }
  }
  return { vertical: vertical / height, horizontal: horizontal / width };
}

/** Metade da resolução (média 2×2) + desfoque 3×3: tira o ruído da compressão antes de comparar. */
function smallBlurred(frame: Uint8Array): Float32Array {
  const width = FRAME_WIDTH / 2;
  const height = FRAME_HEIGHT / 2;
  const small = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const top = 2 * y * FRAME_WIDTH + 2 * x;
      small[y * width + x] =
        (frame[top] + frame[top + 1] + frame[top + FRAME_WIDTH] + frame[top + FRAME_WIDTH + 1]) / 4;
    }
  }
  const blurred = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const yy = Math.min(height - 1, Math.max(0, y + dy));
          const xx = Math.min(width - 1, Math.max(0, x + dx));
          sum += small[yy * width + xx];
        }
      }
      blurred[y * width + x] = sum / 9;
    }
  }
  return blurred;
}

function changedFraction(source: Uint8Array, output: Uint8Array): number {
  const a = smallBlurred(source);
  const b = smallBlurred(output);
  let meanA = 0;
  let meanB = 0;
  for (let index = 0; index < a.length; index++) {
    meanA += a[index];
    meanB += b[index];
  }
  const shift = (meanB - meanA) / a.length; // tira a mudança geral de brilho
  let changed = 0;
  for (let index = 0; index < a.length; index++) {
    if (Math.abs(a[index] - (b[index] - shift)) > CHANGE_THRESHOLD) changed++;
  }
  return changed / a.length;
}

export function measureFramePair(source: Uint8Array, output: Uint8Array): FramePairMetrics {
  if (source.length !== FRAME_BYTES || output.length !== FRAME_BYTES) {
    throw new Error(`quadro com tamanho errado (${source.length} e ${output.length}, esperado ${FRAME_BYTES})`);
  }
  return { ...newStraightLines(source, output), changed: changedFraction(source, output) };
}

/** Até 12 pares espalhados pelo vídeo; pares a menos que 4 = não dá para julgar (fica `ok`). */
export function classifyHeadSwap(sourceFrames: Uint8Array[], outputFrames: Uint8Array[]): HeadSwapCheck {
  const available = Math.min(sourceFrames.length, outputFrames.length);
  if (available < MIN_PAIRS) return { verdict: 'ok', pairs: available, vertical: null, horizontal: null, changed: null };
  const count = Math.min(SAMPLED_PAIRS, available);
  const metrics: FramePairMetrics[] = [];
  for (let sample = 0; sample < count; sample++) {
    const index = Math.min(available - 1, Math.floor(((sample + 0.5) * available) / count));
    metrics.push(measureFramePair(sourceFrames[index], outputFrames[index]));
  }
  const vertical = median(metrics.map((metric) => metric.vertical));
  const horizontal = median(metrics.map((metric) => metric.horizontal));
  const changed = median(metrics.map((metric) => metric.changed));
  let verdict: HeadSwapVerdict = 'ok';
  if (vertical >= PASTED_VERTICAL_MIN && horizontal >= PASTED_HORIZONTAL_MIN) verdict = 'pasted';
  else if (changed < UNCHANGED_MAX) verdict = 'unchanged';
  return { verdict, pairs: count, vertical, horizontal, changed };
}

async function downloadToFile(url: string, file: string): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`download ${response.status}`);
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > MAX_VIDEO_BYTES) throw new Error(`vídeo grande demais (${declared} bytes)`);
  if (!response.body) throw new Error('download sem corpo');
  // lê em pedaços com teto: sem content-length, o vídeo inteiro não entra na memória antes da conta
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_VIDEO_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`vídeo grande demais (mais de ${MAX_VIDEO_BYTES} bytes)`);
    }
    chunks.push(Buffer.from(value));
  }
  await fs.promises.writeFile(file, Buffer.concat(chunks));
}

/** Quadros em cinza, 2 por segundo, nos primeiros 15 s. */
function grayFrames(file: string): Promise<Uint8Array[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      ffmpegInstaller.path,
      [
        '-v', 'error', '-protocol_whitelist', 'file', '-t', String(MAX_SECONDS), '-i', file,
        '-vf', `fps=${SAMPLE_FPS},scale=${FRAME_WIDTH}:${FRAME_HEIGHT},format=gray`,
        '-frames:v', String(MAX_FRAMES), '-f', 'rawvideo', 'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const chunks: Buffer[] = [];
    let received = 0;
    let errorText = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), FFMPEG_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      received += chunk.length;
      if (received <= FRAME_BYTES * MAX_FRAMES) chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (errorText.length < 500) errorText += chunk.toString();
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`ffmpeg saiu com ${code}: ${errorText.trim().slice(0, 200)}`));
      const all = Buffer.concat(chunks);
      const frames: Uint8Array[] = [];
      for (let offset = 0; offset + FRAME_BYTES <= all.length; offset += FRAME_BYTES) {
        frames.push(new Uint8Array(all.subarray(offset, offset + FRAME_BYTES)));
      }
      resolve(frames);
    });
  });
}

/** Lê arquivos locais (bancada e teste). */
export async function inspectHeadSwapFiles(sourceFile: string, outputFile: string): Promise<HeadSwapCheck> {
  const [sourceFrames, outputFrames] = await Promise.all([grayFrames(sourceFile), grayFrames(outputFile)]);
  return classifyHeadSwap(sourceFrames, outputFrames);
}

/** Baixa origem e saída para uma pasta temporária, mede e apaga. Erro aqui = quem chama entrega (não trava a troca). */
export async function inspectHeadSwapOutput(sourceUrl: string, outputUrl: string): Promise<HeadSwapCheck> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'head-swap-check-'));
  try {
    const sourceFile = path.join(dir, 'source.mp4');
    const outputFile = path.join(dir, 'output.mp4');
    await Promise.all([downloadToFile(sourceUrl, sourceFile), downloadToFile(outputUrl, outputFile)]);
    return await inspectHeadSwapFiles(sourceFile, outputFile);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}
