import { createServer, Server } from 'http';
import * as https from 'https';
import { AddressInfo } from 'net';
import { Readable } from 'stream';
import { AddressNotAllowedError, ResponseTooLargeError, fetchPublic, isPublicAddress, readBodyUpTo } from '../public-fetch';

jest.mock('dns', () => ({ ...jest.requireActual('dns'), lookup: jest.fn() }));
const lookup = jest.requireMock('dns').lookup as jest.Mock;
const resolvesTo = (...addresses: string[]) =>
  lookup.mockImplementation((_host, _options, callback) => callback(null, addresses.map((address) => ({ address, family: 4 }))));

describe('isPublicAddress', () => {
  it.each(['8.8.8.8', '187.53.104.47', '172.15.0.1', '172.32.0.1', '2606:4700::1111'])('público: %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });
  it.each([
    '127.0.0.1', '10.0.0.5', '172.17.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
    '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '2002:7f00:1::', 'nada',
  ])('recusado: %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });
});

describe('fetchPublic', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    lookup.mockReset();
  });

  /** respostas de https.request, na ordem */
  const answers = (...list: Array<{ status: number; location?: string; body?: string }>) => {
    const queue = [...list];
    return jest.spyOn(https, 'request').mockImplementation(((_url: URL, _options: unknown, onResponse: (message: unknown) => void) => {
      const next = queue.length > 1 ? queue.shift()! : queue[0];
      const message = Object.assign(Readable.from([Buffer.from(next.body ?? 'x')]), { statusCode: next.status, headers: { location: next.location } });
      const request = { on: () => request, end: () => void setImmediate(() => onResponse(message)) };
      return request;
    }) as never);
  };

  it.each([
    'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest',
    'file:///etc/passwd', 'ftp://exemplo.com/a', 'https://user:senha@exemplo.com/', 'lixo',
  ])('não chega a pedir %s', async (url) => {
    await expect(fetchPublic(url)).rejects.toBeInstanceOf(AddressNotAllowedError);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('recusa nome que aponta para dentro da rede, mesmo com um endereço público junto, sem abrir conexão', async () => {
    let connections = 0;
    const inside = createServer((_req, res) => res.end('segredo')).on('connection', () => connections++);
    await new Promise<void>((resolve) => inside.listen(0, '127.0.0.1', resolve));
    const url = `http://theaimodelab_redis:${(inside.address() as AddressInfo).port}/`;
    resolvesTo('127.0.0.1');
    await expect(fetchPublic(url)).rejects.toBeInstanceOf(AddressNotAllowedError);
    resolvesTo('8.8.8.8', '10.0.0.2');
    await expect(fetchPublic(url)).rejects.toBeInstanceOf(AddressNotAllowedError);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(connections).toBe(0);
    await new Promise((resolve) => inside.close(resolve));
  });

  it('segue redirecionamento público e para no que volta para dentro', async () => {
    const request = answers({ status: 302, location: '/b.png' }, { status: 200, body: 'foto' });
    const response = await fetchPublic('https://loja.com/a.png');
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe('foto');
    expect(String(request.mock.calls[1][0])).toBe('https://loja.com/b.png');
    request.mockRestore();

    const inward = answers({ status: 302, location: 'http://127.0.0.1:6379/' });
    await expect(fetchPublic('https://loja.com/a.png')).rejects.toBeInstanceOf(AddressNotAllowedError);
    expect(inward).toHaveBeenCalledTimes(1);
    inward.mockRestore();

    answers({ status: 302, location: '/sempre' });
    await expect(fetchPublic('https://loja.com/a.png')).rejects.toBeInstanceOf(AddressNotAllowedError);
  });
});

describe('readBodyUpTo', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((req, res) => {
      // sem content-length: o teto tem que valer pelo que chega
      for (let i = 0; i < Number(req.url?.slice(1)); i++) res.write(Buffer.alloc(1024, 1));
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  it('lê inteiro dentro do teto e para quando passa', async () => {
    expect((await readBodyUpTo(await fetch(`${base}/3`), 3 * 1024)).length).toBe(3 * 1024);
    await expect(readBodyUpTo(await fetch(`${base}/4`), 3 * 1024)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });
});

