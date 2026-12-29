import { Logger } from '@nestjs/common';
import { BytedanceSeedanceProvider } from '../bytedance-seedance.provider';
import { ComfyDeployProvider } from '../comfydeploy.provider';
import { DeepDeepProvider } from '../deepdeep.provider';
import { FaceSwapProvider } from '../face-swap.provider';
import { GeminiOmniVideoProvider } from '../gemini-omni-video.provider';
import { GptImageProvider } from '../gpt-image.provider';
import { GrokImagineProvider } from '../grok-imagine.provider';
import { KlingProvider } from '../kling.provider';
import { NanoBananaProvider } from '../nano-banana.provider';
import { SeedreamLiteProvider } from '../seedream-lite.provider';
import { SeedreamProvider } from '../seedream.provider';
import { TheaimodelabProvider } from '../theaimodelab.provider';
import { VeoProvider } from '../veo.provider';
import { WanProvider } from '../wan.provider';
import { WavespeedAudioProvider } from '../wavespeed-audio.provider';
import { WavespeedVideoProvider } from '../wavespeed-video.provider';

/**
 * TKT-734 (LOG-01): com VOS_LOG_REDACT=on, as linhas de log dos fornecedores não levam o pedido, a fala nem a URL da
 * mídia da cliente (nem a URL de saída no erro de download). Desligada, igual a hoje. Rede simulada: nenhuma chamada
 * sai da máquina.
 *
 * O endereço do endpoint do fornecedor (`POST <base>/api/...`) não é dado da cliente e segue no log: as checagens de
 * "https://" ignoram só esse endereço base.
 */

const PROMPT =
  'mulher caminhando num parque ao entardecer com casaco vermelho E01';
const SPEECH = 'esta é a minha fala reservada para o teste E01';
const MEDIA_HOST = 'media.cliente.test';
const IMAGE_URL = `https://${MEDIA_HOST}/uploads/foto-e01.jpg?token=abc`;
const VIDEO_URL = `https://${MEDIA_HOST}/uploads/video-e01.mp4`;
const AUDIO_URL = `https://${MEDIA_HOST}/uploads/audio-e01.mp3`;
const BASE = 'https://api.fornecedor.test';
const GCS_URI = 'gs://bucket-cliente-e01/out/video-e01.mp4';
const GCS_HTTPS =
  'https://storage.googleapis.com/bucket-cliente-e01/out/video-e01.mp4';

const input = {
  id: 'gen-e01',
  prompt: PROMPT,
  text: SPEECH,
  resolution: '720p',
  aspectRatio: '9:16',
  durationSeconds: 5,
  generateAudio: false,
  imageUrls: [IMAGE_URL],
  imageUrl: IMAGE_URL,
  videoUrl: VIDEO_URL,
  videoUrls: [VIDEO_URL],
  audioUrl: AUDIO_URL,
  audioUrls: [AUDIO_URL],
  sourceImageUrl: IMAGE_URL,
  targetImageUrl: `https://${MEDIA_HOST}/uploads/alvo-e01.jpg`,
  referenceImageUrls: [IMAGE_URL],
  referenceVideoUrls: [VIDEO_URL],
  referenceAudioUrls: [AUDIO_URL],
  lastImageUrl: IMAGE_URL,
  mode: 'replace',
  voiceId: 'voz-1',
  language: 'pt',
  speed: 1,
  horizontalAngle: 0,
  verticalAngle: 0,
  distance: 1,
};

function hole(): unknown {
  const target = function () {
    /* buraco */
  };
  return new Proxy(target, {
    get: (_t, prop) => (prop === 'then' ? undefined : hole()),
    apply: () => Promise.reject(new Error('parada do teste')),
  });
}

function configFor(extra: Record<string, string>) {
  const values: Record<string, string> = {
    NANO_BANANA_BASE_URL: BASE,
    NANO_BANANA_API_KEY: 'k',
    WAVESPEED_BASE_URL: BASE,
    WAVESPEED_API_KEY: 'k',
    THEAIMODELAB_PROVIDER_URL: BASE,
    THEAIMODELAB_API_KEY: 'k',
    COMFYDEPLOY_API_KEY: 'k',
    COMFYDEPLOY_DEPLOYMENT_ID: 'd',
    COMFYDEPLOY_BASE_URL: BASE,
    DEEPDEEP_API_KEY: 'k',
    DEEPDEEP_BASE_URL: BASE,
    ...extra,
  };
  return {
    get: jest.fn((key: string, fallback?: unknown) => values[key] ?? fallback),
  };
}

