import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { prepareBilledVideo } from '../utils/billed-video.util';
import { getVideoDurationSeconds } from '../utils/video-duration.util';

const run = promisify(execFile);
let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billed-spec-'));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

async function clip(name: string, seconds: number, options: string[] = ['-g', '24']): Promise<string> {
  const file = path.join(dir, name);
  await run(ffmpegInstaller.path, [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `testsrc=size=160x284:rate=24:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=duration=${seconds}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-c:a', 'aac', ...options, file,
  ]);
  return file;
}

/** reescreve a duração do cabeçalho do filme, sem tocar no conteúdo */
function declareSeconds(source: Buffer, seconds: number): Buffer {
  const copy = Buffer.from(source);
  const box = copy.indexOf('mvhd');
  copy.writeUInt32BE(Math.round(seconds * copy.readUInt32BE(box + 16)), box + 20);
  return copy;
}

/** lista de edição: só `seconds` segundos a partir de `start` aparecem ao tocar; o resto continua no arquivo */
function showOnly(source: Buffer, start: number, seconds: number): Buffer {
  const copy = declareSeconds(source, seconds);
  const movieTimescale = copy.readUInt32BE(copy.indexOf('mvhd') + 16);
  for (let box = copy.indexOf('elst'); box !== -1; box = copy.indexOf('elst', box + 4)) {
    const mediaTimescale = copy.readUInt32BE(copy.indexOf('mdhd', box) + 16);
    copy.writeUInt32BE(Math.round(seconds * movieTimescale), box + 12);
    copy.writeUInt32BE(copy.readUInt32BE(box + 16) + Math.round(start * mediaTimescale), box + 16);
  }
  return copy;
}

describe('prepareBilledVideo', () => {
  it('vídeo comum: mesmo arquivo e mesmo preço de antes', async () => {
    for (const [name, seconds] of [['a.mp4', 4], ['b.mov', 7.3], ['c.mp4', 12]] as const) {
      const file = fs.readFileSync(await clip(name, seconds));
      const result = await prepareBilledVideo(file, name.split('.')[1], 30);
      expect(result).toMatchObject({ seconds: getVideoDurationSeconds(file), rewritten: false });
      expect(result!.buffer).toBe(file);
    }
  }, 60_000);

  it('cabeçalho menor que o conteúdo: conta o conteúdo', async () => {
    const file = declareSeconds(fs.readFileSync(await clip('d.mp4', 20)), 3);
    expect(getVideoDurationSeconds(file)).toBe(3);
    const result = await prepareBilledVideo(file, 'mp4', 30);
    expect(result!.seconds).toBeGreaterThanOrEqual(20);
    expect(result!.seconds).toBeLessThanOrEqual(21);
    expect(getVideoDurationSeconds(result!.buffer)).toBeGreaterThanOrEqual(20);
  }, 60_000);

  it('acima do teto: corta e conta o teto, mesmo com o cabeçalho menor', async () => {
    const source = fs.readFileSync(await clip('e.mp4', 20));
    for (const file of [source, declareSeconds(source, 3)]) {
      const result = await prepareBilledVideo(file, 'mp4', 15);
      expect(result).toMatchObject({ seconds: 15, rewritten: true });
      expect(getVideoDurationSeconds(result!.buffer)).toBeLessThanOrEqual(15);
    }
  }, 60_000);

  it('corte de celular com poucos quadros escondidos: preço do que aparece', async () => {
    const source = await clip('f.mp4', 12);
    const cut = path.join(dir, 'f-cut.mp4');
    await run(ffmpegInstaller.path, ['-y', '-loglevel', 'error', '-ss', '5.5', '-i', source, '-c', 'copy', cut]);
    const file = fs.readFileSync(cut);
    await expect(prepareBilledVideo(file, 'mp4', 30)).resolves.toMatchObject({ seconds: getVideoDurationSeconds(file), rewritten: false });
  }, 60_000);

  it('conteúdo escondido depois do corte: o provedor recebe só o que aparece', async () => {
    const file = showOnly(fs.readFileSync(await clip('g.mp4', 20)), 0, 3);
    const result = await prepareBilledVideo(file, 'mp4', 30);
    expect(result).toMatchObject({ seconds: 3, rewritten: true });
    expect(result!.buffer.length).toBeLessThan(file.length / 3);
  }, 60_000);

  it('vídeo aparado com B-frames: preço e imagem só do trecho que aparece', async () => {
    for (const [name, start, gop] of [['k.mp4', 0, 30], ['l.mp4', 5, 30], ['m.mp4', 5, 120]] as const) {
      const source = await clip(name, 20, ['-preset', 'veryfast', '-bf', '3', '-g', String(gop), '-sc_threshold', '0']);
      const result = await prepareBilledVideo(showOnly(fs.readFileSync(source), start, 8), 'mp4', 30);
      expect(result!.seconds).toBe(8);
      expect(getVideoDurationSeconds(result!.buffer)).toBeLessThanOrEqual(10);
    }
  }, 120_000);

  it('corte sem reencodar longe do quadro-chave: aceita, com o preço do cabeçalho', async () => {
    const source = await clip('n.mp4', 20, ['-preset', 'veryfast', '-g', '250', '-keyint_min', '250', '-sc_threshold', '0']);
    const file = showOnly(fs.readFileSync(source), 6, 6);
    const result = await prepareBilledVideo(file, 'mp4', 30);
    expect(result).toMatchObject({ seconds: 6, rewritten: true });
    expect(getVideoDurationSeconds(result!.buffer)).toBeLessThanOrEqual(7);
  }, 60_000);

  it('som mais longo que o vídeo e que o cabeçalho: corta o excesso', async () => {
    const file = path.join(dir, 'o.mp4');
    await run(ffmpegInstaller.path, [
      '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x284:rate=24:duration=3',
      '-f', 'lavfi', '-i', 'sine=duration=4.9', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file,
    ]);
    const result = await prepareBilledVideo(declareSeconds(fs.readFileSync(file), 3), 'mp4', 30);
    expect(result).toMatchObject({ seconds: 3, rewritten: true });
    expect(getVideoDurationSeconds(result!.buffer)).toBeLessThanOrEqual(4);
  }, 30_000);

  it('MKV e MP4 fragmentado continuam aceitos', async () => {
    const mkv = fs.readFileSync(await clip('h.mkv', 3));
    expect((await prepareBilledVideo(mkv, 'mkv', 30))!.rewritten).toBe(false);
    const fragmented = fs.readFileSync(await clip('i.mp4', 6, ['-g', '24', '-movflags', 'frag_keyframe+empty_moov+default_base_moof']));
    const result = await prepareBilledVideo(fragmented, 'mp4', 30);
    expect(result!.seconds).toBeGreaterThanOrEqual(6);
    expect(result!.seconds).toBeLessThanOrEqual(7);
  }, 60_000);

  it('arquivo que não é vídeo ou lista de reprodução: null', async () => {
    await expect(prepareBilledVideo(Buffer.from('lixo'), 'mp4')).resolves.toBeNull();
    const target = (await clip('j.mp4', 4)).replace(/\\/g, '/');
    const playlist = Buffer.from(`#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\n${target}\n#EXT-X-ENDLIST\n`);
    await expect(prepareBilledVideo(playlist, 'mp4')).resolves.toBeNull();
  }, 60_000);
});
