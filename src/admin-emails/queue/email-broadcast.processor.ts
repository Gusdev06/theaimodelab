import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { EmailBroadcastDeliveryStatus, EmailBroadcastStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { EmailService } from '../../email/email.service';
import {
  EMAIL_BROADCAST_QUEUE,
  EmailBroadcastJobData,
  EmailBroadcastJobName,
  EMAIL_BROADCAST_BATCH_SIZE,
  EMAIL_BROADCAST_BATCH_DELAY_MS,
} from './email-broadcast.constants';
import {
  applyMergeTags,
  buildMergeVars,
} from '../helpers/merge-tags.helper';
import { EMAIL_UNSUBSCRIBE_EVENT } from '../../email-preferences/email-preferences.service';
import { isBatchRejectedByAddress, isReservedEmailAddress } from '../../email/undeliverable-address';
import { x1LocaleFrom } from '../../email/x1-footer';

/** Motivo gravado no destinatário que se descadastrou depois de a campanha entrar na fila (TKT-138). */
export const BROADCAST_SKIPPED_OPT_OUT = 'skipped: marketing opt-out';
/** Motivo gravado em endereço de teste (example.com e afins), que não tem caixa de entrada (TKT-572). */
export const BROADCAST_SKIPPED_RESERVED = 'skipped: reserved address';

@Processor(EMAIL_BROADCAST_QUEUE, {
  concurrency: 1, // 1 broadcast por vez — evita estourar rate limit do Resend
  lockDuration: 30 * 60 * 1000, // 30 min — broadcasts grandes demoram
  maxStalledCount: 10, // cada reinício da API no meio do envio conta 1: com o padrão (1), o 2º matava a campanha (TKT-266)
})
export class EmailBroadcastProcessor extends WorkerHost {
  private readonly logger = new Logger(EmailBroadcastProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
  ) {
    super();
  }

  async process(job: Job<EmailBroadcastJobData>): Promise<void> {
    if (job.name !== EmailBroadcastJobName.SEND) {
      this.logger.warn(`Job desconhecido: ${job.name}`);
      return;
    }
    await this.processBroadcast(job.data.broadcastId);
  }

  private async processBroadcast(broadcastId: string): Promise<void> {
    const broadcast = await this.prisma.emailBroadcast.findUnique({
      where: { id: broadcastId },
      select: { id: true, subject: true, bodyHtml: true, status: true },
    });

    if (!broadcast) {
      this.logger.error(`Broadcast ${broadcastId} não encontrado`);
      return;
    }

    if (
      broadcast.status === EmailBroadcastStatus.COMPLETED ||
      broadcast.status === EmailBroadcastStatus.PARTIAL_FAILURE
    ) {
      this.logger.warn(`Broadcast ${broadcastId} já processado (status=${broadcast.status})`);
      return;
    }

    await this.prisma.emailBroadcast.update({
      where: { id: broadcastId },
      data: { status: EmailBroadcastStatus.PROCESSING, startedAt: new Date() },
    });

    // campanha cujo corpo já traz o WhatsApp e o Telegram no idioma dela não ganha um segundo rodapé em inglês (TKT-491)
    const hasOwnContactLinks = /t\.me\//.test(broadcast.bodyHtml) && /(wa\.me\/|\/wa\b)/.test(broadcast.bodyHtml);
    const footerOptions = hasOwnContactLinks ? {} : { x1Locale: 'en' as const };

    let sent = 0;
    let failed = 0;
    let skipped = 0;
    let cursor: string | null = null;

    try {
      // campanha retomada depois de um reinício continua a contagem do que já está gravado
      sent = await this.prisma.emailBroadcastRecipient.count({
        where: { broadcastId, resendEmailId: { not: null } },
      });
      failed = await this.prisma.emailBroadcastRecipient.count({
        where: {
          broadcastId,
          status: EmailBroadcastDeliveryStatus.FAILED,
          resendEmailId: null,
          OR: [{ errorMessage: null }, { errorMessage: { not: { startsWith: 'skipped:' } } }],
        },
      });

      const optedOutWithoutAccount = await this.emailsUnsubscribedWithoutAccount();
      while (true) {
        const batch = await this.prisma.emailBroadcastRecipient.findMany({
          where: {
            broadcastId,
            status: EmailBroadcastDeliveryStatus.PENDING,
            ...(cursor ? { id: { gt: cursor } } : {}),
          },
          orderBy: { id: 'asc' },
          take: EMAIL_BROADCAST_BATCH_SIZE,
          select: { id: true, email: true, name: true, plan: true },
        });

        if (!batch.length) break;
        cursor = batch[batch.length - 1].id;

        // Confere o descadastro NA HORA do envio: quem saiu depois de a campanha entrar na fila não recebe (TKT-138).
        const accounts = await this.prisma.user.findMany({
          where: { email: { in: batch.map((r) => r.email), mode: 'insensitive' } },
          select: { email: true, marketingOptOut: true, locale: true },
        });
        const accountByEmail = new Map(accounts.map((u) => [u.email.toLowerCase(), u]));
        const isOptedOut = (email: string): boolean =>
          accountByEmail.get(email.toLowerCase())?.marketingOptOut === true || optedOutWithoutAccount.has(email.toLowerCase());
        const optedOut = batch.filter((r) => isOptedOut(r.email));
        const reserved = batch.filter((r) => !isOptedOut(r.email) && isReservedEmailAddress(r.email));
        const deliverable = batch.filter((r) => !isOptedOut(r.email) && !isReservedEmailAddress(r.email));
        if (optedOut.length) {
          skipped += optedOut.length;
          await this.prisma.emailBroadcastRecipient.updateMany({
            where: { id: { in: optedOut.map((r) => r.id) } },
            data: {
              status: EmailBroadcastDeliveryStatus.FAILED,
              errorMessage: BROADCAST_SKIPPED_OPT_OUT,
            },
          });
        }
        if (reserved.length) {
          skipped += reserved.length;
          await this.prisma.emailBroadcastRecipient.updateMany({
            where: { id: { in: reserved.map((r) => r.id) } },
            data: {
              status: EmailBroadcastDeliveryStatus.FAILED,
              errorMessage: BROADCAST_SKIPPED_RESERVED,
            },
          });
        }
        if (!deliverable.length) continue;

        // Cada destinatário recebe um HTML/subject com seus próprios merge tags
        const payload = deliverable.map((r) => {
          const vars = buildMergeVars({
            email: r.email,
            name: r.name,
            plan: r.plan,
          });
          return {
            to: r.email,
            subject: applyMergeTags(broadcast.subject, vars),
            html: applyMergeTags(broadcast.bodyHtml, vars),
            marketing: { locale: x1LocaleFrom(accountByEmail.get(r.email.toLowerCase())?.locale) },
          };
        });

        // Lote recusado por um endereço é dividido ao meio até isolar o ruim; cada pedaço aceito é gravado antes do
        // próximo envio, para um reinício no meio não mandar em dobro (TKT-572)
        const chunks = [{ start: 0, end: deliverable.length }];
        while (chunks.length) {
          const { start, end } = chunks.shift()!;
          const results = await this.emailService.sendBatchEmails(payload.slice(start, end), footerOptions);
          if (end - start > 1 && isBatchRejectedByAddress(results[0]?.error)) {
            const middle = Math.ceil((start + end) / 2);
            chunks.unshift({ start, end: middle }, { start: middle, end });
            await this.pauseBetweenChunks();
            continue;
          }

          const updates = deliverable.slice(start, end).map((recipient, i) => {
            const result = results[i];
            if (result?.id) {
              sent++;
              return this.prisma.emailBroadcastRecipient.update({
                where: { id: recipient.id },
                data: {
                  status: EmailBroadcastDeliveryStatus.SENT,
                  resendEmailId: result.id,
                },
              });
            }
            failed++;
            return this.prisma.emailBroadcastRecipient.update({
              where: { id: recipient.id },
              data: {
                status: EmailBroadcastDeliveryStatus.FAILED,
                errorMessage: result?.error ?? 'unknown',
              },
            });
          });
          await this.prisma.$transaction(updates);
          if (chunks.length) await this.pauseBetweenChunks();
        }

        await this.prisma.emailBroadcast.update({
          where: { id: broadcastId },
          data: { sentCount: sent, failedCount: failed },
        });

        this.logger.log(
          `Broadcast ${broadcastId} progresso — sent=${sent} failed=${failed} skipped=${skipped}`,
        );

        if (EMAIL_BROADCAST_BATCH_DELAY_MS > 0) {
          await new Promise((res) => setTimeout(res, EMAIL_BROADCAST_BATCH_DELAY_MS));
        }
      }

      const finalStatus =
        failed === 0
          ? EmailBroadcastStatus.COMPLETED
          : sent === 0
            ? EmailBroadcastStatus.FAILED
            : EmailBroadcastStatus.PARTIAL_FAILURE;

      await this.prisma.emailBroadcast.update({
        where: { id: broadcastId },
        data: {
          status: finalStatus,
          sentCount: sent,
          failedCount: failed,
          completedAt: new Date(),
        },
      });

      this.logger.log(
        `Broadcast ${broadcastId} finalizado — status=${finalStatus} sent=${sent} failed=${failed}`,
      );
    } catch (error: any) {
      this.logger.error(
        `Broadcast ${broadcastId} crashed: ${error.message}`,
        error.stack,
      );
      await this.prisma.emailBroadcast.update({
        where: { id: broadcastId },
        data: {
          status: EmailBroadcastStatus.FAILED,
          errorMessage: error.message ?? 'unknown error',
          completedAt: new Date(),
          sentCount: sent,
          failedCount: failed,
        },
      });
      throw error;
    }
  }

  /** Respeita o limite de chamadas por segundo do Resend enquanto o lote é dividido. */
  private pauseBetweenChunks(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 600));
  }

  /** Quem se descadastrou pelo link e não tem conta (compradora que só existe na lista da campanha). */
  private async emailsUnsubscribedWithoutAccount(): Promise<Set<string>> {
    const events = await this.prisma.analyticsEvent.findMany({
      where: { eventName: EMAIL_UNSUBSCRIBE_EVENT },
      select: { payload: true },
    });
    return new Set(
      events
        .map((event) => (event.payload as { email?: unknown } | null)?.email)
        .filter((email): email is string => typeof email === 'string'),
    );
  }
}
