import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { GenerationStatus, GenerationType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../email/email.service';
import { sitePathFor } from '../email/brand-email';
import { showMiaFor } from '../email-sequences/mia-email';
import { appBaseUrl, emailLocaleOf, sendMiaEmail, toMailLocale } from '../email-sequences/mia-mailer';
import {
  buildModelWaitingEmail,
  modelWaitingCtaLabel,
  modelWaitingTitle,
} from '../email-sequences/retencao-templates';
import {
  PROACTIVE_MODEL_NUDGE_ENV,
  PROACTIVE_OPT_OUT_KEY,
  isFlagOn,
} from './retencao-flags';
import { resolveBrand } from '../brand/brand';

/**
 * "Sua modelo está esperando" (candy-retencao, L10, 24/11/2026).
 *
 * Molde: Candy, chave global "Proactive Media" (29/09/2026): a personagem manda foto por iniciativa própria e a caixa
 * de entrada já abre com ela puxando conversa; Tolan passou de 100 mil assinantes com conversa iniciada pela IA
 * (RevenueCat, 02/11/2026).
 *
 * - Gatilho: conta com modelo criada que ficou 48 h sem gerar (passo `h48`) e de novo no 5º dia (`d5`); no máximo 2
 *   por semana. Janela de 7 dias: ligar a chave não dispara para a base inteira parada.
 * - Conteúdo: a ÚLTIMA criação dela (foto já gerada, custo zero), com o nome da modelo, no sino (foto + botão) e no
 *   e-mail. O botão abre o estúdio já com o mesmo texto e a mesma modelo (1 toque); a nova geração sai dos créditos
 *   dela pelo preço de tabela. Conta de prejuízo zero: custo 0 para a casa.
 * - Chave na conta "Receber fotos da minha modelo" (linha em email_sequence_logs) e o descadastro de marketing valem.
 * - Dedupe por claim em email_sequence_logs (sequence `model_waiting`): reserva antes de enviar, apaga no erro.
 * - Desligado por padrão: PROACTIVE_MODEL_NUDGE=on liga.
 */
export const MODEL_WAITING_SEQUENCE = 'model_waiting';
export const MODEL_WAITING_TYPE = 'model-waiting';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FIRST_NUDGE_MS = 48 * HOUR_MS;
const SECOND_NUDGE_MS = 5 * DAY_MS;
/** Parada há mais disso não entra (sem rajada retroativa ao ligar). */
const MAX_IDLE_MS = 7 * DAY_MS;
export const MAX_NUDGES_PER_WEEK = 2;
const RUN_LIMIT = 300;
/** Páginas da varredura (500 contas cada): a fila anda até achar RUN_LIMIT elegíveis ou acabar a base parada. */
const SCAN_PAGE = 500;
const SCAN_MAX_PAGES = 20;
/** O estúdio corta o texto em 2.000; o prompt JÁ CODIFICADO fica até isto (acento vira %C3%A9, 6 caracteres). */
export const PROMPT_URL_ENCODED_MAX = 1000;

export type ModelWaitingStep = 'h48' | 'd5';

/** Passo devido pelo tempo parado. */
export function dueModelWaitingStep(idleMs: number): ModelWaitingStep | null {
  if (idleMs < FIRST_NUDGE_MS || idleMs >= MAX_IDLE_MS) return null;
  return idleMs >= SECOND_NUDGE_MS ? 'd5' : 'h48';
}

/** 1 ciclo por "última atividade": gerou de novo, começa outro. */
export function modelWaitingKey(userId: string, lastActivity: Date, step: ModelWaitingStep): string {
  return `${MODEL_WAITING_SEQUENCE}:${userId}:${lastActivity.getTime()}:${step}`;
}

/** Texto cortado para caber em `maxEncoded` caracteres depois de codificado na URL (sem partir um %XX). */
export function promptForUrl(prompt: string | null, maxEncoded: number = PROMPT_URL_ENCODED_MAX): string {
  let chars = Array.from((prompt ?? '').trim());
  const encodedLength = (value: string) => new URLSearchParams({ p: value }).toString().length - 2;
  let text = chars.join('');
  while (text && encodedLength(text) > maxEncoded) {
    const ratio = maxEncoded / encodedLength(text);
    chars = chars.slice(0, Math.max(0, Math.floor(chars.length * ratio) - 1));
    text = chars.join('').trimEnd();
    chars = Array.from(text);
  }
  return text;
}

/**
 * Caminho do estúdio já com a modelo e o texto (sem idioma: o site põe). mode e pin vêm ANTES do prompt: se algo
 * cortar a URL no caminho, a modelo fixada não se perde.
 */
export function studioPathFor(prompt: string | null, influencerId: string | null, isVideo: boolean): string {
  const params = new URLSearchParams();
  params.set('mode', isVideo ? 'video' : 'image');
  if (influencerId) params.set('pin', influencerId);
  const text = promptForUrl(prompt);
  if (text) params.set('prompt', text);
  return `/x?${params.toString()}`;
}

function isHttpsImage(url: string | null | undefined): url is string {
  return typeof url === 'string' && /^https:\/\/[^\s"'<>]+$/i.test(url);
}

const VIDEO_TYPES: ReadonlySet<GenerationType> = new Set<GenerationType>([
  GenerationType.TEXT_TO_VIDEO,
  GenerationType.IMAGE_TO_VIDEO,
  GenerationType.MOTION_CONTROL,
  GenerationType.REFERENCE_VIDEO,
  GenerationType.AVATAR_VIDEO,
  GenerationType.SPOKEN_VIDEO,
]);
/** Tipos que saem como foto (FACE_SWAP pode ser vídeo: aí vale a capa). VOICE_CLONE (áudio) nunca entra. */
const IMAGE_TYPES: ReadonlySet<GenerationType> = new Set<GenerationType>([
  GenerationType.TEXT_TO_IMAGE,
  GenerationType.IMAGE_TO_IMAGE,
  GenerationType.VIRTUAL_TRY_ON,
  GenerationType.FACE_SWAP,
]);
export const CREATION_TYPES: GenerationType[] = [...IMAGE_TYPES, ...VIDEO_TYPES];

const IMAGE_EXTENSION = /\.(jpe?g|png|webp)(?:[?#]|$)/i;

/**
 * A foto que vai no e-mail e no sino: a própria saída quando é imagem (mimeType image/ ou, sem mimeType, extensão de
 * imagem) e a capa quando é vídeo. Áudio, vídeo sem capa ou URL que não é https = null (nada de <img> quebrado).
 */
export function creationImageFor(
  type: GenerationType,
  output: { url: string | null; thumbnailUrl: string | null; mimeType: string | null } | undefined,
): { imageUrl: string; isVideo: boolean } | null {
  if (!output) return null;
  const mime = (output.mimeType ?? '').toLowerCase();
  const isVideo = VIDEO_TYPES.has(type) || mime.startsWith('video/');
  if (isVideo) return isHttpsImage(output.thumbnailUrl) ? { imageUrl: output.thumbnailUrl, isVideo: true } : null;
  if (!IMAGE_TYPES.has(type) || !isHttpsImage(output.url)) return null;
  const looksImage = mime ? mime.startsWith('image/') : IMAGE_EXTENSION.test(output.url);
  return looksImage ? { imageUrl: output.url, isVideo: false } : null;
}

@Injectable()
export class ModelWaitingService {
  private readonly logger = new Logger(ModelWaitingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
  ) {}

  isEnabled(): boolean {
    return isFlagOn(this.configService.get<string>(PROACTIVE_MODEL_NUDGE_ENV));
  }

  /** De hora em hora (minuto 25). Com a chave desligada não lê nada. */
  @Cron('25 * * * *')
  async run(now: Date = new Date()): Promise<{ candidates: number; sent: number }> {
    const result = { candidates: 0, sent: 0 };
    if (!this.isEnabled()) return result;
    try {
      const idle = await this.findDueAccounts(now);
      result.candidates = idle.length;
      for (const row of idle) {
        try {
          const sent = await this.nudge(row.userId, row.lastActivity, now);
          if (sent) result.sent++;
        } catch (error: unknown) {
          this.logger.error(`Modelo esperando (user ${row.userId}): ${messageOf(error)}`);
        }
      }
      if (result.sent) this.logger.log(`Modelo esperando: ${result.sent} envio(s) de ${result.candidates} parada(s)`);
    } catch (error: unknown) {
      this.logger.error(`Varredura "modelo esperando" falhou: ${messageOf(error)}`);
    }
    return result;
  }

  /**
   * Contas paradas com envio devido, filtradas no banco ANTES de fatiar: conta ativa da TAML, sem descadastro, com modelo
   * criada e sem a chave "Receber fotos da minha modelo" desligada; parada entre 48 h e 7 dias. Depois tira quem já
   * recebeu este passo deste ciclo ou já levou 2 na semana (1 leitura por página). Mais antiga primeiro (a que sai da
   * janela de 7 dias antes), em páginas, até RUN_LIMIT: as contas depois da 300ª entram na rodada seguinte.
   */
  async findDueAccounts(now: Date): Promise<Array<{ userId: string; lastActivity: Date; step: ModelWaitingStep }>> {
    const idleSince = new Date(now.getTime() - FIRST_NUDGE_MS);
    const windowStart = new Date(now.getTime() - MAX_IDLE_MS);
    const weekAgo = new Date(now.getTime() - 7 * DAY_MS);
    const userWhere: Prisma.UserWhereInput = {
      isActive: true,
      marketingOptOut: false,
      OR: [{ signupBrand: null }, { signupBrand: { not: 'funvmake' } }],
      influencers: { some: { is_deleted: false } },
      emailSequenceLogs: { none: { emailKey: PROACTIVE_OPT_OUT_KEY } },
    };
    const due: Array<{ userId: string; lastActivity: Date; step: ModelWaitingStep }> = [];
    for (let page = 0; page < SCAN_MAX_PAGES && due.length < RUN_LIMIT; page++) {
      const rows = await this.prisma.generation.groupBy({
        by: ['userId'],
        where: { createdAt: { gte: windowStart }, user: userWhere },
        _max: { createdAt: true },
        having: { createdAt: { _max: { lte: idleSince } } },
        orderBy: { _max: { createdAt: 'asc' } },
        skip: page * SCAN_PAGE,
        take: SCAN_PAGE,
      });
      if (!rows.length) break;
      const logs = await this.prisma.emailSequenceLog.findMany({
        where: { sequence: MODEL_WAITING_SEQUENCE, sentAt: { gte: weekAgo }, userId: { in: rows.map((row) => row.userId) } },
        select: { userId: true, emailKey: true },
      });
      const keys = new Set(logs.map((log) => log.emailKey));
      const weekCount = new Map<string, number>();
      for (const log of logs) weekCount.set(log.userId, (weekCount.get(log.userId) ?? 0) + 1);
      for (const row of rows) {
        const lastActivity = row._max?.createdAt;
        if (!lastActivity) continue;
        const step = dueModelWaitingStep(now.getTime() - lastActivity.getTime());
        if (!step) continue;
        if ((weekCount.get(row.userId) ?? 0) >= MAX_NUDGES_PER_WEEK) continue;
        if (keys.has(modelWaitingKey(row.userId, lastActivity, step))) continue;
        due.push({ userId: row.userId, lastActivity, step });
        if (due.length >= RUN_LIMIT) break;
      }
      if (rows.length < SCAN_PAGE) break;
    }
    return due;
  }

  /** Um envio para uma conta parada. true = saiu agora. */
  async nudge(userId: string, lastActivity: Date, now: Date): Promise<boolean> {
    const step = dueModelWaitingStep(now.getTime() - lastActivity.getTime());
    if (!step) return false;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        locale: true,
        country: true,
        signupBrand: true,
        isActive: true,
        marketingOptOut: true,
      },
    });
    if (!user || !user.isActive || user.marketingOptOut) return false;
    // Só a TAML: o botão abre o estúdio 18+ (/x) da TAML, e a Funvmake white é só white.
    if (resolveBrand(user.signupBrand).key !== 'taml') return false;

    const [optOut, sentThisWeek] = await Promise.all([
      this.prisma.emailSequenceLog.findUnique({
        where: { userId_emailKey: { userId, emailKey: PROACTIVE_OPT_OUT_KEY } },
        select: { id: true },
      }),
      this.prisma.emailSequenceLog.count({
        where: { userId, sequence: MODEL_WAITING_SEQUENCE, sentAt: { gte: new Date(now.getTime() - 7 * DAY_MS) } },
      }),
    ]);
    if (optOut || sentThisWeek >= MAX_NUDGES_PER_WEEK) return false;

    // só quem tem modelo criada
    const influencer = await this.prisma.influencers.findFirst({
      where: { user_id: userId, is_deleted: false },
      orderBy: { updated_at: 'desc' },
      select: { id: true, name: true },
    });
    if (!influencer) return false;

    // a última criação dela com foto (a da modelo primeiro)
    const lastCreation = await this.prisma.generation.findFirst({
      where: {
        userId,
        status: GenerationStatus.COMPLETED,
        isDeleted: false,
        type: { in: CREATION_TYPES },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        outputs: { some: {} },
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        type: true,
        prompt: true,
        creditsConsumed: true,
        influencer_id: true,
        influencers: { select: { id: true, name: true, is_deleted: true } },
        outputs: { orderBy: { order: 'asc' }, take: 1, select: { url: true, thumbnailUrl: true, mimeType: true } },
      },
    });
    const picked = lastCreation ? creationImageFor(lastCreation.type, lastCreation.outputs[0]) : null;
    if (!lastCreation || !picked) return false;
    const { imageUrl, isVideo } = picked;

    const model =
      lastCreation.influencers && !lastCreation.influencers.is_deleted ? lastCreation.influencers : influencer;
    const modelName = (model.name ?? '').trim().slice(0, 40) || 'Mia';

    let claimId: string;
    try {
      const claim = await this.prisma.emailSequenceLog.create({
        data: { userId, sequence: MODEL_WAITING_SEQUENCE, emailKey: modelWaitingKey(userId, lastActivity, step) },
        select: { id: true },
      });
      claimId = claim.id;
    } catch (error: unknown) {
      if ((error as { code?: string } | null)?.code === 'P2002') return false;
      throw error;
    }

    // e-mail saiu = a reserva fica (senão a próxima hora reenviaria o mesmo e-mail enquanto o sino falhar)
    let emailSent = false;
    try {
      const locale = emailLocaleOf(user);
      const sitePath = sitePathFor(toMailLocale(locale));
      const studioPath = studioPathFor(lastCreation.prompt, model.id, isVideo);
      const cost = Math.max(0, lastCreation.creditsConsumed);
      const { subject, body } = buildModelWaitingEmail(
        {
          modelName,
          imageUrl,
          ctaUrl: `${appBaseUrl()}/${sitePath}${studioPath}&utm_source=email&utm_campaign=model_waiting_${step}`,
          cost,
        },
        locale,
        { mia: showMiaFor(user.signupBrand) },
      );
      const resendId = await sendMiaEmail(this.emailService, { recipient: user, subject, bodyMarkdown: body, marketing: true });
      if (resendId) {
        emailSent = true;
        await this.prisma.emailSequenceLog
          .update({ where: { id: claimId }, data: { resendEmailId: resendId } })
          .catch(() => undefined);
      }
      const bell = this.notifications.create(userId, MODEL_WAITING_TYPE, {
        key: modelWaitingKey(userId, lastActivity, step),
        step,
        reason: modelWaitingTitle(modelName, locale),
        modelName,
        imageUrl,
        ctaPath: studioPath,
        ctaLabel: modelWaitingCtaLabel(cost, locale),
        cost,
        generationId: lastCreation.id,
      });
      await (emailSent
        ? bell.catch((error: unknown) => this.logger.warn(`Sino "modelo esperando" falhou (e-mail já saiu): ${messageOf(error)}`))
        : bell);
      return true;
    } catch (error: unknown) {
      if (!emailSent) await this.prisma.emailSequenceLog.delete({ where: { id: claimId } }).catch(() => undefined);
      throw error;
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
