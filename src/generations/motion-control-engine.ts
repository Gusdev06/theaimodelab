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
 * O Wan cobra por segundo do vídeo de entrada (mínimo de 3 s) e não tem geração grátis.
 */
export type MotionControlEngine = 'kling' | 'wan-replace' | 'wan-animate' | 'wan3-reference';
export const MOTION_CONTROL_ENGINES: readonly MotionControlEngine[] = ['kling', 'wan-replace', 'wan-animate', 'wan3-reference'];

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
 * (regra de preço da plataforma), arredondado para cima no múltiplo de 5.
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
/**
 * Créditos por segundo com a kie ligada: custo da kie × 3.333, arredondado no múltiplo de 5. A reserva na WaveSpeed
 * ainda fica acima do piso de 15% no crédito mais barato (US$ 0,0005): 720p 210 cr = US$ 0,105/s × 0,08 (24%);
 * 480p 100 cr = US$ 0,05/s × 0,04 (20%).
 */
export const WAN_ANIMATE_KIE_CREDITS_PER_SECOND: Readonly<Partial<Record<Resolution, number>>> = {
  [Resolution.RES_480P]: 100,
  [Resolution.RES_720P]: 210,
};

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
  /** modo do Wan 2.2 Animate; null no Kling e no Wan 3.0 */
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
export function wanAnimateCredits(resolution: Resolution, durationSeconds: number, options: { kie?: boolean } = {}): number {
  const table = options.kie ? WAN_ANIMATE_KIE_CREDITS_PER_SECOND : WAN_ANIMATE_CREDITS_PER_SECOND;
  const perSecond = table[resolution] ?? table[Resolution.RES_720P]!;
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
