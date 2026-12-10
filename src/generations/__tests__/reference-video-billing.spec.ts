import { BadRequestException } from '@nestjs/common';
import { GenerationType, Resolution } from '@prisma/client';
import * as ffmpeg from 'fluent-ffmpeg';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PlansService } from '../../plans/plans.service';
import { GenerationsService } from '../generations.service';
import { billedReferenceSeconds } from '../reference-video-billing';
import { getVideoDurationSeconds, readVideoSeconds } from '../utils/video-duration.util';

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

const FLAG = 'BILL_REFERENCE_VIDEO_SECONDS';
const originalFlag = process.env[FLAG];
beforeEach(() => {
  delete process.env[FLAG];
});
afterAll(() => {
  if (originalFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = originalFlag;
});

/** vídeo de teste de `seconds` segundos, no contêiner pedido */
async function clip(seconds: number, ext: 'mp4' | 'mkv' | 'webm', options: string[]): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ref-clip-'));
  const out = path.join(dir, `v.${ext}`);
  try {
    await new Promise<void>((resolve, reject) => {
      ffmpeg()
        .input(`testsrc=size=160x284:rate=24:duration=${seconds}`)
        .inputFormat('lavfi')
        .outputOptions(options)
        .output(out)
        .on('end', () => resolve())
        .on('error', reject)
        .run();
    });
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const H264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast'];

describe('segundos de vídeo de referência que entram no preço', () => {
  it('arredonda para cima e respeita o teto de cada modelo', () => {
    expect(billedReferenceSeconds('SEEDANCE_2', 5.2)).toBe(6);
    expect(billedReferenceSeconds('SEEDANCE_2', 22)).toBe(15);
    expect(billedReferenceSeconds('SEEDANCE_2_5', 22)).toBe(22);
    expect(billedReferenceSeconds('SEEDANCE_2_5', 45)).toBe(30);
  });

  it('sem vídeo, número inválido ou modelo fora da regra: nada entra na conta', () => {
    for (const seconds of [0, -3, NaN, Infinity, undefined, null]) expect(billedReferenceSeconds('SEEDANCE_2', seconds)).toBe(0);
    for (const variant of ['GEMINI_OMNI', 'VEO_FAST', 'WAN_ANIMATE', 'WAVESPEED_MINIMAX_H3', '', undefined, null]) expect(billedReferenceSeconds(variant, 10)).toBe(0);
  });

  it('BILL_REFERENCE_VIDEO_SECONDS=off volta a contar só a saída', () => {
    expect(billedReferenceSeconds('SEEDANCE_2', 10, 'off')).toBe(0);
    expect(billedReferenceSeconds('SEEDANCE_2', 10, ' OFF ')).toBe(0);
    expect(billedReferenceSeconds('SEEDANCE_2', 10, 'on')).toBe(10);
    process.env[FLAG] = 'off';
    expect(billedReferenceSeconds('SEEDANCE_2', 10)).toBe(0);
  });
});

describe('PlansService · preço com vídeo de referência', () => {
  const prisma = { creditCost: { findFirst: jest.fn(async () => ({ creditsPerUnit: 170, isPerSecond: true })) } };
  const plans = new PlansService(prisma as never, {} as never);
  const price = (variant: string, resolution: Resolution, seconds: number, hasVideo: boolean, reference?: number) =>
    plans.calculateGenerationCost(GenerationType.REFERENCE_VIDEO, resolution, seconds, true, 1, variant, hasVideo, reference);

  it('Seedance 2 e 2.5: (segundos gerados + segundos enviados) × tarifa com vídeo', async () => {
    await expect(price('SEEDANCE_2', Resolution.RES_480P, 5, true, 15)).resolves.toBe(190 * 20);
    await expect(price('SEEDANCE_2', Resolution.RES_720P, 4, true, 2)).resolves.toBe(420 * 6);
    await expect(price('SEEDANCE_2_5', Resolution.RES_1080P, 5, true, 10)).resolves.toBe(1600 * 15);
  });

  it('sem vídeo de referência, ou em outro modelo, o preço não muda', async () => {
    await expect(price('SEEDANCE_2', Resolution.RES_480P, 5, false, 15)).resolves.toBe(320 * 5);
    await expect(price('SEEDANCE_2_5', Resolution.RES_720P, 8, false)).resolves.toBe(1050 * 8);
    await expect(price('GEMINI_OMNI', Resolution.RES_720P, 8, true, 10)).resolves.toBe(4000);
    await expect(price('WAVESPEED_MINIMAX_H3', Resolution.RES_480P, 5, true, 10)).resolves.toBe(170 * 5);
  });
});

describe('readVideoSeconds · duração do arquivo enviado', () => {
  it('MP4 comum: pelo cabeçalho', async () => {
    const file = await clip(4, 'mp4', H264);
    expect(getVideoDurationSeconds(file)).toBe(4);
    await expect(readVideoSeconds(file)).resolves.toBe(4);
  }, 60_000);

  it('MP4 fragmentado (cabeçalho sem duração) e MKV: pelo ffmpeg', async () => {
    const fragmented = await clip(6, 'mp4', [...H264, '-g', '24', '-movflags', 'frag_keyframe+empty_moov+default_base_moof']);
    await expect(readVideoSeconds(fragmented)).resolves.toBe(6);
    const mkv = await clip(3, 'mkv', H264);
    expect(() => getVideoDurationSeconds(mkv)).toThrow();
    await expect(readVideoSeconds(mkv)).resolves.toBe(3);
  }, 60_000);

  it('arquivo que não é vídeo: null', async () => {
    await expect(readVideoSeconds(Buffer.from('isto não é um vídeo'))).resolves.toBeNull();
    await expect(readVideoSeconds(Buffer.alloc(0))).resolves.toBeNull();
  }, 60_000);
});

describe('GenerationsService · cobra o vídeo de referência', () => {
  function harness() {
    const prisma = {
      generation: { create: jest.fn(async (args: any) => ({ id: 'gen-1', ...args.data })) },
      generationInputImage: { createMany: jest.fn(async () => ({ count: 1 })), create: jest.fn(async () => ({})) },
      creditCost: { findFirst: jest.fn(async () => ({ creditsPerUnit: 170, isPerSecond: true })) },
    };
    const creditsService = {
      getBalance: jest.fn(async () => ({ totalCreditsAvailable: 100_000 })),
      debit: jest.fn(async () => undefined),
      hasFreeGeneration: jest.fn(async () => false),
    };
    const generationQueue = { add: jest.fn(async (_name: string, _data: any) => undefined) };
    const service = Object.assign(Object.create(GenerationsService.prototype), {
      prisma,
      creditsService,
      generationQueue,
      plansService: new PlansService(prisma as never, {} as never),
      uploadsService: { uploadBufferPublic: jest.fn(async () => ({ publicUrl: 'https://cdn/inputs/gen-1/v.mp4' })) },
      modelsService: { assertActiveBySlug: jest.fn(async () => undefined) },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    }) as GenerationsService;
    return { service, prisma, creditsService, generationQueue };
  }
  let tenSeconds: string;
  beforeAll(async () => {
    tenSeconds = (await clip(10, 'mp4', H264)).toString('base64');
  }, 60_000);

  it('Seedance 2.5 480p, 5 s com vídeo de 10 s: 285 × 15', async () => {
    const h = harness();
    const result = await h.service.generateSeedanceVideo('u-1', {
      model: 'seedance-2-5',
      prompt: 'ela dança',
      resolution: Resolution.RES_480P,
      duration_seconds: 5,
      reference_video: { base64: tenSeconds, mime_type: 'video/mp4' },
    } as never);
    expect(result.creditsConsumed).toBe(285 * 15);
    expect(h.creditsService.debit).toHaveBeenCalledWith('u-1', 285 * 15, expect.anything(), 'gen-1', expect.any(String));
    expect(h.generationQueue.add.mock.calls[0][1]).toMatchObject({ hasVideoInput: true, creditsConsumed: 285 * 15 });
  });

  it('Seedance sem vídeo: preço de sempre', async () => {
    const h = harness();
    const result = await h.service.generateSeedanceVideo('u-1', {
      prompt: 'ela dança',
      resolution: Resolution.RES_480P,
      duration_seconds: 5,
    } as never);
    expect(result.creditsConsumed).toBe(320 * 5);
  });

  it('interruptor desligado: cobra só a saída, como antes', async () => {
    process.env[FLAG] = 'off';
    const h = harness();
    const result = await h.service.generateSeedanceVideo('u-1', {
      model: 'seedance-2-5',
      prompt: 'ela dança',
      resolution: Resolution.RES_480P,
      duration_seconds: 5,
      reference_video: { base64: tenSeconds },
    } as never);
    expect(result.creditsConsumed).toBe(285 * 5);
  });

  it('vídeo ilegível: 400 antes de criar e de cobrar', async () => {
    const h = harness();
    await expect(
      h.service.generateSeedanceVideo('u-1', {
        prompt: 'ela dança',
        resolution: Resolution.RES_480P,
        duration_seconds: 5,
        reference_video: { base64: Buffer.from('lixo').toString('base64') },
      } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(h.prisma.generation.create).not.toHaveBeenCalled();
    expect(h.creditsService.debit).not.toHaveBeenCalled();
  }, 30_000);
});
