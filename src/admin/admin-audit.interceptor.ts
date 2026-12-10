import { CallHandler, ExecutionContext, Injectable, Logger, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { ADMIN_AUDIT_EVENT } from '../analytics/reserved-events';
import { PrismaService } from '../prisma/prisma.service';

const CHANGING_METHODS: ReadonlySet<string> = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const ADMIN_PREFIX = '/api/v1/admin/';
const USERS_PREFIX = '/api/v1/users/';
const MAX_FIELD = 200;

interface AuditRequest {
  method?: string;
  originalUrl?: string;
  url?: string;
  ip?: string;
  route?: { path?: unknown };
  params?: Record<string, unknown>;
  user?: { sub?: string };
}

interface AuditResponse {
  statusCode: number;
  writableFinished?: boolean;
  once(event: 'close', listener: () => void): unknown;
}

function isAudited(method: string, path: string): boolean {
  if (!CHANGING_METHODS.has(method)) return false;
  return path.startsWith(ADMIN_PREFIX) || (method === 'DELETE' && path.startsWith(USERS_PREFIX));
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value ? value.slice(0, MAX_FIELD) : null;

/**
 * Trilha das ações do admin (TKT-051): cada chamada que muda algo em /api/v1/admin/* (e o DELETE de usuário) grava em
 * analytics_events quem chamou, a rota, o alvo, o status e o IP. Nunca o corpo, a query ou o token. A gravação sai
 * depois da resposta, então não atrasa nem derruba a ação: falha vira linha de log.
 */
@Injectable()
export class AdminAuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AdminAuditInterceptor.name);

  constructor(private readonly prisma: PrismaService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() === 'http') {
      try {
        this.watch(context.switchToHttp().getRequest(), context.switchToHttp().getResponse());
      } catch (error) {
        this.logFailure(error);
      }
    }
    return next.handle();
  }

  private watch(req: AuditRequest, res: AuditResponse): void {
    const method = String(req.method ?? '').toUpperCase();
    const path = String(req.originalUrl ?? req.url ?? '').split(/[?#]/)[0].toLowerCase();
    if (!isAudited(method, path)) return;

    const actorId = req.user?.sub ?? null;
    const params = req.params ?? {};
    const targetId = text(params.id ?? params.userId ?? Object.values(params)[0]);
    const entry = {
      method,
      // o molde da rota (":id"), não o caminho digitado
      route: text(req.route?.path) ?? text(path),
      targetId: targetId ?? (path.startsWith(USERS_PREFIX) ? actorId : null),
      ip: text(req.ip),
    };
    res.once('close', () => {
      // 499 = quem chamou desistiu antes da resposta
      const status = res.writableFinished === false ? 499 : res.statusCode;
      void this.save(actorId, { ...entry, status });
    });
  }

  private async save(actorId: string | null, entry: { method: string } & Record<string, string | number | null>): Promise<void> {
    try {
      await this.prisma.analyticsEvent.create({
        data: { userId: actorId, eventName: ADMIN_AUDIT_EVENT, action: entry.method, payload: entry },
      });
    } catch (error) {
      this.logFailure(error);
    }
  }

  private logFailure(error: unknown): void {
    this.logger.error(`trilha do admin não gravada: ${error instanceof Error ? error.message : String(error)}`);
  }
}
