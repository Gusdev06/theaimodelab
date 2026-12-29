import { Logger } from '@nestjs/common';
import { GenerationProcessor } from '../generation.processor';

/**
 * TKT-734 (LOG-01): com VOS_LOG_REDACT=on, nenhuma linha de log do worker leva o texto do pedido, a fala nem a URL
 * da mídia da cliente. Desligada (ou ausente), cada linha sai igual a hoje.
 *
 * Os handlers rodam de verdade até a linha de log; depois dela todo fornecedor e todo serviço é um "buraco" que
 * rejeita, e o erro é engolido aqui: só o que foi para o Logger importa.
 */

const PROMPT =
  'mulher caminhando num parque ao entardecer com casaco vermelho E01';
const SPEECH = 'esta é a minha fala reservada para o teste E01';
const REFINED = 'pessoa caminhando num parque com casaco azul E01';
const MEDIA_HOST = 'media.cliente.test';
const IMAGE_URL = `https://${MEDIA_HOST}/uploads/foto-e01.jpg?token=abc`;
const VIDEO_URL = `https://${MEDIA_HOST}/uploads/video-e01.mp4`;
const AUDIO_URL = `https://${MEDIA_HOST}/uploads/audio-e01.mp3`;

const job = {
  generationId: 'gen-e01',
  userId: 'user-e01',
  creditsConsumed: 100,
  usedFreeGeneration: false,
  prompt: PROMPT,
  text: SPEECH,
  model: 'modelo-teste',
  resolvedModel: 'modelo-teste',
  modelId: 'modelo-teste',
  engine: 'kling',
  resolution: '720p',
  aspectRatio: '9:16',
  durationSeconds: 5,
  generateAudio: false,
  sampleCount: 1,
  hasInputImages: true,
  outputFormat: 'png',
  googleSearch: false,
  mode: 'normal',
  imageUrls: [IMAGE_URL],
  imageUrl: IMAGE_URL,
  videoUrl: VIDEO_URL,
  audioUrl: AUDIO_URL,
  sourceImageUrl: IMAGE_URL,
  targetImageUrl: `https://${MEDIA_HOST}/uploads/alvo-e01.jpg`,
  referenceImageUrls: [IMAGE_URL],
  referenceVideoUrls: [VIDEO_URL],
  referenceAudioUrls: [AUDIO_URL],
  videoList: [VIDEO_URL],
  hasVideoInput: true,
  firstFrameUrl: IMAGE_URL,
  lastImageUrl: IMAGE_URL,
  voiceId: 'voz-1',
  language: 'pt',
  speed: 1,
  nsfw: false,
};

/** Objeto que aceita qualquer acesso e rejeita qualquer chamada (fornecedor, upload, créditos...). */
function hole(): unknown {
  const target = function () {
    /* buraco */
  };
  return new Proxy(target, {
    get: (_t, prop) => (prop === 'then' ? undefined : hole()),
    apply: () => Promise.reject(new Error('parada do teste')),
  });
}

function setup(config: Record<string, string>) {
  const generation = {
    update: jest.fn(() => Promise.resolve({})),
    updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
    findUnique: jest.fn(() => Promise.resolve({ parameters: {} })),
    findFirst: jest.fn(() => Promise.resolve(null)),
  };
  const prisma = new Proxy(
    { generation },
    {
      get: (t, prop) =>
        prop in t ? (t as Record<string | symbol, unknown>)[prop] : hole(),
    },
  );
  const configService = {
    get: jest.fn((key: string, fallback?: string) => config[key] ?? fallback),
  };
  const promptEnhancer = {
    refinePromptForSafety: jest.fn(() => Promise.resolve(REFINED)),
  };
  const providers = Array.from({ length: 17 }, () => hole());
  const Ctor = GenerationProcessor as unknown as new (
    ...args: unknown[]
  ) => GenerationProcessor;
  const processor = new Ctor(
    prisma,
    hole(), // creditsService
    ...providers, // uploads + 16 fornecedores
    hole(), // generationEvents
    promptEnhancer,
    hole(), // plansService
    configService,
    hole(), // contentSafety
  );
  return { processor };
}

const HANDLERS = [
  ['processImage', '[IMAGE]'],
  ['processImageWithFallback', '[IMAGE_FALLBACK]'],
  ['processNanoBanana', '[NANO_BANANA]'],
  ['processTextToVideo', '[TEXT_TO_VIDEO]'],
  ['processImageToVideo', '[IMAGE_TO_VIDEO]'],
  ['processReferenceVideo', '[REFERENCE_VIDEO]'],
  ['processMotionControl', '[MOTION_CONTROL]'],
  ['processFaceSwap', '[FACE_SWAP]'],
  ['processTextToVideoKie', '[TEXT_TO_VIDEO_KIE]'],
  ['processImageToVideoKie', '[IMAGE_TO_VIDEO_KIE]'],
  ['processReferenceToVideoKie', '[REFERENCE_TO_VIDEO_KIE]'],
  ['processImageToVideoGrok', '[IMAGE_TO_VIDEO_GROK]'],
  ['processTextToVideoGrok', '[TEXT_TO_VIDEO_GROK]'],
  ['processOmniVideo', '[OMNI_VIDEO]'],
  ['processSeedanceVideo', '[SEEDANCE_VIDEO]'],
  ['processKlingImageToVideo', '[KLING_IMAGE_TO_VIDEO]'],
  ['processComfyDeployImageToVideo', '[COMFYDEPLOY_IMAGE_TO_VIDEO]'],
  ['processWavespeedImageToVideo', '[WAVESPEED_IMAGE_TO_VIDEO]'],
  [
    'processWavespeedSeedanceImageToVideo',
    '[WAVESPEED_SEEDANCE_IMAGE_TO_VIDEO]',
  ],
  ['processMinimaxH3TextToVideo', '[MINIMAX_H3_TEXT_TO_VIDEO]'],
  ['processMinimaxH3ImageToVideo', '[MINIMAX_H3_IMAGE_TO_VIDEO]'],
  ['processMinimaxH3ReferenceToVideo', '[MINIMAX_H3_REFERENCE_TO_VIDEO]'],
  ['processTalkingAvatar', '[TALKING_AVATAR]'],
  ['processTextToSpeech', '[TEXT_TO_SPEECH]'],
  ['processVoiceClone', '[VOICE_CLONE]'],
] as const;

