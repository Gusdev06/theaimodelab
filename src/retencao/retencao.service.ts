import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import {
  PROACTIVE_MODEL_NUDGE_ENV,
  PROACTIVE_OPT_OUT_KEY,
  PROACTIVE_OPT_OUT_SEQUENCE,
  isFlagOn,
} from './retencao-flags';
import { PACK_BONUS_SINCE, PACK_BONUS_UNTIL, findPackPurchase, parsePackCodes } from './pack-purchase';

// L26 e L27 leem a compra do Pack pelo mesmo caminho (pack-purchase.ts); os nomes seguem exportados daqui.
export { DEFAULT_PACK_PRODUCT_CODES, parsePackCodes, productCodeOf } from './pack-purchase';

export interface PackPurchase {
  origin: 'pack';
  productCode: string;
  /** Quando a venda aprovada chegou (ISO). */
  purchasedAt: string;
}

export interface RetencaoStatus {
  proactiveMedia: { available: boolean; optedIn: boolean };
  packPurchase: PackPurchase | null;
}

/**
 * Dados do pacote candy-retencao para a conta: a chave "Receber fotos da minha modelo" (L10) e a origem e a data da
 * compra do Pack (L27, cartão de fidelidade do 8º dia). Só leitura e uma preferência; nenhum crédito sai daqui.
 */
@Injectable()
export class RetencaoService {
  private readonly logger = new Logger(RetencaoService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  async status(userId: string, now: Date = new Date()): Promise<RetencaoStatus> {
    const [optOut, packPurchase] = await Promise.all([
      this.prisma.emailSequenceLog.findUnique({
        where: { userId_emailKey: { userId, emailKey: PROACTIVE_OPT_OUT_KEY } },
        select: { id: true },
      }),
      this.packPurchase(userId, now).catch((error: unknown) => {
        this.logger.warn(`Compra do Pack (user ${userId}): ${error instanceof Error ? error.message : String(error)}`);
        return null;
      }),
    ]);
    return {
      proactiveMedia: {
        available: isFlagOn(this.configService.get<string>(PROACTIVE_MODEL_NUDGE_ENV)),
        optedIn: !optOut,
      },
      packPurchase,
    };
  }

  /** Liga ou desliga "Receber fotos da minha modelo". Idempotente. */
  async setProactiveMedia(userId: string, optedIn: boolean): Promise<{ optedIn: boolean }> {
    if (optedIn) {
      await this.prisma.emailSequenceLog.deleteMany({ where: { userId, emailKey: PROACTIVE_OPT_OUT_KEY } });
      return { optedIn: true };
    }
    try {
      await this.prisma.emailSequenceLog.create({
        data: { userId, sequence: PROACTIVE_OPT_OUT_SEQUENCE, emailKey: PROACTIVE_OPT_OUT_KEY },
      });
    } catch (error: unknown) {
      // já desligada
      if ((error as { code?: string } | null)?.code !== 'P2002') throw error;
    }
    return { optedIn: false };
  }

  /**
   * A compra do Pack que o job do 8º dia paga (cockpit suporte.pack_bonus_d8): aprovada entre 04/11 e 01/12 00h BRT
   * (PACK_BONUS_SINCE/UNTIL) e a MAIS ANTIGA da conta, porque o job paga 1 vez por pessoa. Compra fora da janela,
   * estornada ou de outro produto = null (o cartão não aparece e nada é prometido).
   */
  async packPurchase(userId: string, now: Date = new Date()): Promise<PackPurchase | null> {
    if (now.getTime() < PACK_BONUS_SINCE.getTime()) return null;
    const found = await findPackPurchase(this.prisma, userId, {
      since: PACK_BONUS_SINCE,
      until: PACK_BONUS_UNTIL,
      packCodes: parsePackCodes(this.configService.get<string>('LOYALTY_PACK_PRODUCT_CODES')),
      order: 'asc',
    });
    return found ? { origin: 'pack', productCode: found.productCode, purchasedAt: found.purchasedAt.toISOString() } : null;
  }
}