type AnyProvider = Record<string, (...args: unknown[]) => Promise<unknown>>;
type Ctor = new (...args: unknown[]) => unknown;

function make(
  ProviderClass: unknown,
  config: Record<string, string>,
): AnyProvider {
  return new (ProviderClass as Ctor)(
    configFor(config),
    hole(),
    hole(),
  ) as AnyProvider;
}

let lines: string[] = [];
let thrown: string[] = [];
const LEVELS = ['log', 'warn', 'error', 'debug', 'verbose'] as const;

beforeEach(() => {
  lines = [];
  thrown = [];
  for (const level of LEVELS) {
    jest
      .spyOn(Logger.prototype, level)
      .mockImplementation((...args: unknown[]) => {
        lines.push(
          args
            .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
            .join(' '),
        );
      });
  }
});

afterEach(() => {
  jest.restoreAllMocks();
});

async function swallow(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    thrown.push((error as Error)?.message ?? String(error));
  }
}

/** Chama cada caminho coberto com a rede caindo (fetch rejeita). */
async function runGenerators(config: Record<string, string>): Promise<void> {
  jest
    .spyOn(global, 'fetch')
    .mockRejectedValue(new Error('rede desligada no teste'));
  const calls: Array<[unknown, string, unknown[]]> = [
    [ComfyDeployProvider, 'generateImageToVideo', [{ ...input }]],
    [DeepDeepProvider, 'generateImage', [{ ...input }]],
    [FaceSwapProvider, 'generateFaceSwap', [{ ...input }]],
    [GptImageProvider, 'generateImage', [{ ...input }]],
    [KlingProvider, 'generateImageToVideo', [{ ...input }]],
    [NanoBananaProvider, 'generateImage', [{ ...input }]],
    [SeedreamProvider, 'generateImage', [{ ...input }]],
    [TheaimodelabProvider, 'generateImage', [{ ...input }]],
    [
      VeoProvider,
      'submitGeneration',
      [
        {
          prompt: PROMPT,
          imageUrls: [IMAGE_URL],
          callBackUrl: `https://${MEDIA_HOST}/cb`,
        },
      ],
    ],
    [WanProvider, 'generateAnimateReplace', [{ ...input }]],
    [WavespeedAudioProvider, 'generateTextToSpeech', [{ ...input }]],
    [
      WavespeedAudioProvider,
      'generateTextToSpeech',
      [{ ...input, voiceId: 'inworld:voz' }],
    ],
    [WavespeedAudioProvider, 'generateVoiceClone', [{ ...input }]],
    [WavespeedVideoProvider, 'generateTalkingAvatar', [{ ...input }]],
    [WavespeedVideoProvider, 'generateMultipleAngles', [{ ...input }]],
    [WavespeedVideoProvider, 'generateImageToVideo', [{ ...input }]],
    [WavespeedVideoProvider, 'generateSeedanceImageToVideo', [{ ...input }]],
    [WavespeedVideoProvider, 'generateMinimaxH3TextToVideo', [{ ...input }]],
    [WavespeedVideoProvider, 'generateMinimaxH3ImageToVideo', [{ ...input }]],
    [WavespeedVideoProvider, 'generateWanAnimate', [{ ...input }]],
    [WavespeedVideoProvider, 'generateWan3Reference', [{ ...input }]],
    [
      WavespeedVideoProvider,
      'generateMinimaxH3ReferenceToVideo',
      [{ ...input }],
    ],
  ];
  for (const [ProviderClass, method, args] of calls) {
    const provider = make(ProviderClass, config);
    await swallow(provider[method](...args));
  }
}

/** Download da saída com resposta 404: a mensagem de erro (e o log) não podem levar a URL. */
async function runDownloads(config: Record<string, string>): Promise<void> {
  jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: false,
    status: 404,
    headers: { get: () => null },
    text: () => Promise.resolve(''),
    json: () => Promise.resolve({}),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  } as unknown as Response);
  // as esperas de 2 s entre tentativas viram imediatas
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
    fn();
    return 0 as unknown as NodeJS.Timeout;
  }) as unknown as typeof setTimeout);
  for (const ProviderClass of [
    WanProvider,
    WavespeedVideoProvider,
    WavespeedAudioProvider,
    SeedreamProvider,
  ]) {
    const provider = make(ProviderClass, config);
    await swallow(provider.downloadAndUpload(VIDEO_URL, 'gen-e01', 0));
  }
  // Revisão E01-R1: os outros fornecedores que lançam o erro de download com a URL (o processor loga a mensagem).
  for (const [ProviderClass, method, args] of OTHER_DOWNLOADS) {
    const provider = make(ProviderClass, config);
    await swallow(provider[method](...args));
  }
}

