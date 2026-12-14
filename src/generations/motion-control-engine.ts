import { BadRequestException } from '@nestjs/common';
import { Resolution } from '@prisma/client';

/**
 * Motores do POST /generations/motion-control.
 *
 * - `kling` (padrão, como sempre foi): Kling 2.6 Motion Control na kie. A pessoa da FOTO faz o movimento do vídeo,
 *   no cenário do vídeo (`character_orientation: video`). Provedor com filtro: cena adulta é recusada.
 * - `wan-replace`: Wan 2.2 Animate na WaveSpeed, modo `replace`. A pessoa do VÍDEO é trocada pela da foto e todo o
 *   resto fica (movimento, cenário, câmera, luz). É a "troca de pessoa" que o Genspicy vende.
 * - `wan-animate`: Wan 2.2 Animate, modo `animate`. A foto ganha o movimento e as expressões do vídeo (o cenário é o
 *   da foto).
 *
 * - `head-swap`: só a cabeça da pessoa do vídeo vira a da foto; roupa, corpo, cenário, câmera e som ficam (ver
 *   HEAD_SWAP_SLUG).
 *
 * O Wan cobra por segundo do vídeo de entrada (mínimo de 3 s) e não tem geração grátis.
 */
export type MotionControlEngine = 'kling' | 'wan-replace' | 'wan-animate' | 'wan3-reference' | 'head-swap';
export const MOTION_CONTROL_ENGINES: readonly MotionControlEngine[] = ['kling', 'wan-replace', 'wan-animate', 'wan3-reference', 'head-swap'];

/**
 * `wan3-reference`: Wan 3.0 reference-to-video na WaveSpeed. A foto entra como "Image 1" (quem) e o vídeo como
 * "Video 1" (movimento e cena); o modelo GERA a cena de novo com ela, em vez de trocar pixels. É o que o Genspicy
 * roda por baixo dos templates (workflow `wan3.0_r2v`/`seedance2`, lido do código deles em 30/10/2026). Cobra pela
 * soma do vídeo de referência (teto 15 s) com o vídeo de saída: US$ 0,05/s em 480p, 0,10 em 720p, 0,20 em 1080p.
 */
export const WAN3_REFERENCE_SLUG = 'wan3-reference';
export const WAN3_REFERENCE_MODEL_VARIANT = 'WAN3_REFERENCE';
export const WAN3_REFERENCE_MODEL = 'alibaba/wan-3.0/reference-to-video';
export const WAN3_REFERENCE_CREDITS_PER_SECOND: Readonly<Partial<Record<Resolution, number>>> = {
  [Resolution.RES_480P]: 170,
  [Resolution.RES_720P]: 335,
  [Resolution.RES_1080P]: 670,
};
/**
 * Wan 3.0 por referência também na kie (estudo de 05/12/2026, docs.kie.ai/market/wan/3-0-video): US$ 0,04/s em 480p,
 * 0,08 em 720p e 0,16 em 1080p (20% abaixo da WaveSpeed), cobrando também os segundos do vídeo de referência, como a
 * WaveSpeed. A kie tolera 18+ (`nsfw_checker: false`); a AUP da WaveSpeed de 28/09 proíbe explícito. Mesmo modelo para
 * i2v e referência: o modo sai dos campos enviados. Liga com `WAN3_REFERENCE_PROVIDER=kie`; falhou na kie = WaveSpeed.
 */
export const WAN3_REFERENCE_KIE_MODEL = 'wan/3-0-video';
/** Limites de arquivo da kie no Wan 3.0: foto até 20 MB, vídeo até 100 MB; desconhecido não barra (a kie recusa e cai). */
export const WAN3_REFERENCE_KIE_MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const WAN3_REFERENCE_KIE_MAX_VIDEO_BYTES = 100 * 1024 * 1024;
/**
 * Créditos por segundo com a kie ligada: custo da kie × 3.333, arredondado no múltiplo de 5. No crédito mais barato
 * (US$ 0,0005) a kie dá ~41% de margem e a reserva na WaveSpeed ~25%, acima do piso de 15%: 720p 270 cr =
 * US$ 0,135/s × 0,08 kie / 0,10 WaveSpeed; 480p 135 cr = US$ 0,0675/s × 0,04 / 0,05; 1080p 535 cr = US$ 0,2675/s ×
 * 0,16 / 0,20.
 */
