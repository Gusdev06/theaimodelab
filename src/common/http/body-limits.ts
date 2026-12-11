import * as express from 'express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

/** Rotas que recebem imagem, vídeo ou áudio (base64) dentro do corpo. */
const MEDIA_LIMIT = '200mb';
const MEDIA_PREFIXES = [
  '/api/v1/generations',
  '/api/v1/agent',
  '/api/v1/voices',
  '/api/v1/prompt-enhancer',
  '/api/v1/prompt-agent',
  // o canvas salva os nós inteiros, que podem carregar imagem
  '/api/v1/workspaces',
  // comprovante de pagamento da comissão
  '/api/v1/admin/affiliates',
] as const;

/** Rotas públicas (sem login), feedback e webhooks: só texto curto. */
const PUBLIC_LIMIT = '1mb';
const PUBLIC_PREFIXES = [
  '/api/v1/auth',
  '/api/v1/email',
  '/api/v1/analytics',
  '/api/v1/meta',
  '/api/v1/marketing-leads',
  '/api/v1/feedback',
  '/api/v1/reports',
  '/api/v1/prompt-posts',
  '/api/v1/webhooks',
  // clique do link curto do afiliado, mandado pelo servidor dos funis
  '/api/v1/affiliates/clicks',
] as const;

/** Todo o resto (telas logadas e admin) manda só JSON. */
const DEFAULT_LIMIT = '25mb';

const under = (path: string, prefixes: readonly string[]) =>
  prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));

/** Teto do corpo para o caminho pedido (o Express não diferencia maiúsculas na rota: aqui também não). */
export function bodyLimitFor(rawPath: string): string {
  const path = rawPath.toLowerCase();
  if (under(path, PUBLIC_PREFIXES)) return PUBLIC_LIMIT;
  if (under(path, MEDIA_PREFIXES)) return MEDIA_LIMIT;
  return DEFAULT_LIMIT;
}

/** Leitores de corpo (JSON e formulário) com o teto da rota; guardam o `rawBody` que os webhooks assinados conferem. */
export function bodyParsers(): RequestHandler[] {
  const keepRawBody = (req: any, _res: unknown, buf: Buffer) => {
    req.rawBody = buf;
  };
  const byLimit = (build: (limit: string) => RequestHandler): RequestHandler => {
    const parsers = new Map<string, RequestHandler>(
      [PUBLIC_LIMIT, DEFAULT_LIMIT, MEDIA_LIMIT].map((limit) => [limit, build(limit)]),
    );
    return (req: Request, res: Response, next: NextFunction) => {
      void parsers.get(bodyLimitFor(req.path))!(req, res, next);
    };
  };
  return [
    byLimit((limit) => express.json({ limit, verify: keepRawBody })),
    byLimit((limit) => express.urlencoded({ limit, extended: true })),
  ];
}
