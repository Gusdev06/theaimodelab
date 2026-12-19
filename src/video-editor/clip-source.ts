import * as fs from 'fs';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream } from 'stream/web';

/** Hosts de mídia da plataforma; o do bucket em uso entra pelo S3_PUBLIC_URL. */
const PLATFORM_MEDIA_HOSTS: readonly string[] = [
  'cdn.geraew.com.br',
  'qhyzgjzaboajsyzoghtk.supabase.co',
  'qhyzgjzaboajsyzoghtk.storage.supabase.co',
];

const MAX_REDIRECTS = 3;
const DOWNLOAD_TIMEOUT_MS = 120_000;

function isPlatformMediaHost(hostname: string): boolean {
  if (PLATFORM_MEDIA_HOSTS.includes(hostname)) return true;
  const bucketUrl = process.env.S3_PUBLIC_URL;
  return !!bucketUrl && URL.canParse(bucketUrl) && new URL(bucketUrl).hostname === hostname;
}

/** Só https, porta padrão, sem credencial na URL e em host de mídia da plataforma. null = recusada. */
export function parseClipSource(raw: string, base?: URL): URL | null {
  if (!URL.canParse(raw, base)) return null;
  const url = new URL(raw, base);
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  return isPlatformMediaHost(url.hostname) ? url : null;
}

/** Baixa o clipe direto para o disco, parando ao passar de `maxBytes`. Devolve os bytes gravados. */
export async function downloadClip(sourceUrl: string, filePath: string, maxBytes: number): Promise<number> {
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  let url = parseClipSource(sourceUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!url) throw new Error('clip source not allowed');
    const response = await fetch(url, { redirect: 'manual', signal });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = parseClipSource(location, url);
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`clip download returned ${response.status}`);
    }
    if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
      await response.body.cancel();
      throw new Error('clip too large');
    }
    let received = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > maxBytes) done(new Error('clip too large'));
        else done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body as ReadableStream), limiter, fs.createWriteStream(filePath), { signal });
    return received;
  }
  throw new Error('too many redirects');
}
