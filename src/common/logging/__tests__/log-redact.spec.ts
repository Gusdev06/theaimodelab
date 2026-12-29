import { createHash } from 'node:crypto';
import {
  LOG_REDACT_FLAG,
  logBody,
  logPrompt,
  logRedactOn,
  logUrl,
  redactUrlText,
} from '../log-redact';

const config = (value?: string) => ({
  get: jest.fn((key: string, fallback: string) =>
    key === LOG_REDACT_FLAG && value !== undefined ? value : fallback,
  ),
});
const sha12 = (text: string) =>
  createHash('sha256').update(text).digest('hex').slice(0, 12);

const PROMPT = 'mulher na praia com chapéu de palha E01';
const URL_PRIVADA = 'https://media.cliente.test/uploads/foto.jpg?token=segredo';

describe('log-redact (VOS_LOG_REDACT)', () => {
  describe('chave', () => {
    it('só "on" liga; ausente, "off", outro valor ou sem ConfigService = desligada', () => {
      expect(logRedactOn(config('on'))).toBe(true);
      expect(logRedactOn(config())).toBe(false);
      expect(logRedactOn(config('off'))).toBe(false);
      expect(logRedactOn(config('true'))).toBe(false);
      expect(logRedactOn(undefined)).toBe(false);
      expect(logRedactOn({} as never)).toBe(false);
    });

    it('lê a chave a cada chamada (troca sem reiniciar)', () => {
      const values: Record<string, string> = {};
      const live = {
        get: (key: string, fallback: string) => values[key] ?? fallback,
      };
      expect(logPrompt(live, PROMPT)).toBe(PROMPT);
      values[LOG_REDACT_FLAG] = 'on';
      expect(logPrompt(live, PROMPT)).toBe(
        `len=${PROMPT.length} sha256=${sha12(PROMPT)}`,
      );
    });
  });

  describe('desligada = interpolação de hoje', () => {
    const off = config('off');
    it.each([[PROMPT], [''], [undefined], [null], [42]])(
      'logPrompt(%p) === `${valor}`',
      (value) => {
        expect(logPrompt(off, value)).toBe(`${value}`);
      },
    );
    it('corta igual ao .slice de hoje', () => {
      expect(logPrompt(off, PROMPT, 10)).toBe(PROMPT.slice(0, 10));
      expect(logUrl(off, URL_PRIVADA, 20)).toBe(URL_PRIVADA.slice(0, 20));
    });
    it('logUrl e logBody iguais a hoje', () => {
      expect(logUrl(off, URL_PRIVADA)).toBe(URL_PRIVADA);
      expect(logUrl(off, undefined)).toBe('undefined');
      const body = {
        prompt: PROMPT,
        imageUrls: '[1 URL(s)]',
        nested: { url: URL_PRIVADA },
        n: 3,
        missing: undefined,
      };
      expect(logBody(off, body)).toBe(JSON.stringify(body));
    });
  });

  describe('ligada', () => {
    const on = config('on');
    it('pedido vira tamanho + sha256 de 12 hex, do texto inteiro (mesmo com corte)', () => {
      const expected = `len=${PROMPT.length} sha256=${sha12(PROMPT)}`;
      expect(logPrompt(on, PROMPT)).toBe(expected);
      expect(logPrompt(on, PROMPT, 10)).toBe(expected);
      expect(logPrompt(on, '')).toBe('len=0');
      expect(logPrompt(on, undefined)).toBe('len=0');
    });

    it('URL vira host + sha256 curto, sem caminho nem token', () => {
      const out = logUrl(on, URL_PRIVADA, 60);
      expect(out).toBe(`media.cliente.test#${sha12(URL_PRIVADA)}`);
      expect(out).not.toContain('https://');
      expect(out).not.toContain('segredo');
      expect(redactUrlText('generations/abc/foto.jpg')).toMatch(
        /^sem-host#[0-9a-f]{12}$/,
      );
      expect(redactUrlText('data:image/png;base64,AAAA')).toMatch(
        /^sem-host#[0-9a-f]{12}$/,
      );
      expect(logUrl(on, undefined)).toBe('undefined');
    });

    it('corpo: mantém chaves e números; URL e texto de pedido viram hash', () => {
      const body = {
        model: 'veo3_fast',
        prompt: PROMPT,
        aspect_ratio: '9:16',
        duration: 5,
        imageUrls: '[1 URL(s)]',
        callBackUrl: 'https://api.exemplo.test/cb?x=1',
        input: {
          negative_prompt: 'texto feio',
          reference_image_urls: [URL_PRIVADA],
          first_frame: 'x'.repeat(500),
        },
      };
      const out = logBody(on, body);
      const parsed = JSON.parse(out) as Record<string, unknown>;
      expect(parsed.model).toBe('veo3_fast');
      expect(parsed.aspect_ratio).toBe('9:16');
      expect(parsed.duration).toBe(5);
      expect(parsed.imageUrls).toBe('[1 URL(s)]');
      expect(parsed.prompt).toBe(
        `len=${PROMPT.length} sha256=${sha12(PROMPT)}`,
      );
      expect(out).not.toContain('https://');
      expect(out).not.toContain(PROMPT);
      expect(out).not.toContain('texto feio');
      expect(out).not.toContain('xxxxxxxxxx');
      expect(
        (parsed.input as Record<string, unknown[]>).reference_image_urls[0],
      ).toBe(`media.cliente.test#${sha12(URL_PRIVADA)}`);
    });
  });
});
