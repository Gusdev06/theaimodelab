import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { AiModelProvider, VoiceProfileStatus } from '@prisma/client';
import * as ffmpeg from 'fluent-ffmpeg';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GenerationsService } from '../../generations/generations.service';
import { GenerationJobName } from '../../generations/queue/generation-queue.constants';
import type { GenerateMotionControlDto } from '../../generations/dto/videos/generate-motion-control.dto';
import { VoicesService } from '../voices.service';
import { voiceQuotaForPlan } from '../voices.constants';

ffmpeg.setFfmpegPath(ffmpegInstaller.path);

function render(input: string, ext: string, options: string[] = []): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voz-salva-'));
  const out = path.join(dir, `x.${ext}`);
  return new Promise<Buffer>((resolve, reject) => {
    ffmpeg()
      .input(input)
      .inputFormat('lavfi')
      .outputOptions(options)
      .output(out)
      .on('end', () => resolve(fs.readFileSync(out)))
      .on('error', reject)
      .run();
  }).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}
const tone = (seconds: number) => render(`sine=frequency=220:duration=${seconds}`, 'm4a');

/**
 * 06/12/2026 · voz salva da modelo: a cliente sobe a voz uma vez, ela fica na conta presa à "Minha modelo" e o Wan 3.0
 * a usa pelo id. A voz nova de uma modelo substitui a anterior sem gastar limite; o anual e o pré-pago contam como o
 * mensal irmão (antes caíam em 0).
 */
