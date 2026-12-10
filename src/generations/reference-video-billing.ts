/**
 * Vídeo de referência do Seedance: o provedor conta os segundos do vídeo enviado junto com os do vídeo gerado, então
 * a cobrança também conta (a mesma regra que o Wan 3.0 já segue em `wan3BilledSeconds`). Cada modelo aceita até um
 * teto de segundos de referência; o que passa dele não é contado.
 *
 * `BILL_REFERENCE_VIDEO_SECONDS=off` volta a cobrar só a saída, sem deploy de código.
 */
const REFERENCE_VIDEO_MAX_SECONDS: Readonly<Record<string, number>> = {
  SEEDANCE_2: 15,
  SEEDANCE_2_5: 30,
};

/** Segundos de referência que entram na conta; 0 = modelo sem essa regra, pedido sem vídeo ou interruptor desligado. */
export function billedReferenceSeconds(
  modelVariant: string | null | undefined,
  referenceVideoSeconds: number | null | undefined,
  flag: string | undefined = process.env.BILL_REFERENCE_VIDEO_SECONDS,
): number {
  if ((flag ?? '').trim().toLowerCase() === 'off') return 0;
  const maxSeconds = modelVariant ? REFERENCE_VIDEO_MAX_SECONDS[modelVariant] : undefined;
  if (!maxSeconds || !referenceVideoSeconds || !Number.isFinite(referenceVideoSeconds) || referenceVideoSeconds <= 0) return 0;
  return Math.min(maxSeconds, Math.ceil(referenceVideoSeconds));
}
