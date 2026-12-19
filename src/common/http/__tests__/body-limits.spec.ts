import * as express from 'express';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { JwtService } from '@nestjs/jwt';
import { bodyLimitFor, bodyParsers, signedInCheck } from '../body-limits';

const SECRET = 'segredo-de-teste';

describe('teto do corpo por rota (TKT-045)', () => {
  it.each([
    ['/api/v1/auth/login', '1mb'],
    ['/API/v1/Auth/login', '1mb'],
    ['/api/v1/webhooks/stripe', '1mb'],
    ['/api/v1/webhooks/asaas', '1mb'],
    ['/api/v1/analytics/events', '1mb'],
    ['/api/v1/feedback', '1mb'],
    ['/api/v1/affiliates/clicks', '1mb'],
    ['/api/v1/affiliates/me', '25mb'],
    ['/api/v1/email/unsubscribe', '1mb'],
    ['/api/v1/generations/generate-image', '200mb'],
    ['/api/v1/agent/chat', '200mb'],
    ['/api/v1/voices/upload', '200mb'],
    ['/api/v1/prompt-enhancer/enhance', '200mb'],
    ['/api/v1/prompt-agent/analyze-image', '200mb'],
    ['/api/v1/workspaces/w1', '200mb'],
    ['/api/v1/admin/affiliates/earnings/mark-paid', '200mb'],
    ['/api/v1/admin/emails/send', '25mb'],
    ['/api/v1/authx', '25mb'],
  ])('%s = %s', (path, limit) => expect(bodyLimitFor(path, true)).toBe(limit));

  it.each(['/api/v1/generations/generate-image', '/api/v1/workspaces/w1', '/api/v1/admin/emails/send'])('sem login, %s = 1mb', (path) =>
    expect(bodyLimitFor(path, false)).toBe('1mb'),
  );

  describe('no servidor', () => {
    let server: http.Server;
    let base: string;

    beforeAll(async () => {
      const app = express();
      app.use(...bodyParsers(signedInCheck(SECRET)));
      app.post(/.*/, (req: any, res) => res.json({ body: req.body, raw: req.rawBody?.length ?? null }));
      app.use((err: any, _req: any, res: any, _next: any) => res.status(err.status ?? 500).end());
      server = app.listen(0);
      await new Promise((resolve) => server.once('listening', resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise((resolve) => server.close(resolve)));

    const tokenDe = (secret: string, expiresIn: '15m' | '-1h' = '15m') => new JwtService({ secret }).sign({ sub: 'u1' }, { expiresIn });
    const enviar = (path: string, body: string, type = 'application/json', token = tokenDe(SECRET)) =>
      fetch(base + path, { method: 'POST', headers: { 'Content-Type': type, Authorization: `Bearer ${token}` }, body });
    const jsonDe = (mb: number) => JSON.stringify({ a: 'x'.repeat(mb * 1024 * 1024) });

    it('rota pública recusa 2 MB (413) e a de geração aceita', async () => {
      expect((await enviar('/api/v1/auth/login', jsonDe(2))).status).toBe(413);
      expect((await enviar('/api/v1/generations/generate-image', jsonDe(30))).status).toBe(200);
      expect((await enviar('/api/v1/admin/emails/send', jsonDe(2))).status).toBe(200);
    }, 30_000);

    it('corpo grande sem login, com token inventado ou de outro segredo: 413; com token vencido passa (o guard responde 401)', async () => {
      const rota = '/api/v1/generations/generate-image';
      const json = 'application/json';
      expect((await fetch(base + rota, { method: 'POST', headers: { 'Content-Type': json }, body: jsonDe(2) })).status).toBe(413);
      expect((await enviar(rota, jsonDe(2), json, 'abc.def.ghi')).status).toBe(413);
      expect((await enviar(rota, jsonDe(2), json, tokenDe('outro-segredo'))).status).toBe(413);
      expect((await enviar(rota, jsonDe(2), json, tokenDe(SECRET, '-1h'))).status).toBe(200);
    }, 30_000);

    it('webhook guarda o rawBody e lê JSON e formulário', async () => {
      const json = await (await enviar('/api/v1/webhooks/stripe', '{"ok":true}')).json();
      expect(json).toEqual({ body: { ok: true }, raw: 11 });
      const form = await (await enviar('/api/v1/webhooks/perfectpay', 'a=1', 'application/x-www-form-urlencoded')).json();
      expect(form.body).toEqual({ a: '1' });
    });
  });
});