export const WAN3_REFERENCE_KIE_CREDITS_PER_SECOND: Readonly<Partial<Record<Resolution, number>>> = {
  [Resolution.RES_480P]: 135,
  [Resolution.RES_720P]: 270,
  [Resolution.RES_1080P]: 535,
};

/** O Wan 3.0 por referência vai à kie? Só com o interruptor de ambiente; qualquer outro valor = WaveSpeed. */
export function wan3ReferenceOnKie(provider: string | undefined | null): boolean {
  return (provider ?? '').trim().toLowerCase() === 'kie';
}

/** A kie aceita estes arquivos? Tamanho desconhecido passa (a kie recusa no createTask e a troca cai na WaveSpeed). */
export function fitsWan3ReferenceKie(videoBytes: number | undefined, imageBytes: number | undefined): boolean {
  const videoOk = typeof videoBytes !== 'number' || videoBytes <= WAN3_REFERENCE_KIE_MAX_VIDEO_BYTES;
  const imageOk = typeof imageBytes !== 'number' || imageBytes <= WAN3_REFERENCE_KIE_MAX_IMAGE_BYTES;
  return videoOk && imageOk;
}

/**
 * A WaveSpeed lê "Image 1"/"Video 1"; a kie lê "Image1"/"Video1" (sem espaço, docs.kie.ai). Troca só os marcadores,
 * o resto do texto fica igual.
 */
export function wan3PromptForKie(prompt: string): string {
  return prompt.replace(/\b(Image|Video|Audio)\s+(\d{1,2})\b/g, '$1$2');
}

/** o Wan 3.0 lê no máximo 15 s de vídeo de referência e gera de 2 a 30 s */
export const WAN3_REFERENCE_MAX_INPUT_SECONDS = 15;
export const WAN3_REFERENCE_MIN_OUTPUT_SECONDS = 2;
/**
 * Pessoas a mais na cena (casal e trio): a foto principal é "Image 1"; estas viram "Image 2" e "Image 3". A
 * WaveSpeed aceita até 10 referências, mas a cena dos templates tem no máximo 3 pessoas.
 */
export const WAN3_REFERENCE_MAX_EXTRA_IMAGES = 2;
/** Com 2 ou 3 pessoas o texto precisa dizer o papel de cada uma: mais longo que a orientação curta do Wan 2.2. */
export const WAN3_REFERENCE_PROMPT_MAX_LENGTH = 1500;

/**
 * Voz da modelo no Wan 3.0 (só na kie: `reference_audio_urls`, docs.kie.ai/market/wan/3-0-video, 1 a 15 s, wav/mp3,
 * até 15 MB). Sonda de 05/12/2026: a voz seguiu a referência (202 Hz na saída × 199 Hz da voz × 276 Hz do clipe), a
 * frase pedida saiu limpa em PT e o áudio não entrou na conta da kie (o crédito não muda). A WaveSpeed não recebe a voz:
 * na reserva o vídeo sai com a fala pedida e a voz que o modelo escolher.
 */
export const WAN3_VOICE_MIN_SECONDS = 1;
/** corte com folga abaixo dos 15 s da kie */
export const WAN3_VOICE_MAX_SECONDS = 14.5;
/** arquivo como chegou do celular (m4a, mp3, wav, ogg); vai à kie convertido em WAV curto */
export const WAN3_VOICE_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const WAN3_SPEECH_MAX_LENGTH = 300;

/**
 * Junta ao texto do Wan 3.0 a voz ("Audio 1") e a frase que ela fala. Sem voz e sem frase, o texto fica igual.
 * Aspas da frase viram simples para não quebrar a citação.
 */