const SPEECH_TAGS = new Set([
  '[TALKING_AVATAR]',
  '[TEXT_TO_SPEECH]',
  '[VOICE_CLONE]',
]);
const URL_ONLY_TAGS = new Set(['[MOTION_CONTROL]', '[FACE_SWAP]']);

let lines: string[] = [];
const LEVELS = ['log', 'warn', 'error', 'debug', 'verbose'] as const;

beforeEach(() => {
  lines = [];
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

async function runAll(config: Record<string, string>): Promise<void> {
  const { processor } = setup(config);
  const target = processor as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  for (const [method] of HANDLERS) {
    await target[method]({ ...job }).catch(() => undefined);
  }
  await target
    .retryWithRefinedPrompt(
      'gen-e01',
      PROMPT,
      () => Promise.resolve({ outputUrls: [], modelUsed: 'x' }),
      new Error('safety filter'),
    )
    .catch(() => undefined);
}

function lineFor(tag: string): string {
  const found = lines.find((line) => line.startsWith(`${tag} gen-e01`));
  if (!found) throw new Error(`linha ${tag} não chegou ao log`);
  return found;
}

describe('GenerationProcessor · higiene de log (VOS_LOG_REDACT)', () => {
  it('ligada: nenhuma linha com prompt, fala, URL da mídia ou https://', async () => {
    await runAll({ VOS_LOG_REDACT: 'on' });

    for (const [, tag] of HANDLERS) {
      const line = lineFor(tag);
      expect(line).toContain('gen-e01');
      if (!URL_ONLY_TAGS.has(tag)) {
        const sample = SPEECH_TAGS.has(tag) ? SPEECH : PROMPT;
        expect(line).toContain(`len=${sample.length} sha256=`);
      }
    }
    expect(
      lines.find((l) => l.startsWith('Retrying generation gen-e01')),
    ).toMatch(/original: "len=\d+ sha256=[0-9a-f]{12}"/);

    const leaks = lines.filter(
      (line) =>
        line.includes('https://') ||
        line.includes(MEDIA_HOST + '/') ||
        line.includes('casaco vermelho') ||
        line.includes('casaco azul') ||
        line.includes('fala reservada'),
    );
    expect(leaks).toEqual([]);
    // URL vira host + hash curto
    expect(lineFor('[MOTION_CONTROL]')).toMatch(
      new RegExp(
        `videoUrl=${MEDIA_HOST}#[0-9a-f]{12} imageUrl=${MEDIA_HOST}#[0-9a-f]{12}`,
      ),
    );
  });

  it.each([
    ['ausente', {}],
    ['off', { VOS_LOG_REDACT: 'off' }],
    ['valor estranho', { VOS_LOG_REDACT: 'true' }],
  ])('desligada (%s): cada linha igual à de hoje', async (_label, config) => {
    await runAll(config as Record<string, string>);

    for (const [, tag] of HANDLERS) {
      const line = lineFor(tag);
      if (URL_ONLY_TAGS.has(tag)) continue;
      const sample = SPEECH_TAGS.has(tag)
        ? `text="${SPEECH.slice(0, 80)}"`
        : `prompt="${PROMPT}"`;
      expect(line).toContain(sample);
    }
    expect(lineFor('[IMAGE]')).toBe(
      `[IMAGE] gen-e01 model=modelo-teste resolution=720p aspectRatio=9:16 hasInputImages=true prompt="${PROMPT}"`,
    );
    expect(lineFor('[MOTION_CONTROL]')).toBe(
      `[MOTION_CONTROL] gen-e01 engine=kling resolution=720p videoUrl=${VIDEO_URL} imageUrl=${IMAGE_URL}`,
    );
    expect(lineFor('[FACE_SWAP]')).toBe(
      `[FACE_SWAP] gen-e01 resolution=720p nsfw=false sourceImage=${IMAGE_URL} targetImage=${job.targetImageUrl}`,
    );
    expect(lineFor('[VOICE_CLONE]')).toBe(
      `[VOICE_CLONE] gen-e01 audio=${AUDIO_URL} language=pt text="${SPEECH}"`,
    );
    expect(lines).toContain(
      `Retrying generation gen-e01 with refined prompt — original: "${PROMPT}" → refined: "${REFINED}"`,
    );
  });
});
