import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Observable } from 'rxjs';
import { resolveVosScope, runWithVosScope, vosScopeStampEnabled } from './vos-scope';

interface ScopeRequest {
  method?: string;
  headers?: Record<string, unknown>;
}

/**
 * R49 · OBS-01: com `VOS_SCOPE_STAMP=on`, o POST de geração roda com o escopo do pedido (marca pelo `brand.ts`)
 * disponível para o `withVosScope` das criações em `generations.service.ts`. Desligado (padrão), nem lê o cabeçalho.
 *
 * O `next.handle()` precisa ser chamado DENTRO do contexto: o Nest prende o contexto assíncrono do handler na hora da
 * chamada (`AsyncResource.bind` no InterceptorsConsumer), não na inscrição.
 */
@Injectable()
export class VosScopeInterceptor implements NestInterceptor {
  constructor(private readonly config: ConfigService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http' || !vosScopeStampEnabled(this.config)) return next.handle();
    const request = context.switchToHttp().getRequest<ScopeRequest>();
    if ((request.method ?? '').toUpperCase() !== 'POST') return next.handle();
    return runWithVosScope(resolveVosScope(request.headers), () => next.handle());
  }
}