const GPT_SPEC = { label: 'GPT Image 2', logTag: 'GPT_IMAGE' };

/** [classe, método, argumentos, começo da mensagem de erro antes da URL] */
const OTHER_DOWNLOADS: Array<[unknown, string, unknown[], string]> = [
  [
    BytedanceSeedanceProvider,
    'downloadAndUpload',
    [VIDEO_URL, 'gen-e01', 0],
    'Failed to download video from Seedance (404): ',
  ],
  [
    ComfyDeployProvider,
    'downloadAndUpload',
    [VIDEO_URL, 'gen-e01', 0],
    'Failed to download video from ComfyDeploy (404): ',
  ],
  [
    FaceSwapProvider,
    'downloadAndUpload',
    [VIDEO_URL, 'gen-e01', 0],
    'Failed to download image from Face Swap (404): ',
  ],
  [
    GeminiOmniVideoProvider,
    'downloadAndUpload',
    [VIDEO_URL, 'gen-e01', 0],
    'Failed to download video from Gemini Omni (404): ',
  ],
  [
    GptImageProvider,
    'downloadAndUpload',
    [VIDEO_URL, 'gen-e01', 0, GPT_SPEC],
    'Failed to download image from GPT Image 2 (404): ',
  ],
  [
    GrokImagineProvider,
    'downloadAndUpload',
    [VIDEO_URL, 'gen-e01', 0],
    'Failed to download video from Grok Imagine (404): ',
  ],
  [
    KlingProvider,
    'downloadAndUpload',
    [VIDEO_URL, 'gen-e01', 0],
    'Failed to download video from Kling (404): ',
  ],
  [
    NanoBananaProvider,
    'downloadAndUpload',
    [VIDEO_URL, 'gen-e01', 0, 'png'],
    'Failed to download image from Nano Banana (404): ',
  ],
  [
    SeedreamLiteProvider,
    'downloadAndUpload',
    [VIDEO_URL, 'gen-e01', 0],
    'Failed to download image from Seedream Lite (404): ',
  ],
  [
    VeoProvider,
    'downloadAndUpload',
    [VIDEO_URL, 'gen-e01', 0],
    'Failed to download video from Veo (404): ',
  ],
  [
    TheaimodelabProvider,
    'downloadFromGcs',
    [GCS_URI],
    'Failed to download video from GCS (404): ',
  ],
  [
    DeepDeepProvider,
    'downloadImage',
    [IMAGE_URL],
    'Falha ao baixar imagem (404): ',
  ],
];

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function withoutBase(text: string): string {
  return text.split(BASE).join('<base>');
}

function leaksIn(texts: string[]): string[] {
  return texts
    .map(withoutBase)
    .filter(
      (text) =>
        text.includes('https://') ||
        text.includes(MEDIA_HOST + '/') ||
        text.includes('casaco vermelho') ||
        text.includes('fala reservada'),
    );
}

const COVERED_TAGS = [
  '[COMFYDEPLOY]',
  '[DEEPDEEP]',
  '[FACE_SWAP]',
  '[KLING] mode=',
  '[NANO_BANANA]',
  '[SEEDREAM_PRO]',
  '[IMAGE] Body:',
  '[VEO] Body:',
  '[MOTION_CONTROL] Creating task',
  '[TTS]',
  '[TTS_INWORLD]',
  '[VOICE_CLONE]',
  '[WAVESPEED_OMNIHUMAN]',
  '[WAVESPEED_ANGLES]',
  '[WAVESPEED_LTX]',
  '[WAVESPEED_SEEDANCE]',
  '[WAN_ANIMATE]',
  '[WAN3_REF]',
  '[MINIMAX_H3_REF]',
];