describe('voz salva da modelo (Wan 3.0)', () => {
  describe('limite por plano', () => {
    it('mensal, anual e pré-pago contam igual; business entra; desconhecido e grátis ficam em 0', () => {
      expect(voiceQuotaForPlan('studio')).toBe(15);
      expect(voiceQuotaForPlan('studio-30d')).toBe(15);
      expect(voiceQuotaForPlan('creator-30d')).toBe(8);
      expect(voiceQuotaForPlan('agency-anual')).toBe(20);
      expect(voiceQuotaForPlan('advanced-30d')).toBe(15);
      expect(voiceQuotaForPlan('pro-90d')).toBe(12);
      expect(voiceQuotaForPlan('business')).toBe(20);
      expect(voiceQuotaForPlan('ultra-basic')).toBe(1);
      expect(voiceQuotaForPlan('free')).toBe(0);
      expect(voiceQuotaForPlan(null)).toBe(0);
      expect(voiceQuotaForPlan('plano-que-nao-existe')).toBe(0);
    });
  });

  describe('VoicesService.upload', () => {
    function harness(options: { plan?: string; saved?: number; modelVoices?: string[]; racedIn?: number } = {}) {
      const created: any[] = [];
      // vozes vivas na conta: as já salvas + as que entram e saem durante o upload (racedIn = outra aba gravou junto)
      let live = options.saved ?? 0;
      const prisma = {
        subscription: {
          findFirst: jest.fn(async () => (options.plan === undefined ? null : { plan: { slug: options.plan } })),
        },
        voiceProfile: {
          count: jest.fn(async () => live),
          findMany: jest.fn(async () => (options.modelVoices ?? []).map((id) => ({ id }))),
          updateMany: jest.fn(async () => {
            const count = (options.modelVoices ?? []).length;
            live -= count;
            return { count };
          }),
          update: jest.fn(async () => {
            live -= 1;
            return {};
          }),
          create: jest.fn(async (args: any) => {
            created.push(args.data);
            live += 1 + (options.racedIn ?? 0);
            return { id: 'voz-nova', createdAt: new Date('2026-12-06T12:00:00Z'), previewUrl: null, previewText: null, language: 'pt-BR', ...args.data };
          }),
        },
      };
      const uploadsService = { uploadBuffer: jest.fn(async () => 'https://cdn.example/voices/u-1/x/sample.wav') };
      const service = new VoicesService(prisma as any, uploadsService as any);
      return { service, prisma, uploadsService, created };
    }

    it('salva o áudio como WAV na conta, presa à modelo, e devolve a voz com o modelId', async () => {
      const h = harness({ plan: 'studio-30d' });
      const audio = (await tone(3)).toString('base64');
      const voice = await h.service.upload('u-1', { audio, name: ' Mia ', model_id: 'gen-base-mia' });
      expect(voice).toMatchObject({ id: 'voz-nova', name: 'Mia', modelId: 'gen-base-mia' });
      expect(h.uploadsService.uploadBuffer).toHaveBeenCalledWith(expect.any(Buffer), 'voices/u-1', 'sample.wav', 'audio/wav');
      const wav = (h.uploadsService.uploadBuffer.mock.calls[0] as unknown[])[0] as Buffer;
      expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
      expect(h.created[0]).toMatchObject({
        userId: 'u-1',
        provider: AiModelProvider.KIE,
        sampleMime: 'audio/wav',
        status: VoiceProfileStatus.READY,
        modelId: 'gen-base-mia',
      });
    }, 30_000);

    it('voz nova da mesma modelo substitui a anterior e não conta no limite (plano no teto)', async () => {
      const h = harness({ plan: 'ultra-basic', saved: 1, modelVoices: ['voz-velha'] });
      const audio = (await tone(2)).toString('base64');
      await expect(h.service.upload('u-1', { audio, name: 'Mia', model_id: 'gen-base-mia' })).resolves.toMatchObject({ id: 'voz-nova' });
      // sai toda voz MAIS VELHA da mesma modelo, desta conta (a que entrou agora fica)
      expect(h.prisma.voiceProfile.updateMany).toHaveBeenCalledWith({
        where: {
          userId: 'u-1',
          modelId: 'gen-base-mia',
          isDeleted: false,
          OR: [
            { createdAt: { lt: new Date('2026-12-06T12:00:00Z') } },
            { createdAt: new Date('2026-12-06T12:00:00Z'), id: { lt: 'voz-nova' } },
          ],
        },
        data: { isDeleted: true, deletedAt: expect.any(Date) },
      });
      expect(h.prisma.voiceProfile.update).not.toHaveBeenCalled();
    }, 30_000);

    it('corrida: outra aba salvou voz de outra modelo junto e a conta passou do limite → a voz nova sai e volta 403', async () => {
      const h = harness({ plan: 'ultra-basic', saved: 0, racedIn: 1 });
      const audio = (await tone(2)).toString('base64');
      await expect(h.service.upload('u-1', { audio, name: 'Ana', model_id: 'gen-base-ana' })).rejects.toBeInstanceOf(ForbiddenException);
      expect(h.prisma.voiceProfile.update).toHaveBeenCalledWith({
        where: { id: 'voz-nova' },
        data: { isDeleted: true, deletedAt: expect.any(Date) },
      });
    }, 30_000);

    it('limite cheio com voz de OUTRA modelo: recusa antes de subir arquivo', async () => {
      const h = harness({ plan: 'ultra-basic', saved: 1, modelVoices: [] });
      await expect(h.service.upload('u-1', { audio: 'AAAA', name: 'Ana', model_id: 'gen-base-ana' })).rejects.toBeInstanceOf(ForbiddenException);
      expect(h.uploadsService.uploadBuffer).not.toHaveBeenCalled();
    });

    it('plano grátis: recusa com a mensagem de upgrade', async () => {
      const h = harness({ plan: undefined });
      await expect(h.service.upload('u-1', { audio: 'AAAA', name: 'Mia' })).rejects.toThrow('não permite salvar vozes');
    });

    it('sem model_id: voz avulsa, nada é substituído', async () => {
      const h = harness({ plan: 'pro' });
      const audio = (await tone(2)).toString('base64');
      const voice = await h.service.upload('u-1', { audio, name: 'Minha voz' });
      expect(voice.modelId).toBeNull();
      expect(h.prisma.voiceProfile.findMany).not.toHaveBeenCalled();
    }, 30_000);

    it('as vozes da modelo procuradas para trocar são só desta conta', async () => {
      const h = harness({ plan: 'pro', modelVoices: ['voz-velha'] });
      const audio = (await tone(2)).toString('base64');
      await h.service.upload('u-1', { audio, name: 'Mia', model_id: 'gen-base-mia' });
      expect(h.prisma.voiceProfile.findMany).toHaveBeenCalledWith({
        where: { userId: 'u-1', modelId: 'gen-base-mia', isDeleted: false },
        select: { id: true },
      });
    }, 30_000);

    it('áudio ilegível ou curto demais: 400 e nada é gravado', async () => {
      const h = harness({ plan: 'pro' });
      await expect(h.service.upload('u-1', { audio: Buffer.from('lixo').toString('base64'), name: 'Mia' })).rejects.toBeInstanceOf(BadRequestException);
      const curto = (await tone(0.4)).toString('base64');
      await expect(h.service.upload('u-1', { audio: curto, name: 'Mia' })).rejects.toThrow('pelo menos 1 segundo');
      expect(h.uploadsService.uploadBuffer).not.toHaveBeenCalled();
      expect(h.prisma.voiceProfile.create).not.toHaveBeenCalled();
    }, 30_000);
  });

  describe('Wan 3.0 com a voz salva (generateMotionControl)', () => {
    const previousProvider = process.env.WAN3_REFERENCE_PROVIDER;
    beforeAll(() => {
      process.env.WAN3_REFERENCE_PROVIDER = 'kie';
    });
    afterAll(() => {
      if (previousProvider === undefined) delete process.env.WAN3_REFERENCE_PROVIDER;
      else process.env.WAN3_REFERENCE_PROVIDER = previousProvider;
    });

    let video: string;
    let savedSample: Buffer;
    beforeAll(async () => {
      video = (
        await render('testsrc=size=320x568:rate=30:duration=4', 'mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'])
      ).toString('base64');
      savedSample = await tone(3);
    }, 60_000);

    function harness(saved: { id: string; buffer: Buffer } | null | Error) {
      const prisma = {
        generation: {
          create: jest.fn(async (args: any) => ({ id: 'gen-wan3', ...args.data })),
          update: jest.fn(async () => undefined),
        },
        generationInputImage: { createMany: jest.fn(async () => ({ count: 2 })) },
      };
      const voicesService = {
        loadSampleForUse: jest.fn(async () => {
          if (saved instanceof Error) throw saved;
          return saved;
        }),
      };
      const uploadsService = {
        uploadBufferPublic: jest.fn(async (_b: Buffer, folder: string, name: string) => ({
          publicUrl: `https://cdn.example/${folder}/${name}`,
          signedUrl: `https://cdn.example/${folder}/${name}`,
        })),
      };
      const generationQueue = { add: jest.fn(async () => undefined) };
      const service = Object.assign(Object.create(GenerationsService.prototype), {
        prisma,
        voicesService,
        uploadsService,
        generationQueue,
        modelsService: { assertActiveBySlug: jest.fn(async () => undefined) },
        plansService: { calculateGenerationCost: jest.fn(async () => 2_160) },
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        resolveFreeGenForRequest: jest.fn(async () => null),
        checkConcurrentLimit: jest.fn(async () => undefined),
        ensureSufficientBalance: jest.fn(async () => undefined),
        consumeFreeGenerationOrRollback: jest.fn(async () => undefined),
        debitCredits: jest.fn(async () => undefined),
      }) as any;
      return { service: service as GenerationsService, prisma, voicesService, uploadsService, generationQueue };
    }

    const dto = (over: Partial<GenerateMotionControlDto> = {}): GenerateMotionControlDto =>
      ({
        video,
        video_mime_type: 'video/mp4',
        image: Buffer.alloc(2_000, 7).toString('base64'),
        image_mime_type: 'image/jpeg',
        engine: 'wan3-reference',
        resolution: '720p',
        speech_text: 'Oi, amor',
        consent_confirmed: true,
        ...over,
      }) as GenerateMotionControlDto;

    it('voz salva: vira o Audio 1 da kie, a geração guarda o id da voz e marca voice_saved', async () => {
      const h = harness({ id: 'voz-mia', buffer: savedSample });
      const r = await h.service.generateMotionControl('u-1', dto({ voice_profile_id: 'voz-mia' }));
      expect(r).toMatchObject({ id: 'gen-wan3', creditsConsumed: 2_160 });
      expect(h.voicesService.loadSampleForUse).toHaveBeenCalledWith('u-1', 'voz-mia');
      const data = h.prisma.generation.create.mock.calls[0][0].data;
      expect(data.voiceProfileId).toBe('voz-mia');
      expect(data.parameters).toMatchObject({ voice: true, voice_saved: true, speech_text: 'Oi, amor' });
      expect(h.uploadsService.uploadBufferPublic).toHaveBeenCalledWith(expect.any(Buffer), 'inputs/gen-wan3', 'input_voice.wav', 'audio/wav');
      expect(h.generationQueue.add).toHaveBeenCalledWith(
        GenerationJobName.MOTION_CONTROL,
        expect.objectContaining({ voiceAudioUrl: expect.stringContaining('input_voice.wav'), speechText: 'Oi, amor' }),
      );
    }, 60_000);

    it('voz salva que não existe (apagada ou de outra conta): 400 antes de criar a geração e cobrar', async () => {
      const h = harness(null);
      await expect(h.service.generateMotionControl('u-1', dto({ voice_profile_id: 'voz-sumida' }))).rejects.toThrow('voz salva não foi encontrada');
      expect(h.prisma.generation.create).not.toHaveBeenCalled();
    }, 60_000);

    it('voz salva ilegível no bucket: 400 antes de cobrar', async () => {
      const h = harness(new Error('status 404'));
      await expect(h.service.generateMotionControl('u-1', dto({ voice_profile_id: 'voz-mia' }))).rejects.toBeInstanceOf(BadRequestException);
      expect(h.prisma.generation.create).not.toHaveBeenCalled();
    }, 60_000);

    it('áudio novo no mesmo pedido vence a voz salva (a voz salva nem é lida)', async () => {
      const h = harness({ id: 'voz-mia', buffer: savedSample });
      await h.service.generateMotionControl('u-1', dto({ voice_profile_id: 'voz-mia', reference_audio: savedSample.toString('base64') }));
      expect(h.voicesService.loadSampleForUse).not.toHaveBeenCalled();
      const data = h.prisma.generation.create.mock.calls[0][0].data;
      expect(data.voiceProfileId).toBeUndefined();
      expect(data.parameters).toMatchObject({ voice: true });
      expect(data.parameters).not.toHaveProperty('voice_saved');
    }, 60_000);

    it('voz salva fora do Wan 3.0: recusada antes de tudo', async () => {
      const h = harness({ id: 'voz-mia', buffer: savedSample });
      await expect(h.service.generateMotionControl('u-1', dto({ engine: 'kling', voice_profile_id: 'voz-mia', speech_text: undefined }))).rejects.toThrow('só valem no Wan 3.0');
      expect(h.voicesService.loadSampleForUse).not.toHaveBeenCalled();
    });
  });
});
