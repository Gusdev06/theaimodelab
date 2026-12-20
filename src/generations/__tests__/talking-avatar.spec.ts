import { execFile } from 'child_process';
import * as ffmpegInstaller from '@ffmpeg-installer/ffmpeg';
import { measureAudioSeconds } from '../utils/audio-duration.util';
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GenerateTalkingAvatarDto } from '../dto/generate-talking-avatar.dto';
import {
  TALKING_AVATAR_CREDITS_PER_SECOND,
  TALKING_AVATAR_MAX_CHARS,
  TALKING_AVATAR_MIN_SECONDS,
  TALKING_AVATAR_DEFAULT_PLANS,
  estimateTalkingAvatarCost,
  talkingAvatarPlanAllowed,
  talkingAvatarPlansFrom,
  talkingAvatarSeconds,
  talkingAvatarSpeechFits,
  talkingAvatarVoiceFor,
} from '../talking-avatar.constants';
import { WavespeedVideoProvider } from '../providers/wavespeed-video.provider';

describe('avatar falante (OmniHuman 2.0)', () => {
  describe('cobrança por estimativa do texto', () => {
    it('piso de 4 s (mínimo cobrado pela WaveSpeed) e ~11 caracteres por segundo, sempre arredondando para cima', () => {
      expect(TALKING_AVATAR_MIN_SECONDS).toBe(4);
      expect(talkingAvatarSeconds(0)).toBe(TALKING_AVATAR_MIN_SECONDS);
      expect(talkingAvatarSeconds(33)).toBe(4);
      expect(talkingAvatarSeconds(44)).toBe(4);
      expect(talkingAvatarSeconds(45)).toBe(5);
      expect(talkingAvatarSeconds(150)).toBe(14);
      expect(talkingAvatarSeconds(TALKING_AVATAR_MAX_CHARS)).toBe(28);
    });

    it('custo = segundos × créditos por segundo (inteiro), a 350 créditos/s (US$ 0,10 × 3.333 + TTS)', () => {
      expect(TALKING_AVATAR_CREDITS_PER_SECOND).toBe(350);
      expect(estimateTalkingAvatarCost(10)).toBe(4 * TALKING_AVATAR_CREDITS_PER_SECOND);
      expect(estimateTalkingAvatarCost(150)).toBe(14 * TALKING_AVATAR_CREDITS_PER_SECOND);
      expect(Number.isInteger(estimateTalkingAvatarCost(77))).toBe(true);
    });

    it('voz: a enviada vence; sem ela, a padrão do idioma; idioma desconhecido cai no pt', () => {
      expect(talkingAvatarVoiceFor('en', ' inworld:Alex ')).toBe('inworld:Alex');
      expect(talkingAvatarVoiceFor('en', undefined)).toBe('inworld:Olivia');
      expect(talkingAvatarVoiceFor('es', '')).toBe('inworld:Lupita');
      expect(talkingAvatarVoiceFor('pt-BR', undefined)).toBe('inworld:Maitê');
      expect(talkingAvatarVoiceFor(undefined, undefined)).toBe('inworld:Maitê');
      expect(talkingAvatarVoiceFor('xx', undefined)).toBe('inworld:Maitê');
    });
  });

  describe('planos liberados', () => {
    it('sem env, só Studio e Agency (mensal ou anual); grátis e os outros planos ficam fora', () => {
      const plans = talkingAvatarPlansFrom(undefined);
      expect(plans).toEqual([...TALKING_AVATAR_DEFAULT_PLANS]);
      expect(talkingAvatarPlanAllowed('studio', plans)).toBe(true);
      expect(talkingAvatarPlanAllowed('agency-anual', plans)).toBe(true);
      expect(talkingAvatarPlanAllowed('Studio', plans)).toBe(true);
      expect(talkingAvatarPlanAllowed('pro', plans)).toBe(false);
      expect(talkingAvatarPlanAllowed('advanced-anual', plans)).toBe(false);
      expect(talkingAvatarPlanAllowed(null, plans)).toBe(false);
    });

    it('a env troca a lista; `all` libera todo mundo; lista vazia ou só vírgulas volta ao padrão', () => {
      const custom = talkingAvatarPlansFrom(' pro, Advanced ,,');
      expect(custom).toEqual(['pro', 'advanced']);
      expect(talkingAvatarPlanAllowed('pro', custom)).toBe(true);
      expect(talkingAvatarPlanAllowed('studio', custom)).toBe(false);
      expect(talkingAvatarPlanAllowed(null, talkingAvatarPlansFrom('all'))).toBe(true);
      expect(talkingAvatarPlanAllowed('creator', talkingAvatarPlansFrom('*'))).toBe(true);
      expect(talkingAvatarPlansFrom('   ')).toEqual([...TALKING_AVATAR_DEFAULT_PLANS]);
      expect(talkingAvatarPlansFrom(' , ')).toEqual([]);
      expect(talkingAvatarPlanAllowed('studio', talkingAvatarPlansFrom(' , '))).toBe(false);
    });
  });

  describe('DTO', () => {
    const valid = { image: 'AAAA', text: 'Oi, esse é o meu produto favorito.', language: 'pt', consent_confirmed: true };

    it('aceita o pedido mínimo e normaliza a velocidade', () => {
      const dto = plainToInstance(GenerateTalkingAvatarDto, { ...valid, speed: '1.2' });
      expect(validateSync(dto)).toHaveLength(0);
      expect(dto.speed).toBe(1.2);
    });

    it('recusa texto acima do teto, idioma fora da lista, velocidade fora da faixa e foto ausente', () => {
      const long = plainToInstance(GenerateTalkingAvatarDto, { ...valid, text: 'x'.repeat(TALKING_AVATAR_MAX_CHARS + 1) });
      expect(validateSync(long).map((e) => e.property)).toEqual(['text']);
      const lang = plainToInstance(GenerateTalkingAvatarDto, { ...valid, language: 'fr' });
      expect(validateSync(lang).map((e) => e.property)).toEqual(['language']);
      const speed = plainToInstance(GenerateTalkingAvatarDto, { ...valid, speed: 3 });
      expect(validateSync(speed).map((e) => e.property)).toEqual(['speed']);
      const noImage = plainToInstance(GenerateTalkingAvatarDto, { text: 'oi oi', consent_confirmed: true });
      expect(validateSync(noImage).map((e) => e.property)).toEqual(['image']);
    });
  });

  describe('provedor WaveSpeed', () => {
    function provider(fetchImpl: typeof fetch) {
      const config = { get: (key: string, fallback?: string) => (key === 'WAVESPEED_API_KEY' ? 'k' : fallback) };
      const uploads = { uploadBuffer: jest.fn().mockResolvedValue('https://cdn.test/generations/g1/output_0.mp4') };
      global.fetch = fetchImpl;
      return { instance: new WavespeedVideoProvider(config as never, uploads as never), uploads };
    }

    it('manda foto e áudio ao omni-human-2.0, espera a predição e guarda o vídeo', async () => {
      const calls: Array<{ url: string; body?: unknown }> = [];
      const fetchImpl = jest.fn(async (url: string | URL, init?: RequestInit) => {
        const href = String(url);
        calls.push({ url: href, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        if (href.endsWith('/api/v3/bytedance/omni-human-2.0')) {
          return new Response(JSON.stringify({ data: { id: 'pred-1' } }), { status: 200 });
        }
        if (href.endsWith('/api/v3/predictions/pred-1/result')) {
          return new Response(JSON.stringify({ data: { status: 'completed', outputs: ['https://ws.test/out.mp4'] } }), { status: 200 });
        }
        if (href === 'https://ws.test/out.mp4') return new Response(Buffer.from('video'), { status: 200 });
        throw new Error(`unexpected ${href}`);
      });
      const { instance, uploads } = provider(fetchImpl as unknown as typeof fetch);
      const result = await instance.generateTalkingAvatar({ id: 'g1', imageUrl: 'https://cdn.test/in/foto.jpg', audioUrl: 'https://cdn.test/in/voz.mp3' });
      expect(result).toEqual({ outputUrls: ['https://cdn.test/generations/g1/output_0.mp4'], modelUsed: 'bytedance/omni-human-2.0' });
      expect(calls[0].body).toEqual({ image: 'https://cdn.test/in/foto.jpg', audio: 'https://cdn.test/in/voz.mp3', enable_base64_output: false });
      expect(uploads.uploadBuffer).toHaveBeenCalledWith(expect.any(Buffer), 'generations/g1', 'output_0.mp4', 'video/mp4');
    });

    it('sem foto ou sem áudio não chama o provedor', async () => {
      const fetchImpl = jest.fn();
      const { instance } = provider(fetchImpl as unknown as typeof fetch);
      await expect(instance.generateTalkingAvatar({ id: 'g1', imageUrl: '', audioUrl: 'https://a' })).rejects.toThrow(/foto/);
      await expect(instance.generateTalkingAvatar({ id: 'g1', imageUrl: 'https://i', audioUrl: '' })).rejects.toThrow(/áudio/);
      expect(fetchImpl).not.toHaveBeenCalled();
    });
  });
});

describe('voz pronta contra o que foi cobrado', () => {
  const silencio = (segundos: number): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      execFile(
        ffmpegInstaller.path,
        ['-f', 'lavfi', '-i', 'sine=frequency=440', '-t', String(segundos), '-f', 'mp3', 'pipe:1'],
        { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      );
    });

  it('mede o áudio de verdade e devolve null para arquivo que não é áudio', async () => {
    expect(await measureAudioSeconds(await silencio(9))).toBeCloseTo(9, 0);
    expect(await measureAudioSeconds(Buffer.from('não é áudio'))).toBeNull();
  });

  it('aceita até o dobro do estimado e recusa acima disso', () => {
    // 110 letras = 10 s cobrados
    expect(talkingAvatarSpeechFits(10, 110)).toBe(true);
    expect(talkingAvatarSpeechFits(19.9, 110)).toBe(true);
    expect(talkingAvatarSpeechFits(20.1, 110)).toBe(false);
    expect(talkingAvatarSpeechFits(8, 5)).toBe(true);
  });
});
