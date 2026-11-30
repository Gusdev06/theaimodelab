import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Resgate → Unlocked direto (TKT-401, dono 30/11/2026).
 *
 * Pedido recusado num modelo com filtro (GPT Image 2.5, Nano Banana) é refeito no Seedream com o prompt escrito para
 * o outro modelo e sai com `modelUsed = 'sem-censura-fallback'` (generation.processor.ts). Esse caminho retrabalha
 * mais por anatomia (10,9% × 7,3% no Unlocked direto) e fica fora da correção grátis (free-fix.service.ts). Quem caiu
 * nele 2 vezes na semana abre o gerador já no Unlocked 2K: a tela pergunta aqui e decide o resto.
 *
 * `RESCUE_TO_UNLOCKED=off` desliga sem consultar o banco.
 */
export const RESCUE_MODEL_USED = 'sem-censura-fallback';
export const RESCUE_HINT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const RESCUE_HINT_MIN_RESCUES = 2;

export interface RescueHint {
  suggestUnlocked: boolean;
  count: number;
}

export function rescueToUnlockedEnabled(): boolean {
  return process.env.RESCUE_TO_UNLOCKED !== 'off';
}

@Injectable()
export class RescueHintService {
  constructor(private readonly prisma: PrismaService) {}

  async getHint(userId: string, now: Date = new Date()): Promise<RescueHint> {
    if (!rescueToUnlockedEnabled()) return { suggestUnlocked: false, count: 0 };

    // `modelUsed` só vira 'sem-censura-fallback' quando o resgate entrega (completeGeneration), então a contagem já é
    // de resgates concluídos. A apagada também conta: quem apaga a foto com defeito é justamente quem queremos levar.
    const count = await this.prisma.generation.count({
      where: {
        userId,
        modelUsed: RESCUE_MODEL_USED,
        createdAt: { gte: new Date(now.getTime() - RESCUE_HINT_WINDOW_MS) },
      },
    });

    return { suggestUnlocked: count >= RESCUE_HINT_MIN_RESCUES, count };
  }
}
