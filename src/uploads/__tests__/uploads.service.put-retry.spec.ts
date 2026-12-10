import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Logger } from '@nestjs/common';
import {
  isRetryableStorageError,
  STORAGE_PUT_RETRY_DELAYS_MS,
  STORAGE_PUT_RETRY_WINDOW_MS,
  UploadsService,
} from '../uploads.service';

/** Erro como o SDK entrega: mensagem + status da resposta em `$metadata`. */
function storageError(message: string, httpStatusCode?: number): Error {
  return Object.assign(
    new Error(message),
    httpStatusCode === undefined ? {} : { $metadata: { httpStatusCode } },
  );
}

/** Resposta em texto puro no lugar do XML (o caso de 10/12/2026: "char 'e' is not expected.:1:1"). */
const plainTextReply = (status?: number): Error =>
  storageError("char 'e' is not expected.:1:1", status);

describe('UploadsService: novas tentativas de envio', () => {
  let send: jest.SpyInstance;
  let service: UploadsService;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    send = jest.spyOn(S3Client.prototype, 'send');
    service = new UploadsService({
      get: (key: string, fallback?: string) =>
        (
          ({
            S3_ENDPOINT: 'https://s3.exemplo.com',
            S3_BUCKET_NAME: 'ai-generations',
            S3_PUBLIC_URL: 'https://cdn.exemplo.com',
          }) as Record<string, string>
        )[key] ?? fallback,
    } as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const upload = () =>
    service.uploadBufferPublic(
      Buffer.from('foto'),
      'inputs/gen-1',
      'input_1.jpg',
      'image/jpeg',
    );

  /** Roda o envio deixando passar todas as esperas; devolve o erro em vez de lançar. */
  async function run(): Promise<{ url?: string; error?: unknown }> {
    const outcome = upload().then(
      ({ publicUrl }) => ({ url: publicUrl }),
      (error: unknown) => ({ error }),
    );
    await jest.advanceTimersByTimeAsync(60_000);
    return outcome;
  }

  it('resposta em texto puro com status fora do padrão: tenta de novo e entrega', async () => {
    send
      .mockRejectedValueOnce(plainTextReply(520))
      .mockResolvedValueOnce({});

    const { url, error } = await run();

    expect(error).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
    const [first, second] = send.mock.calls.map(([command]) => command);
    expect(first).toBeInstanceOf(PutObjectCommand);
    // a mesma chave: a segunda tentativa não deixa arquivo duplicado
    expect(second.input.Key).toBe(first.input.Key);
    expect(second.input.Body).toEqual(Buffer.from('foto'));
    expect(url).toBe(`https://cdn.exemplo.com/${first.input.Key}`);
  });

  it('queda de rede (sem status) também repete', async () => {
    send
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockRejectedValueOnce(new Error('socket hang up'))
      .mockResolvedValueOnce({});

    const { error } = await run();

    expect(error).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('desiste depois da última tentativa e devolve o erro original', async () => {
    const failure = plainTextReply(503);
    send.mockRejectedValue(failure);

    const { error } = await run();

    expect(error).toBe(failure);
    expect(send).toHaveBeenCalledTimes(STORAGE_PUT_RETRY_DELAYS_MS.length + 1);
  });

  it.each([400, 402, 403, 404, 413])(
    'recusa definitiva (%i) não repete',
    async (status) => {
      send.mockRejectedValue(storageError('recusado', status));

      const { error } = await run();

      expect((error as Error).message).toBe('recusado');
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it('storage que demora para falhar não repete: o pedido não pode ficar preso nele', async () => {
    const failure = plainTextReply(524);
    send.mockImplementation(async () => {
      jest.setSystemTime(Date.now() + STORAGE_PUT_RETRY_WINDOW_MS + 1);
      throw failure;
    });

    const { error } = await run();

    expect(error).toBe(failure);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('o envio que deu certo de primeira não espera nem repete', async () => {
    send.mockResolvedValue({});

    const { error } = await run();

    expect(error).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('status pode vir só na resposta crua; 408 e 429 repetem', () => {
    expect(isRetryableStorageError({ $response: { statusCode: 403 } })).toBe(false);
    expect(isRetryableStorageError({ $response: { statusCode: 524 } })).toBe(true);
    expect(isRetryableStorageError(storageError('x', 408))).toBe(true);
    expect(isRetryableStorageError(storageError('x', 429))).toBe(true);
    expect(isRetryableStorageError(null)).toBe(true);
  });
});
