import { lookup } from 'dns';
import * as http from 'http';
import * as https from 'https';
import { BlockList, LookupFunction, isIP } from 'net';
import { Readable } from 'stream';

const MAX_REDIRECTS = 3;

const RESERVED = new BlockList();
const RESERVED_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
for (const [network, prefix] of RESERVED_V4) RESERVED.addSubnet(network, prefix, 'ipv4');

/** Só 2000::/3 é internet pública em IPv6; dentro dela saem os túneis que carregam um IPv4 qualquer e a faixa de exemplo. */
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
const RESERVED_V6 = new BlockList();
RESERVED_V6.addSubnet('2001::', 23, 'ipv6');
RESERVED_V6.addSubnet('2001:db8::', 32, 'ipv6');
RESERVED_V6.addSubnet('2002::', 16, 'ipv6');

export function isPublicAddress(address: string): boolean {
  const kind = isIP(address);
  if (kind === 4) return !RESERVED.check(address, 'ipv4');
  if (kind === 6) return GLOBAL_V6.check(address, 'ipv6') && !RESERVED_V6.check(address, 'ipv6');
  return false;
}

export class AddressNotAllowedError extends Error {
  constructor() {
    super('address not allowed');
    this.name = 'AddressNotAllowedError';
  }
}

export class ResponseTooLargeError extends Error {
  constructor() {
    super('response too large');
    this.name = 'ResponseTooLargeError';
  }
}

/**
 * Resolução de nome da própria conexão: o endereço conferido é o mesmo em que se conecta. Conferir antes e deixar o
 * cliente HTTP resolver de novo permitia responder público na 1ª vez e interno na 2ª.
 */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 0);
    if (!addresses.length || addresses.some((entry) => !isPublicAddress(entry.address))) return callback(new AddressNotAllowedError(), '', 0);
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

function requestOnce(url: URL, signal?: AbortSignal): Promise<Response> {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new AddressNotAllowedError();
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // endereço em número não passa pelo lookup
  if (isIP(host) && !isPublicAddress(host)) throw new AddressNotAllowedError();
  const client = url.protocol === 'https:' ? https : http;
  const headers = { accept: '*/*', 'accept-encoding': 'identity', 'user-agent': 'Mozilla/5.0 (compatible; TheAiModelLab/1.0)' };
  return new Promise((resolve, reject) => {
    client
      .request(url, { headers, lookup: publicLookup, signal }, (message) => {
        const status = message.statusCode ?? 502;
        const bodyless = status === 204 || status === 205 || (status >= 300 && status < 400);
        if (bodyless) message.destroy();
        const replyHeaders = new Headers();
        for (const name of ['content-type', 'content-length', 'location']) {
          const value = message.headers[name];
          if (typeof value === 'string') replyHeaders.set(name, value);
        }
        resolve(new Response(bodyless ? null : (Readable.toWeb(message) as ReadableStream), { status, headers: replyHeaders }));
      })
      .on('error', reject)
      .end();
  });
}

/** Busca um endereço informado pela cliente. Confere o destino em cada salto, inclusive nos redirecionamentos. */
export async function fetchPublic(rawUrl: string, signal?: AbortSignal): Promise<Response> {
  if (!URL.canParse(rawUrl)) throw new AddressNotAllowedError();
  let url = new URL(rawUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await requestOnce(url, signal);
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) return response;
    if (!URL.canParse(location, url)) throw new AddressNotAllowedError();
    url = new URL(location, url);
  }
  throw new AddressNotAllowedError();
}

/** Lê o corpo até `maxBytes`; passou disso, para de baixar. */
export async function readBodyUpTo(response: Response, maxBytes: number): Promise<Buffer> {
  if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
    await response.body?.cancel();
    throw new ResponseTooLargeError();
  }
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw new ResponseTooLargeError();
    }
    chunks.push(value);
  }
}
