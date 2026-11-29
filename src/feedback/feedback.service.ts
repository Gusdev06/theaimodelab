import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CreditTransactionType,
  Prisma,
  SubscriptionStatus,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SubmitFeedbackDto } from './dto/submit-feedback.dto';
import { subscriptionCountsAsPaid } from '../subscriptions/courtesy-period';

/**
 * C6 (auditoria de brindes 29/11): o feedback pagava 2.500 cr fixos (US$ 2,01), mais que a margem do Studio e do
 * Ultra Basic. Agora lê FEEDBACK_REWARD_CREDITS no momento do envio, aceita só 1 a 2.500 (0 criaria transação
 * vazia; acima de 2.500 é erro de digitação) e, ausente ou inválida, paga 500 (padrão da verificação de 29/11).
 * Valor de produção: FEEDBACK_REWARD_CREDITS=300 (fecha o 1º mês do Studio no positivo junto com o C19).
 * O site lê o número de GET /api/v1/feedback/reward.
 */
export const FEEDBACK_REWARD_CREDITS_MAX = 2500;
export const FEEDBACK_REWARD_CREDITS_DEFAULT = 500;
/** @deprecated nome antigo (valor fixo de antes); o valor em vigor é FeedbackService.rewardCredits(). */
export const FEEDBACK_REWARD_CREDITS = FEEDBACK_REWARD_CREDITS_DEFAULT;

export function resolveFeedbackRewardCredits(raw: string | undefined | null): number {
  const parsed = Number.parseInt((raw ?? '').trim(), 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= FEEDBACK_REWARD_CREDITS_MAX
    ? parsed
    : FEEDBACK_REWARD_CREDITS_DEFAULT;
}

@Injectable()
export class FeedbackService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** Créditos que o feedback paga hoje (o site lê daqui em vez de escrever o número). */
  rewardCredits(): number {
    return resolveFeedbackRewardCredits(
      this.config?.get<string>('FEEDBACK_REWARD_CREDITS') ?? process.env.FEEDBACK_REWARD_CREDITS,
    );
  }

  async submit(userId: string, dto: SubmitFeedbackDto) {
    await this.assertActivePaidSubscription(userId);
    const rewardCredits = this.rewardCredits();

    const existing = await this.prisma.feedback.findUnique({
      where: { userId },
    });
    if (existing) {
      throw new ConflictException('Você já enviou seu feedback');
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.feedback.create({
          data: {
            userId,
            nps: dto.nps,
            rating: dto.rating,
            goal: dto.goal,
            goalOther: dto.goal === 'outro' ? dto.goalOther?.trim() ?? null : null,
            features: dto.features,
            highlight: dto.highlight.trim(),
            improve: dto.improve.trim(),
            wishlist: dto.wishlist.trim(),
            creditsAwarded: rewardCredits,
          },
        });

        const balance = await tx.creditBalance.findUnique({ where: { userId } });
        if (!balance) {
          await tx.creditBalance.create({
            data: {
              userId,
              bonusCreditsRemaining: rewardCredits,
              planCreditsRemaining: 0,
              planCreditsUsed: 0,
            },
          });
        } else {
          await tx.creditBalance.update({
            where: { userId },
            data: {
              bonusCreditsRemaining: { increment: rewardCredits },
            },
          });
        }

        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.FEEDBACK_REWARD,
            amount: rewardCredits,
            source: 'bonus',
            description: 'Recompensa por feedback enviado',
          },
        });
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException('Você já enviou seu feedback');
      }
      throw err;
    }

    return {
      submitted: true,
      creditsAwarded: rewardCredits,
    };
  }

  async listForAdmin(page: number, limit: number) {
    const skip = (page - 1) * limit;

    const [items, total] = await this.prisma.$transaction([
      this.prisma.feedback.findMany({
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              name: true,
              avatarUrl: true,
              subscriptions: {
                where: { status: SubscriptionStatus.ACTIVE },
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: {
                  status: true,
                  plan: { select: { slug: true, name: true } },
                },
              },
            },
          },
        },
      }),
      this.prisma.feedback.count(),
    ]);

    const data = items.map((f) => ({
      id: f.id,
      userId: f.userId,
      user: {
        id: f.user.id,
        email: f.user.email,
        name: f.user.name,
        avatarUrl: f.user.avatarUrl,
        plan: f.user.subscriptions[0]?.plan ?? null,
      },
      nps: f.nps,
      rating: f.rating,
      goal: f.goal,
      goalOther: f.goalOther,
      features: f.features,
      highlight: f.highlight,
      improve: f.improve,
      wishlist: f.wishlist,
      creditsAwarded: f.creditsAwarded,
      createdAt: f.createdAt,
    }));

    const stats = await this.computeStats();

    return {
      data,
      meta: { page, limit, total },
      stats,
    };
  }

  private async computeStats() {
    const total = await this.prisma.feedback.count();
    if (total === 0) {
      return { total: 0, avgNps: null, avgRating: null, npsPromoters: 0, npsDetractors: 0 };
    }
    const agg = await this.prisma.feedback.aggregate({
      _avg: { nps: true, rating: true },
    });
    const promoters = await this.prisma.feedback.count({ where: { nps: { gte: 9 } } });
    const detractors = await this.prisma.feedback.count({ where: { nps: { lte: 6 } } });
    return {
      total,
      avgNps: agg._avg.nps,
      avgRating: agg._avg.rating,
      npsScore: Math.round(((promoters - detractors) / total) * 100),
      npsPromoters: promoters,
      npsDetractors: detractors,
    };
  }

  private async assertActivePaidSubscription(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('Usuário não encontrado');

    const sub = await this.prisma.subscription.findFirst({
      where: { userId, status: SubscriptionStatus.ACTIVE },
      orderBy: { createdAt: 'desc' },
      include: { plan: { select: { slug: true } } },
    });

    // C24 (a): com COURTESY_REQUIRE_PERIOD_END=on, cortesia (provider 'admin') vencida não resgata o feedback
    const isPaid = subscriptionCountsAsPaid(sub, new Date(), {
      COURTESY_REQUIRE_PERIOD_END:
        this.config?.get<string>('COURTESY_REQUIRE_PERIOD_END') ?? process.env.COURTESY_REQUIRE_PERIOD_END,
    });
    if (!isPaid) {
      throw new ForbiddenException('Acesso exclusivo para assinantes pagantes');
    }
  }
}
