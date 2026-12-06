import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as ffmpeg from 'fluent-ffmpeg';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveMotionControlRequest, WAN3_REFERENCE_MAX_INPUT_SECONDS, WAN3_VOICE_MAX_SECONDS, wan3PromptForKie, wan3VoicePrompt } from '../motion-control-engine';
import { WanProvider } from '../providers/wan.provider';
import { GenerationProcessor } from '../queue/generation.processor';
import type { MotionControlJobData } from '../queue/generation-queue.constants';
import { normalizeVoiceSample } from '../utils/voice-sample.util';
import { trimVideoBuffer } from '../utils/trim-video.util';
import { getVideoDurationSeconds } from '../utils/video-duration.util';

ffmpeg.setFfmpegPath(ffmpegInstaller.path);
const config = { get: (_key: string, fallback?: string) => fallback ?? 'chave' } as unknown as ConfigService;

/** tom de `seconds` segundos no formato pedido, como um áudio que a cliente subiria */
async function tone(seconds: number, ext: 'mp3' | 'm4a' | 'wav'): Promise<Buffer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tone-'));
  const out = path.join(dir, `t.${ext}`);
  try {
    await new Promise<void>((resolve, reject) => {
      ffmpeg()
        .input(`sine=frequency=220:duration=${seconds}`)
        .inputFormat('lavfi')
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

describe('Wan 3.0 · voz da modelo + o que ela fala (06/12/2026)', () => {
  it('texto: com voz cita o Audio 1 e a frase; sem voz e sem frase fica igual; aspas da frase não quebram a citação', () => {
    const base = 'Image 1 is the woman. Recreate Video 1.';
    expect(wan3VoicePrompt(base, { voice: false })).toBe(base);
    expect(wan3VoicePrompt(base, { voice: false, speechText: '   ' })).toBe(base);
    const withVoice = wan3VoicePrompt(base, { voice: true, speechText: 'Oi, "amor".' });
    expect(withVoice).toContain('exact voice, accent and tone of Audio 1');
    expect(withVoice).toContain(`saying exactly: "Oi, 'amor'."`);
    expect(wan3PromptForKie(withVoice)).toContain('Audio1');
    const speechOnly = wan3VoicePrompt(base, { voice: false, speechText: 'Hola' });
    expect(speechOnly).not.toContain('Audio');
    expect(speechOnly).toContain('saying exactly: "Hola"');
  });

  it('pedido: voz e fala só no Wan 3.0 (nos outros motores sumiriam depois de cobrar); a fala é limpa e cortada', () => {
    expect(() => resolveMotionControlRequest({ engine: 'kling', reference_audio: 'AAAA' })).toThrow(BadRequestException);
    expect(() => resolveMotionControlRequest({ engine: 'wan-replace', resolution: '480p', speech_text: 'oi' })).toThrow(BadRequestException);
    expect(resolveMotionControlRequest({ engine: 'kling', speech_text: '  ' }).engine).toBe('kling');
    const wan3 = resolveMotionControlRequest({ engine: 'wan3-reference', resolution: '480p', speech_text: ' Oi,\n  amor ' + 'x'.repeat(400) });
    expect(wan3.speechText?.startsWith('Oi, amor x')).toBe(true);
    expect(wan3.speechText?.length).toBe(300);
    expect(resolveMotionControlRequest({ engine: 'wan3-reference' }).speechText).toBeNull();
  });

  it('amostra: m4a/mp3 viram WAV mono; acima de 14,5 s é cortada; abaixo de 1 s a duração denuncia; lixo lança erro', async () => {
    const short = await normalizeVoiceSample(await tone(3, 'm4a'), WAN3_VOICE_MAX_SECONDS);
    expect(short.wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(short.wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(short.seconds).toBeGreaterThan(2.9);
    expect(short.seconds).toBeLessThan(3.2);

    const long = await normalizeVoiceSample(await tone(20, 'mp3'), WAN3_VOICE_MAX_SECONDS);
    expect(long.seconds).toBeGreaterThan(14.3);
    expect(long.seconds).toBeLessThanOrEqual(14.5);

    const tiny = await normalizeVoiceSample(await tone(0.4, 'wav'), WAN3_VOICE_MAX_SECONDS);
    expect(tiny.seconds).toBeLessThan(1);

    await expect(normalizeVoiceSample(Buffer.from('isto não é áudio'), WAN3_VOICE_MAX_SECONDS)).rejects.toBeTruthy();
  }, 60_000);

  it('referência do Wan 3.0: um vídeo de 20 s sai cortado em até 15 s (o que a kie recebe e cobra)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ref-'));
    const out = path.join(dir, 'v.mp4');
    try {
      await new Promise<void>((resolve, reject) => {
        ffmpeg()
          .input('testsrc=size=320x568:rate=30:duration=20')
          .inputFormat('lavfi')
          .outputOptions(['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30'])
          .output(out)
          .on('end', () => resolve())
          .on('error', reject)
          .run();
      });
      const raw = fs.readFileSync(out);
      expect(getVideoDurationSeconds(raw)).toBeGreaterThan(19);
      const cut = await trimVideoBuffer(raw, 'mp4', WAN3_REFERENCE_MAX_INPUT_SECONDS - 0.5);
      const seconds = getVideoDurationSeconds(cut);
      expect(seconds).toBeGreaterThan(13);
      expect(seconds).toBeLessThanOrEqual(WAN3_REFERENCE_MAX_INPUT_SECONDS);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('kie: manda reference_audio_urls só quando há voz', async () => {
    const provider = new WanProvider(config, {} as never);
    const fetchMock = jest
      .spyOn(provider as never, 'fetchWithTimeout' as never)
      .mockResolvedValue({ ok: true, json: async () => ({ code: 200, msg: 'ok', data: { taskId: 't7' } }) } as never);
    jest.spyOn(provider as never, 'pollTaskStatus' as never).mockResolvedValue(['https://kie.example/o.mp4'] as never);
    jest.spyOn(provider as never, 'downloadAndUpload' as never).mockResolvedValue('https://s3.example/o.mp4' as never);
    const input = { id: 'g7', prompt: 'x', imageUrls: ['a'], videoUrls: ['b'], resolution: '480p' as const, aspectRatio: '9:16' as const, durationSeconds: 5 };

    await provider.generateWan3ReferenceKie({ ...input, audioUrls: ['https://s3.example/voz.wav'] });
    await provider.generateWan3ReferenceKie(input);
    const bodies = (fetchMock.mock.calls as unknown as Array<[string, { body: string }]>).map(([, init]) => JSON.parse(init.body));
    expect(bodies[0].input.reference_audio_urls).toEqual(['https://s3.example/voz.wav']);
    expect(bodies[1].input).not.toHaveProperty('reference_audio_urls');
  });

  describe('processador', () => {
    const data = {
      generationId: 'g10',
      userId: 'u1',
      creditsConsumed: 1350,
      usedFreeGeneration: false,
      videoUrl: 'https://s3.example/v.mp4',
      imageUrl: 'https://s3.example/her.jpg',
      resolution: '480p',
      engine: 'wan3-reference',
      durationSeconds: 5,
      voiceAudioUrl: 'https://s3.example/voz.wav',
      speechText: 'Oi, amor',
    } as MotionControlJobData;
    const run = (processor: GenerationProcessor, override: Partial<MotionControlJobData> = {}) =>
      (processor as unknown as { processMotionControl: (d: MotionControlJobData) => Promise<void> }).processMotionControl({ ...data, ...override });

    function build(kie: jest.Mock) {
      const processor = Object.create(GenerationProcessor.prototype) as GenerationProcessor;
      const wavespeed = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/ws.mp4'], modelUsed: 'alibaba/wan-3.0/reference-to-video' });
      Object.assign(processor, {
        logger: { log: jest.fn(), warn: jest.fn() },
        markProcessingStarted: jest.fn().mockResolvedValue(undefined),
        completeGeneration: jest.fn().mockResolvedValue(undefined),
        wavespeedVideoProvider: { generateWan3Reference: wavespeed },
        wanProvider: { generateWan3ReferenceKie: kie },
        configService: { get: (key: string) => (key === 'WAN3_REFERENCE_PROVIDER' ? 'kie' : undefined) },
        prisma: { generation: { findUnique: jest.fn().mockResolvedValue({ status: 'PROCESSING' }) } },
      });
      return { processor, wavespeed };
    }

    it('kie recebe a voz e a frase; a WaveSpeed não é tocada', async () => {
      const kie = jest.fn().mockResolvedValue({ outputUrls: ['https://s3.example/k.mp4'], modelUsed: 'wan/3-0-video' });
      const { processor, wavespeed } = build(kie);
      await run(processor);
      const sent = kie.mock.calls[0][0];
      expect(sent.audioUrls).toEqual(['https://s3.example/voz.wav']);
      expect(sent.prompt).toContain('Audio 1');
      expect(sent.prompt).toContain('"Oi, amor"');
      expect(wavespeed).not.toHaveBeenCalled();
    });

    it('kie falhou COM a voz da cliente: falha (a fila repete e estorna), a WaveSpeed não entrega outra voz', async () => {
      const { Wan3KieError } = await import('../providers/wan.provider');
      const kie = jest.fn().mockRejectedValue(new Wan3KieError('kie caiu', 'create'));
      const { processor, wavespeed } = build(kie);
      await expect(run(processor)).rejects.toThrow(/voz da modelo não pôde ser aplicada.*kie caiu/);
      expect(wavespeed).not.toHaveBeenCalled();
    });

    it('kie falhou SEM voz (só a fala): a WaveSpeed recebe a frase, sem "Audio 1" no texto', async () => {
      const { Wan3KieError } = await import('../providers/wan.provider');
      const kie = jest.fn().mockRejectedValue(new Wan3KieError('x', 'fail'));
      const { processor, wavespeed } = build(kie);
      await run(processor, { voiceAudioUrl: undefined });
      const sent = wavespeed.mock.calls[0][0];
      expect(sent).not.toHaveProperty('audioUrls');
      expect(sent.prompt).not.toContain('Audio');
      expect(sent.prompt).toContain('"Oi, amor"');
    });
  });
});
