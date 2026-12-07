import {
  CallHandler,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, throwError } from 'rxjs';
import { catchError } from 'rxjs/operators';

/**
 * TKT-514 (07/12): um pedido de geração recusado ANTES de virar linha em `generations` (validação do DTO, trava
 * de segurança, limite de concorrência, crédito, imagem faltando) sumia sem rastro: o Nest não loga 4xx e o site
 * mostrava o "generic". Este interceptor fica por fora da trava de segurança no controller de gerações e escreve uma
 * linha `[GEN_REJECT]` por recusa de POST, com quem, qual rota/modelo, o tamanho do pedido e o motivo. Nunca loga o
 * prompt nem a imagem (só contagem e bytes). O erro segue igual para o cliente.
 */

interface RejectRequest {
  method?: string;
  originalUrl?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
  user?: { sub?: unknown; id?: unknown } | null;
  /** o interceptor já escreveu a linha desta recusa (o middleware de fim de resposta não repete) */
  genRejectLogged?: boolean;
}

const GENERATION_POST_PREFIX = '/api/v1/generations/';

const MAX_MESSAGE = 200;

const clip = (value: string, max: number) => (value.length > max ? `${value.slice(0, max)}…` : value);
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();

/** Campos do corpo que dizem o que foi pedido, sem o conteúdo (prompt e base64 ficam de fora). */
function describeBody(body: unknown): string[] {
  if (!body || typeof body !== 'object') return [];
  const fields = body as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of ['model', 'model_variant', 'resolution']) {
    const value = fields[key];
    if (typeof value === 'string' && value) parts.push(`${key}=${clip(oneLine(value), 40)}`);
  }
  if (Array.isArray(fields.images)) parts.push(`images=${fields.images.length}`);
  if (typeof fields.consent_confirmed === 'boolean') parts.push(`consent=${fields.consent_confirmed}`);
  if (fields.unlimited === true) parts.push('unlimited=true');
  return parts;
}

/** Status, código e texto do erro (o 1º da lista do class-validator). */
function describeError(error: unknown): { status: number; code: string; message: string } {
  if (error instanceof HttpException) {
    const response = error.getResponse();
    let code = '-';
    let message: unknown = error.message;
    if (response && typeof response === 'object') {
      const fields = response as Record<string, unknown>;
      if (typeof fields.code === 'string') code = fields.code;
      else if (typeof fields.error === 'string') code = fields.error;
      if (fields.message !== undefined) message = fields.message;
    }
    const text = Array.isArray(message) ? String(message[0] ?? '') : String(message ?? '');
    return { status: error.getStatus(), code, message: text };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { status: 500, code: 'UNHANDLED', message };
}

/** Linha do log de uma recusa (pura, para o teste). */
export function describeRejection(request: RejectRequest, error: unknown): { line: string; status: number } {
  const path = (request.originalUrl ?? request.url ?? '?').split('?')[0];
  const rawUser = request.user?.sub ?? request.user?.id;
  const user = typeof rawUser === 'string' && rawUser ? rawUser : '-';
  const length = request.headers?.['content-length'];
  const bytes = Array.isArray(length) ? length[0] : length;
  const { status, code, message } = describeError(error);
  const parts = [
    `${request.method ?? '?'} ${path}`,
    `user=${user}`,
    ...describeBody(request.body),
    ...(bytes ? [`bytes=${bytes}`] : []),
    `status=${status}`,
    `code=${code}`,
    `msg="${clip(oneLine(message), MAX_MESSAGE).replace(/"/g, "'")}"`,
  ];
  return { line: `[GEN_REJECT] ${parts.join(' ')}`, status };
}

@Injectable()
export class GenerationRejectLogInterceptor implements NestInterceptor {
  private readonly logger = new Logger('GenerationReject');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest<RejectRequest>();
    if (request.method !== 'POST') return next.handle();
    return next.handle().pipe(
      catchError((error: unknown) => {
        try {
          const { line, status } = describeRejection(request, error);
          if (status >= 500) this.logger.error(line);
          else this.logger.warn(line);
          request.genRejectLogged = true;
        } catch {
          // o log nunca troca o erro que vai para o cliente
        }
        return throwError(() => error);
      }),
    );
  }
}

interface FinishResponse {
  statusCode: number;
  on(event: 'finish', listener: () => void): unknown;
}

const middlewareLogger = new Logger('GenerationReject');

/** causa provável pelo status, para a recusa que não chegou ao controller (a resposta já saiu, sem código) */
export function causeOfUnseenReject(status: number): string {
  if (status === 401 || status === 403) return 'login ou conta recusada na guarda';
  if (status === 429) return 'limite de pedidos por minuto';
  if (status === 413) return 'corpo do pedido grande demais';
  if (status === 404) return 'rota de geração inexistente';
  if (status === 400 || status === 415) return 'corpo inválido (JSON quebrado ou tipo errado) antes da validação';
  if (status >= 500) return 'erro do servidor antes do controller';
  return 'recusado antes do controller';
}

/**
 * Recusa que nunca chega ao controller (guarda de login/conta, limite de pedidos por minuto, corpo grande no parser):
 * o interceptor não vê. Este middleware, registrado no main.ts antes dos parsers, escreve a linha no fim da resposta de
 * erro de POST em /api/v1/generations/ que o interceptor não escreveu. Sem código nem texto (a resposta já saiu).
 */
export function logUnseenGenerationRejects(
  request: RejectRequest,
  response: FinishResponse,
  next: () => void,
  logger: Pick<Logger, 'warn' | 'error'> = middlewareLogger,
): void {
  const path = (request.originalUrl ?? request.url ?? '').split('?')[0];
  if (request.method === 'POST' && path.startsWith(GENERATION_POST_PREFIX)) {
    response.on('finish', () => {
      try {
        if (response.statusCode < 400 || request.genRejectLogged) return;
        const rawUser = request.user?.sub ?? request.user?.id;
        const user = typeof rawUser === 'string' && rawUser ? rawUser : '-';
        const length = request.headers?.['content-length'];
        const bytes = Array.isArray(length) ? length[0] : length;
        const line = `[GEN_REJECT] POST ${path} user=${user}${bytes ? ` bytes=${bytes}` : ''} status=${response.statusCode} code=- msg="${causeOfUnseenReject(response.statusCode)}"`;
        if (response.statusCode >= 500) logger.error(line);
        else logger.warn(line);
      } catch {
        // log nunca derruba a resposta
      }
    });
  }
  next();
}