describe('Fornecedores · higiene de log (VOS_LOG_REDACT)', () => {
  it('ligada: nenhuma linha com prompt, fala ou URL da mídia nos caminhos cobertos', async () => {
    await runGenerators({ VOS_LOG_REDACT: 'on' });

    for (const tag of COVERED_TAGS) {
      expect(lines.some((line) => line.startsWith(tag))).toBe(true);
    }
    expect(leaksIn(lines)).toEqual([]);
    expect(lines.find((l) => l.startsWith('[COMFYDEPLOY]'))).toContain(
      `prompt="len=${PROMPT.length} sha256=`,
    );
    expect(
      lines.find((l) => l.startsWith('[MOTION_CONTROL] Creating task')),
    ).toMatch(
      new RegExp(
        `imageUrl=${MEDIA_HOST}#[0-9a-f]{12} videoUrl=${MEDIA_HOST}#[0-9a-f]{12}`,
      ),
    );
  });

  it('ligada: erro de download da saída sem a URL (log e mensagem)', async () => {
    await runDownloads({ VOS_LOG_REDACT: 'on' });

    expect(thrown.length).toBe(4 + OTHER_DOWNLOADS.length);
    expect(leaksIn(lines)).toEqual([]);
    expect(leaksIn(thrown)).toEqual([]);
    for (const [, , , prefix] of OTHER_DOWNLOADS) {
      const host = prefix.includes('GCS')
        ? 'storage.googleapis.com'
        : MEDIA_HOST;
      expect(
        thrown.some((m) =>
          new RegExp(
            `^${escapeRe(prefix)}${escapeRe(host)}#[0-9a-f]{12}$`,
          ).test(m),
        ),
      ).toBe(true);
    }
    expect(
      thrown.some((m) =>
        m.startsWith(
          'Failed to download video from Kling (404): media.cliente.test#',
        ),
      ),
    ).toBe(true);
    expect(
      thrown.some((m) =>
        m.startsWith(
          'Failed to download video from WaveSpeed (404): media.cliente.test#',
        ),
      ),
    ).toBe(true);
  });

  it.each([
    ['ausente', {}],
    ['off', { VOS_LOG_REDACT: 'off' }],
  ])(
    'desligada (%s): linhas e mensagens iguais às de hoje',
    async (_label, config) => {
      await runGenerators(config as Record<string, string>);

      expect(lines.find((l) => l.startsWith('[COMFYDEPLOY]'))).toMatch(
        new RegExp(`prompt="${PROMPT}"$`),
      );
      expect(lines).toContain(
        `[MOTION_CONTROL] Creating task: mode=720p imageUrl=${IMAGE_URL} videoUrl=${VIDEO_URL} prompt="${PROMPT}"`,
      );
      expect(lines).toContain(
        `[DEEPDEEP] gen-e01 iniciando — input=${IMAGE_URL}`,
      );
      expect(lines).toContain(
        `[FACE_SWAP] Creating task: resolution=720p sourceImage=${IMAGE_URL} targetImage=${input.targetImageUrl}`,
      );
      expect(lines).toContain(
        `[VOICE_CLONE] gen=gen-e01 audio=${AUDIO_URL} language=pt text="${SPEECH.slice(0, 80)}"`,
      );
      expect(lines).toContain(
        `[WAVESPEED_ANGLES] gen=gen-e01 h=0 v=0 d=1 image=${IMAGE_URL.slice(0, 60)}`,
      );
      expect(lines).toContain(
        `[WAN_ANIMATE] gen=gen-e01 mode=replace resolution=720p prompt="${PROMPT.slice(0, 80)}"`,
      );
      expect(lines.find((l) => l.startsWith('[VEO] Body:'))).toBe(
        `[VEO] Body: ${JSON.stringify({ prompt: PROMPT, imageUrls: '[1 URL(s)]', callBackUrl: `https://${MEDIA_HOST}/cb` })}`,
      );
      for (const tag of [
        '[NANO_BANANA]',
        '[KLING] mode=',
        '[WAVESPEED_LTX]',
        '[WAN3_REF]',
        '[MINIMAX_H3_REF]',
      ]) {
        expect(lines.find((l) => l.startsWith(tag))).toContain(
          `prompt="${PROMPT}"`,
        );
      }
      expect(lines.find((l) => l.startsWith('[IMAGE] Body:'))).toContain(
        PROMPT,
      );
    },
  );

  it('desligada: erro de download da saída igual ao de hoje', async () => {
    await runDownloads({});

    for (const [, , args, prefix] of OTHER_DOWNLOADS) {
      const url = prefix.includes('GCS') ? GCS_HTTPS : String(args[0]);
      expect(thrown).toContain(`${prefix}${url}`);
    }

    expect(thrown).toContain(
      `Failed to download video from Kling (404): ${VIDEO_URL}`,
    );
    expect(thrown).toContain(
      `Failed to download video from WaveSpeed (404): ${VIDEO_URL}`,
    );
    expect(lines).toContain(
      `[SEEDREAM_PRO] Download failed (404): ${VIDEO_URL}`,
    );
    expect(lines).toContain(
      `Failed to download audio from WaveSpeed status=404 url=${VIDEO_URL}`,
    );
  });
});
