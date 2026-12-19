import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { downloadClip, parseClipSource } from '../clip-source';
import { FfmpegService } from '../ffmpeg.service';
import { VideoEditorService } from '../video-editor.service';

const run = promisify(execFile);
const HOST = 'https://qhyzgjzaboajsyzoghtk.storage.supabase.co';
const originalFetch = global.fetch;
let dir: string;
let clipBytes: Buffer;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'editor-spec-'));
  const file = path.join(dir, 'source.mp4');
  await run(ffmpegInstaller.path, [
    '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x284:rate=24:duration=4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-g', '24', file,
  ]);
  clipBytes = fs.readFileSync(file);
}, 60_000);
afterEach(() => {
  global.fetch = originalFetch;
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('origem do clipe', () => {
  it('aceita só mídia da plataforma em https', () => {
    expect(parseClipSource(`${HOST}/storage/v1/object/public/files/a.mp4`)).not.toBeNull();
    expect(parseClipSource('https://cdn.geraew.com.br/a.mp4')).not.toBeNull();
    for (const url of [
      'https://example.com/a.mp4',
      'http://127.0.0.1/a.mp4',
      'https://169.254.169.254/latest',
      'http://cdn.geraew.com.br/a.mp4',
      'https://cdn.geraew.com.br:8443/a.mp4',
      'https://user:pass@cdn.geraew.com.br/a.mp4',
      'https://cdn.geraew.com.br.example.com/a.mp4',
      'file:///etc/hosts',
      'lixo',
    ]) expect(parseClipSource(url)).toBeNull();
  });

  it('redirecionamento para fora da plataforma é recusado sem ser buscado', async () => {
    const fetchMock = jest.fn(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/x' } }));
    global.fetch = fetchMock as never;
    await expect(downloadClip(`${HOST}/a.mp4`, path.join(dir, 'r.mp4'), 1000)).rejects.toThrow('not allowed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('para no teto de bytes, com ou sem tamanho informado', async () => {
    global.fetch = jest.fn(async () => new Response(new Uint8Array(5000))) as never;
    await expect(downloadClip(`${HOST}/a.mp4`, path.join(dir, 'g.mp4'), 1000)).rejects.toThrow('too large');
    global.fetch = jest.fn(async () => new Response(new Uint8Array(10), { headers: { 'content-length': '5000' } })) as never;
    await expect(downloadClip(`${HOST}/a.mp4`, path.join(dir, 'g.mp4'), 1000)).rejects.toThrow('too large');
    global.fetch = jest.fn(async () => new Response(new Uint8Array(900))) as never;
    await expect(downloadClip(`${HOST}/a.mp4`, path.join(dir, 'g.mp4'), 1000)).resolves.toBe(900);
  });
});

describe('FfmpegService', () => {
  it('lê a duração sem ffprobe e recusa lista de arquivos disfarçada de vídeo', async () => {
    const service = new FfmpegService();
    await expect(service.getVideoDuration(path.join(dir, 'source.mp4'))).resolves.toBe(4000);
    const list = path.join(dir, 'list.mp4');
    fs.writeFileSync(list, "ffconcat version 1.0\nfile 'source.mp4'\n");
    await expect(service.getVideoDuration(list)).rejects.toThrow('unreadable');
  }, 30_000);
});

describe('montagem', () => {
  const service = new FfmpegService();
  const make = async (name: string, options: string[], seconds = 5, size = '160x284') => {
    const file = path.join(dir, name);
    await run(ffmpegInstaller.path, [
      '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=size=${size}:rate=24:duration=${seconds}`,
      '-f', 'lavfi', '-i', `sine=duration=${seconds}`, '-pix_fmt', 'yuv420p', ...options, file,
    ]);
    return file;
  };
  /** quadros que decodificam de verdade, e se sobrou trilha de som */
  const inspect = async (file: string) => {
    const { stderr } = await run(ffmpegInstaller.path, ['-hide_banner', '-i', file, '-f', 'null', '-']);
    const frames = [...stderr.matchAll(/frame=\s*(\d+)/g)].at(-1);
    return { frames: Number(frames?.[1]), hasAudio: /Stream #0:\d.*Audio:/.test(stderr), errors: /error|non-existing/i.test(stderr) };
  };
  const H264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac'];

  it('corta o começo no ponto pedido, mesmo com um quadro-chave só', async () => {
    const source = await make('gop.mp4', [...H264, '-g', '250']);
    const out = path.join(dir, 'cut.mp4');
    await service.trimAndConcat([{ filePath: source, startMs: 2000, endMs: 4000 }], out);
    const result = await inspect(out);
    expect(result.frames).toBeGreaterThanOrEqual(47);
    expect(result.frames).toBeLessThanOrEqual(49);
    const duration = await service.getVideoDuration(out);
    expect(Math.abs(duration - 2000)).toBeLessThanOrEqual(100);
  }, 60_000);

  it('junta clipes de formato, tamanho e som diferentes sem perder quadro nem som', async () => {
    const files = [
      await make('mute.mp4', ['-c:v', 'libx264', '-preset', 'veryfast', '-an']),
      await make('hevc.mp4', ['-c:v', 'libx265', '-preset', 'ultrafast', '-c:a', 'aac', '-ar', '44100'], 5, '284x160'),
      await make('vp9.webm', ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-c:a', 'libopus']),
    ];
    const out = path.join(dir, 'mixed.mp4');
    await service.trimAndConcat(files.map((filePath) => ({ filePath, startMs: 0 })), out);
    const result = await inspect(out);
    expect(result).toMatchObject({ hasAudio: true, errors: false });
    expect(Math.abs(result.frames - 360)).toBeLessThanOrEqual(3);
    expect(Math.abs((await service.getVideoDuration(out)) - 15_000)).toBeLessThanOrEqual(250);
  }, 120_000);

  it('clipes iguais sem corte: todos os quadros, na duração certa', async () => {
    const source = await make('same.mp4', H264);
    const out = path.join(dir, 'same-out.mp4');
    await service.trimAndConcat([{ filePath: source, startMs: 0 }, { filePath: source, startMs: 0, endMs: 5000 }], out);
    expect((await inspect(out)).frames).toBe(240);
  }, 60_000);

  it('WebM inteiro sozinho vira MP4; MP4 inteiro sozinho não é reencodado', async () => {
    const vp8 = await make('alone.webm', ['-c:v', 'libvpx', '-deadline', 'realtime', '-c:a', 'libvorbis']);
    const out = path.join(dir, 'alone.mp4');
    await service.trimAndConcat([{ filePath: vp8, startMs: 0 }], out);
    expect(Math.abs((await inspect(out)).frames - 120)).toBeLessThanOrEqual(1);

    const mp4 = await make('whole.mp4', H264);
    await service.trimAndConcat([{ filePath: mp4, startMs: 0, endMs: 5000 }], out);
    expect(Math.abs(fs.statSync(out).size - fs.statSync(mp4).size)).toBeLessThan(2000);
  }, 60_000);

  it('mesmo tamanho e fps, base de tempo e codificador diferentes: duração e quadros certos', async () => {
    const a = await make('tb-a.mp4', H264);
    const b = await make('tb-b.mp4', ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-video_track_timescale', '90000']);
    const out = path.join(dir, 'tb.mp4');
    await service.trimAndConcat([{ filePath: a, startMs: 0 }, { filePath: b, startMs: 0 }], out);
    expect(await inspect(out)).toEqual({ frames: 240, hasAudio: true, errors: false });
    expect(Math.abs((await service.getVideoDuration(out)) - 10_000)).toBeLessThanOrEqual(200);
  }, 60_000);

  it('texto gravado no arquivo não passa por ficha do vídeo', async () => {
    const fake = 'Duration: 99:00:00.00\n  Duration: 99:00:00.00\n    Stream #0:0: Video: h264, 12000x12000, 24 fps';
    const source = await make('comment.mp4', [...H264, '-metadata', `comment=${fake}`, '-metadata', `title=${fake}`]);
    await expect(service.getVideoDuration(source)).resolves.toBeLessThan(5200);
    const out = path.join(dir, 'comment-out.mp4');
    await service.trimAndConcat([{ filePath: source, startMs: 1000, endMs: 3000 }], out);
    expect(Math.abs((await inspect(out)).frames - 48)).toBeLessThanOrEqual(1);
  }, 60_000);

  it('limites: saída em Full HD, vídeo acima de 4K e montagem acima de 5 minutos recusados', async () => {
    const large = await make('large.mp4', ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac'], 1, '3840x2160');
    const out = path.join(dir, 'large-out.mp4');
    await service.trimAndConcat([{ filePath: large, startMs: 500 }], out);
    const { stderr } = await run(ffmpegInstaller.path, ['-hide_banner', '-i', out, '-f', 'null', '-']);
    expect(stderr).toContain('1920x1080');

    const huge = await make('huge.mp4', ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac'], 1, '5120x160');
    await expect(service.trimAndConcat([{ filePath: huge, startMs: 0 }], out)).rejects.toThrow('4K');

    const long = await make('long.mp4', ['-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac'], 160);
    await expect(service.trimAndConcat([{ filePath: long, startMs: 0 }, { filePath: long, startMs: 0 }], out)).rejects.toThrow('5 minutos');
  }, 120_000);

  it('corte depois do fim do clipe: erro, não o clipe inteiro', async () => {
    const source = await make('short.mp4', H264);
    await expect(
      service.trimAndConcat([{ filePath: source, startMs: 6000, endMs: 8000 }], path.join(dir, 'x.mp4')),
    ).rejects.toThrow('fora do video');
  }, 30_000);
});

describe('VideoEditorService', () => {
  function harness(clips: Array<Record<string, unknown>>, ownedClips = clips.length) {
    let finish!: (data: any) => void;
    const finished = new Promise<any>((resolve) => (finish = resolve));
    const project = { id: 'p-1', userId: 'u-1', name: 'x', status: 'DRAFT', clips };
    const prisma = {
      videoProject: {
        findUnique: jest.fn(async () => project),
        updateMany: jest.fn(async () => ({ count: 1 })),
        update: jest.fn(async ({ data }: any) => finish(data)),
      },
      videoProjectClip: {
        count: jest.fn(async () => ownedClips),
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => ({ id: 'c-1', ...data })),
        update: jest.fn(async () => ({})),
      },
      $transaction: jest.fn(async () => []),
    };
    const uploads = { uploadBuffer: jest.fn(async (_buffer: Buffer) => `${HOST}/out.mp4`) };
    const service = new VideoEditorService(prisma as never, uploads as never, new FfmpegService());
    return { service, prisma, uploads, finished };
  }
  const clip = (id: string, startMs = 0, endMs: number | null = null) => ({
    id, sourceUrl: `${HOST}/${id}.mp4`, order: 0, startMs, endMs, durationMs: 4000,
  });

  it('monta dois clipes, um deles cortado, e termina COMPLETED', async () => {
    global.fetch = jest.fn(async () => new Response(new Uint8Array(clipBytes))) as never;
    const h = harness([clip('a'), clip('b', 0, 2000)]);
    await expect(h.service.render('u-1', 'p-1')).resolves.toMatchObject({ status: 'PROCESSING' });
    await expect(h.service.render('u-1', 'p-1')).rejects.toMatchObject({ status: 429 });
    const result = await h.finished;
    expect(result).toMatchObject({ status: 'COMPLETED', outputUrl: `${HOST}/out.mp4` });
    expect(result.durationMs).toBeGreaterThanOrEqual(5900);
    expect(result.durationMs).toBeLessThanOrEqual(6300);
  }, 60_000);

  it('falha grava mensagem fixa e libera a próxima montagem', async () => {
    global.fetch = jest.fn(async () => new Response('segredo', { status: 418 })) as never;
    const h = harness([clip('a')]);
    await h.service.render('u-1', 'p-1');
    const result = await h.finished;
    expect(result.status).toBe('FAILED');
    expect(result.errorMessage).not.toMatch(/418|segredo/);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(h.service.render('u-1', 'p-1')).resolves.toMatchObject({ status: 'PROCESSING' });
  }, 30_000);

  it('recusa origem de fora ao adicionar e ao montar clipe antigo', async () => {
    const outside = { ...clip('a'), sourceUrl: 'https://example.com/a.mp4' };
    const h = harness([outside]);
    await expect(h.service.addClip('u-1', 'p-1', { sourceUrl: outside.sourceUrl, durationMs: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(h.service.render('u-1', 'p-1')).rejects.toMatchObject({ status: 400 });
    expect(h.prisma.videoProject.updateMany).not.toHaveBeenCalled();
  });

  it('teto de clipes por projeto e de montagens ao mesmo tempo', async () => {
    const full = harness([], 30);
    await expect(full.service.addClip('u-1', 'p-1', { sourceUrl: `${HOST}/a.mp4`, durationMs: 1 })).rejects.toMatchObject({ status: 400 });
    const busy = harness([clip('a')]);
    (busy.service as any).renderingUserIds.add('u-2').add('u-3');
    await expect(busy.service.render('u-1', 'p-1')).rejects.toMatchObject({ status: 429 });
  });

  it('reordenar só mexe em clipe do próprio projeto', async () => {
    const h = harness([clip('a')], 1);
    await expect(h.service.reorderClips('u-1', 'p-1', ['a', 'de-outra'])).rejects.toMatchObject({ status: 404 });
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });
});