export function wan3VoicePrompt(base: string, options: { voice: boolean; speechText?: string | null }): string {
  const speech = options.speechText?.replace(/["“”]/g, "'").replace(/\s+/g, ' ').trim() || null;
  if (!options.voice && !speech) return base;
  const voice = options.voice ? ' with the exact voice, accent and tone of Audio 1' : '';
  const line = speech ? `, saying exactly: "${speech}" (in the language it is written in)` : '';
  return `${base} She speaks${voice}${line}. Only her voice is heard, no other person speaks.`;
}

/** Interruptor do admin (/admin/modelos) e o que o site lê em GET /models/videos para mostrar a opção. */
export const WAN_ANIMATE_SLUG = 'wan-animate';
/** Variante de cobrança (calculateGenerationCost) e o que o site manda em POST /credits/estimate. */
export const WAN_ANIMATE_MODEL_VARIANT = 'WAN_ANIMATE';
export const WAN_ANIMATE_MODEL = 'wavespeed-ai/wan-2.2/animate';

/**
 * Créditos por segundo: custo da WaveSpeed (US$ 0,04/s em 480p, US$ 0,08/s em 720p, conferido em 30/10/2026) × 3.333
 * (regra de preço da plataforma), arredondado para cima no múltiplo de 5. O preço é um só, na kie ou na WaveSpeed
 * (dono, 11/12/2026): custo × 3.333 é o piso, e fornecedor mais barato não baixa o preço que a cliente já conhece.
 */
export const WAN_ANIMATE_CREDITS_PER_SECOND: Readonly<Partial<Record<Resolution, number>>> = {
  [Resolution.RES_480P]: 135,
  [Resolution.RES_720P]: 270,
};
/**
 * Wan 2.2 Animate `replace` também na kie (TKT-245, preço conferido em 10/11/2026 em kie.ai/wan-animate): US$ 0,0625/s
 * em 720p e US$ 0,03/s em 480p, contra 0,08 e 0,04 da WaveSpeed. Só aceita vídeo e foto de até 10 MB cada; acima
 * disso, ou se a kie falhar, a troca vai à WaveSpeed. Liga com `WAN_ANIMATE_PROVIDER=kie` (depois de 1 teste 18+ real).
 */
export const WAN_ANIMATE_KIE_MODEL = 'wan/2-2-animate-replace';
export const WAN_ANIMATE_KIE_MAX_BYTES = 10 * 1024 * 1024;

/** A troca vai à kie? Só com o interruptor de ambiente; qualquer outro valor = WaveSpeed, como hoje. */
export function wanAnimateOnKie(provider: string | undefined | null): boolean {
  return (provider ?? '').trim().toLowerCase() === 'kie';
}

/** A kie aceita estes arquivos (10 MB cada; tamanho desconhecido = não arrisca e vai à WaveSpeed). */
export function fitsWanAnimateKie(videoBytes: number | undefined, imageBytes: number | undefined): boolean {
  return (
    typeof videoBytes === 'number' && videoBytes > 0 && videoBytes <= WAN_ANIMATE_KIE_MAX_BYTES &&
    typeof imageBytes === 'number' && imageBytes > 0 && imageBytes <= WAN_ANIMATE_KIE_MAX_BYTES
  );
}

/** A WaveSpeed cobra no mínimo 3 s e arredonda o vídeo de entrada para o segundo inteiro de cima. */
export const WAN_ANIMATE_MIN_BILLED_SECONDS = 3;
/** O texto do Wan é uma orientação curta ("mesma roupa, sem mudar o fundo"); o resto vem da foto e do vídeo. */
export const WAN_ANIMATE_PROMPT_MAX_LENGTH = 600;

export function isWanEngine(engine: MotionControlEngine): boolean {
  return engine === 'wan-replace' || engine === 'wan-animate';
}

/**
 * `head-swap` ("Trocar só o rosto", bancada SFW de 14/12/2026): a cabeça da pessoa do vídeo vira a da foto e o resto
 * fica (roupa, corpo, mãos, cenário, câmera e o som do vídeo). Duas etapas na WaveSpeed: `video-head-swap` (cabeça e
 * cabelo) e um passe de `video-face-swap` por cima, que firma a identidade. Medido com SFace contra a foto nos 2 vídeos
 * da bancada (talking head e cena de avião com o rosto saindo do quadro): identidade mediana 0,77 e 0,73, cena fora do
 * rosto com SSIM 0,95 e 0,80. A troca de pessoa (Wan 2.2 replace) deu 0,78 e 0,52 de identidade, mas SSIM 0,37 e 0,55:
 * ela veste a roupa da foto e inventa o que não aparece nela, a queixa do dono de 14/12. Nasce desligado em
 * /admin/modelos. A WaveSpeed recusou a cabeça (a AUP dela proíbe explícito; rosto não achado) = a troca de pessoa
 * segue só na kie, pelo processador, sem cobrar de novo.
 */
export const HEAD_SWAP_SLUG = 'head-swap';
export const HEAD_SWAP_MODEL_VARIANT = 'HEAD_SWAP';
export const HEAD_SWAP_MODEL = 'wavespeed-ai/video-head-swap';
export const FACE_SWAP_VIDEO_MODEL = 'wavespeed-ai/video-face-swap';
/**
 * Créditos por segundo: custo das duas etapas × 3.333, no múltiplo de 5 de cima. Preços da WaveSpeed conferidos em
 * 14/12/2026 (POST /api/v3/model/price com 8 s): cabeça 480p US$ 0,04/s e 720p 0,08/s; rosto 0,01/s. 480p: 0,05 × 3.333
 * = 166,7 → 170; 720p: 0,09 × 3.333 = 300. No crédito mais barato (US$ 0,0005) a margem fica em 41% e 40%.
 */
export const HEAD_SWAP_CREDITS_PER_SECOND: Readonly<Partial<Record<Resolution, number>>> = {
  [Resolution.RES_480P]: 170,
  [Resolution.RES_720P]: 300,
};
/** As duas etapas cobram no mínimo 3 s do vídeo. */
export const HEAD_SWAP_MIN_BILLED_SECONDS = 3;
/**
 * Teto do vídeo de entrada: a cabeça levou de 7 a 9 min para 8 s na bancada. 15 s cabem na espera de 30 min pelo
 * provedor e na janela de 45 min do cron de gerações presas (que estornaria um vídeo que ainda vai sair).
 */
export const HEAD_SWAP_MAX_INPUT_SECONDS = 15;

export function isHeadSwapEngine(engine: MotionControlEngine): boolean {
  return engine === 'head-swap';
}

/** Preço do head-swap: segundos do vídeo de entrada (inteiros, mínimo 3) × créditos por segundo da resolução. */
export function headSwapCredits(resolution: Resolution, durationSeconds: number): number {
  const perSecond = HEAD_SWAP_CREDITS_PER_SECOND[resolution] ?? HEAD_SWAP_CREDITS_PER_SECOND[Resolution.RES_720P]!;
  const billed = Math.max(HEAD_SWAP_MIN_BILLED_SECONDS, Math.ceil(Number.isFinite(durationSeconds) ? durationSeconds : 0));
  return billed * perSecond;
}

/**
 * Tarefas já criadas no provedor para uma geração, guardadas em `parameters.provider_tasks`. A fila repete o job (2
 * tentativas): com o id guardado, a nova tentativa retoma a MESMA tarefa em vez de criar outra e pagar 2 vezes.
 * `head`/`face` = as duas etapas do head-swap na WaveSpeed; `kie` = a troca de pessoa (Wan 2.2) na kie.
 */
export type ProviderTaskKey = 'head' | 'face' | 'kie';
const PROVIDER_TASK_KEYS: readonly ProviderTaskKey[] = ['head', 'face', 'kie'];

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function providerTasksOf(parameters: unknown): Partial<Record<ProviderTaskKey, string>> {
  const tasks = plainObject(plainObject(parameters)?.provider_tasks);
  const result: Partial<Record<ProviderTaskKey, string>> = {};
  if (!tasks) return result;
  for (const key of PROVIDER_TASK_KEYS) {
    const value = tasks[key];
    if (typeof value === 'string' && value.length > 0 && value.length <= 200) result[key] = value;
  }
  return result;
}

/** `parameters` com o id da tarefa somado; o resto do JSON fica como estava. */
export function withProviderTask(parameters: unknown, key: ProviderTaskKey, taskId: string): Record<string, unknown> {
  return { ...(plainObject(parameters) ?? {}), provider_tasks: { ...providerTasksOf(parameters), [key]: taskId } };
}

export function isWan3Engine(engine: MotionControlEngine): boolean {
  return engine === 'wan3-reference';
}

/** Segundos cobrados no Wan 3.0: referência (até 15) + saída (mesma duração da referência, mínimo 2), inteiros para cima. */
export function wan3BilledSeconds(videoSeconds: number): { input: number; output: number } {
  const safe = Number.isFinite(videoSeconds) && videoSeconds > 0 ? videoSeconds : WAN3_REFERENCE_MIN_OUTPUT_SECONDS;
  const input = Math.min(WAN3_REFERENCE_MAX_INPUT_SECONDS, Math.max(1, Math.ceil(safe)));
  const output = Math.max(WAN3_REFERENCE_MIN_OUTPUT_SECONDS, input);
  return { input, output };
}

export function wan3ReferenceCredits(resolution: Resolution, videoSeconds: number, options: { kie?: boolean } = {}): number {
  const table = options.kie ? WAN3_REFERENCE_KIE_CREDITS_PER_SECOND : WAN3_REFERENCE_CREDITS_PER_SECOND;
  const perSecond = table[resolution] ?? table[Resolution.RES_720P]!;
  const { input, output } = wan3BilledSeconds(videoSeconds);
  return (input + output) * perSecond;
}

export interface MotionControlRequest {
  engine: MotionControlEngine;
  /** modo do Wan 2.2 Animate; null no Kling, no Wan 3.0 e no head-swap */
  mode: 'replace' | 'animate' | null;
  /** como vai ao provedor */
  resolution: '480p' | '720p' | '1080p';
  dbResolution: Resolution;
  /** só o Wan usa texto; no Kling o campo é ignorado, como antes */
  prompt: string | null;
  /** só no Wan 3.0: a frase que a modelo fala no vídeo (com ou sem a voz enviada) */
  speechText?: string | null;
}

/**
 * Lê motor, resolução e texto do pedido. O Kling continua aceitando só 720p/1080p e o Wan só 480p/720p: a combinação
 * errada é recusada antes de qualquer cobrança.
 */
export function resolveMotionControlRequest(dto: {
  engine?: string;
  resolution?: string;
  prompt?: string;
  extra_images?: unknown[];
  reference_audio?: string;
  voice_profile_id?: string;
  speech_text?: string;
}): MotionControlRequest {
  const engine = (dto.engine ?? 'kling') as MotionControlEngine;
  if (!MOTION_CONTROL_ENGINES.includes(engine)) {
    throw new BadRequestException(`Motor desconhecido: ${dto.engine}.`);
  }
  // voz e fala só existem no Wan 3.0: nos outros sumiriam em silêncio depois de cobrar
  if ((dto.reference_audio || dto.voice_profile_id || dto.speech_text?.trim()) && !isWan3Engine(engine)) {
    throw new BadRequestException('Voz da modelo e fala só valem no Wan 3.0 por referência.');
  }
  // só o Wan 3.0 leva mais de uma foto: nos outros a 2ª pessoa sumiria em silêncio depois de cobrar
  if (dto.extra_images?.length && !isWan3Engine(engine)) {
    throw new BadRequestException('Fotos de outras pessoas da cena só valem no Wan 3.0 por referência.');
  }
  if (isWan3Engine(engine)) {
    const resolution = dto.resolution ?? '720p';
    if (resolution !== '480p' && resolution !== '720p' && resolution !== '1080p') {
      throw new BadRequestException('O Wan 3.0 por referência gera em 480p, 720p ou 1080p.');
    }
    const prompt = dto.prompt?.replace(/\s+/g, ' ').trim().slice(0, WAN3_REFERENCE_PROMPT_MAX_LENGTH) || null;
    return {
      engine,
      mode: null,
      resolution,
      dbResolution: resolution === '480p' ? Resolution.RES_480P : resolution === '1080p' ? Resolution.RES_1080P : Resolution.RES_720P,
      prompt,
      speechText: dto.speech_text?.replace(/\s+/g, ' ').trim().slice(0, WAN3_SPEECH_MAX_LENGTH) || null,
    };
  }
  if (isHeadSwapEngine(engine)) {
    const resolution = dto.resolution ?? '720p';
    if (resolution !== '480p' && resolution !== '720p') {
      throw new BadRequestException('A troca só do rosto gera em 480p ou 720p.');
    }
    // a WaveSpeed não recebe texto (a cabeça e o rosto vêm da foto, o resto do vídeo): o texto que o site manda fica
    // só para o título da galeria ("Troca de pessoa"), como na troca de pessoa
    return {
      engine,
      mode: null,
      resolution,
      dbResolution: resolution === '480p' ? Resolution.RES_480P : Resolution.RES_720P,
      prompt: dto.prompt?.replace(/\s+/g, ' ').trim().slice(0, WAN_ANIMATE_PROMPT_MAX_LENGTH) || null,
    };
  }
  if (!isWanEngine(engine)) {
    const resolution = dto.resolution ?? '720p';
    if (resolution !== '720p' && resolution !== '1080p') {
      throw new BadRequestException('O Motion Control (Kling) gera em 720p ou 1080p.');
    }
    return {
      engine,
      mode: null,
      resolution,
      dbResolution: resolution === '1080p' ? Resolution.RES_1080P : Resolution.RES_720P,
      prompt: null,
    };
  }
  const resolution = dto.resolution ?? '720p';
  if (resolution !== '480p' && resolution !== '720p') {
    throw new BadRequestException('A troca de pessoa (Wan 2.2 Animate) gera em 480p ou 720p.');
  }
  const prompt = dto.prompt?.replace(/\s+/g, ' ').trim().slice(0, WAN_ANIMATE_PROMPT_MAX_LENGTH) || null;
  return {
    engine,
    mode: engine === 'wan-replace' ? 'replace' : 'animate',
    resolution,
    dbResolution: resolution === '480p' ? Resolution.RES_480P : Resolution.RES_720P,
    prompt,
  };
}

/** Preço do Wan 2.2 Animate: segundos do vídeo de entrada (inteiros, mínimo 3) × créditos por segundo da resolução. */
export function wanAnimateCredits(resolution: Resolution, durationSeconds: number): number {
  const perSecond = WAN_ANIMATE_CREDITS_PER_SECOND[resolution] ?? WAN_ANIMATE_CREDITS_PER_SECOND[Resolution.RES_720P]!;
  const billed = Math.max(WAN_ANIMATE_MIN_BILLED_SECONDS, Math.ceil(Number.isFinite(durationSeconds) ? durationSeconds : 0));
  return billed * perSecond;
}

/**
 * Wan 3.0 com a voz da cliente e sem a kie para aplicá-la: a geração falha (a fila tenta de novo e, no fim, estorna) em
 * vez de ir à WaveSpeed, que entregaria o vídeo com outra voz pelo mesmo preço. O motivo do provedor vai junto para a
 * classificação da falha (bloqueio de conteúdo continua reconhecido).
 */
export function wan3VoiceUnavailable(reason: string): Error {
  return new Error(`A voz da modelo não pôde ser aplicada agora e seus créditos voltam. Gere de novo ou tire a voz. (${reason})`);
}
