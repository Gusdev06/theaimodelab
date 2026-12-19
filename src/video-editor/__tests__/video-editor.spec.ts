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
