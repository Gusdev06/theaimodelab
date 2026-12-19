import {
  Body,
  Controller,
  Post,
  UseGuards,
  UseInterceptors,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { ContentSafetyInterceptor } from '../content-safety/content-safety.interceptor';
import { DailyCap, DailyCapGuard } from '../common/daily-cap/daily-cap.guard';
import { AgentService } from './agent.service';
import { AgentChatDto } from './dto/agent-chat.dto';
import { CurrentUser, JwtPayload } from '../common/decorators';
import { AgentChatAccessGuard, agentChatInputFor } from './agent-access';

@Controller('api/v1/agent')
// a mensagem e o histórico passam pela trava de menor antes do agente; o prompt que o LLM escreve é conferido
// de novo no AgentService, antes de cada geração
@UseInterceptors(ContentSafetyInterceptor)
export class AgentController {
  constructor(private readonly service: AgentService) {}

  @Post('chat')
  // AGENT_CHAT_ADMIN_ONLY=on: 403 para quem não é ADMIN (antes da trava de conteúdo); desligado = como antes
  @UseGuards(AgentChatAccessGuard, DailyCapGuard)
  @DailyCap('agent-chat', 300)
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  async chat(@CurrentUser() user: JwtPayload, @Body() dto: AgentChatDto) {
    return this.service.chat(user.sub, agentChatInputFor(dto, user.role));
  }
}
