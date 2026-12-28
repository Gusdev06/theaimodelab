import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ContentReportStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UploadsService } from '../uploads/uploads.service';
import {
  EvidenceCandidate,
  HoldReport,
  generationsCitedByReports,
  holdAccountEmail,
  minorBlockedGenerationIds,
  reportCaseOpen,
} from '../users/account-erasure.service';
import { CronLoggerService } from './cron-logger.service';

const SCHEDULE = '0 3 * * *';
/** Gerações vencidas marcadas como apagadas por rodada (o mesmo teto de antes). */
const BATCH_SIZE = 200;
/**
 * Páginas lidas por rodada. As gerações que ficam (evidência) continuam vencidas e nunca saem da consulta; por isso a
 * leitura não recomeça do menor id a cada rodada: continua de onde a anterior parou e dá a volta no começo (ver
 * selectExpired), e nenhuma quantidade de evidência trava a fila.
 */
const MAX_SCAN_PAGES = 10;
const REPORT_PAGE = 1000;

/**
 * Modelo salva (web: lib/influencer-card.ts e lib/influencer-folder.ts). A web reconhece a pasta da modelo pela FICHA
 * na description (JSON que começa com {"v":1), não pelo nome ("Modelo · nome" é cosmético: a cliente pode renomear), e o
 * índice "Minhas influencers" sem diferença de maiúsculas. A identidade da modelo são só os ids da ficha: a base (id
 * completo) e pack, capa e extras (id curto = os 8 últimos caracteres). Vídeo, fala, feed e foto nova que o estúdio
 * também põe na pasta NÃO entram: vencem como o resto da galeria.
 */
export const MODEL_CARD_PREFIX = '{"v":1';
export const MODEL_INDEX_FOLDER_NAME = 'Minhas influencers';
const MODEL_CARD_MAX_LENGTH = 1000;
const SHORT_ID_LENGTH = 8;
const MAX_EXTRA_REFS = 2;
/** Pastas lidas por página na guarda (hoje são ~540 pastas de modelo e índice na base inteira: 3 páginas). */
const KEEP_FOLDER_PAGE = 200;
/**
 * A guarda lê TODAS as pastas de modelo antes de qualquer seleção. Um teto silencioso deixava as pastas depois dele sem
 * guarda, e a foto delas vencia (revisão do PR #153: nome e description da pasta são livres, então dá para encher a
 * leitura de pastas falsas). Este número só existe contra laço sem fim: passar dele para a rodada sem apagar nada
 * (falha fechada), nunca apaga sem ter lido tudo.
 */
export const KEEP_MAX_FOLDER_PAGES = 1000;

export interface ModelCardIds {
  /** id completo da foto base */
  base: string;
  /** ids curtos (pack, capa e extras), casados pelo fim do id */
  short: string[];
}

/** Os ids da identidade gravados na ficha; null = a description não é ficha de modelo (pasta comum). */
export function modelCardIds(description: string | null | undefined): ModelCardIds | null {
  if (
    typeof description !== 'string' ||
    description.length > MODEL_CARD_MAX_LENGTH ||
    !description.startsWith(MODEL_CARD_PREFIX)
  )
    return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(description);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const card = parsed as Record<string, unknown>;
  if (card.v !== 1 || typeof card.b !== 'string' || card.b.length === 0) return null;
  const short: string[] = [];
  const pushShort = (value: unknown) => {
    if (typeof value === 'string' && value.length >= SHORT_ID_LENGTH) short.push(value);
  };
  if (card.k && typeof card.k === 'object' && !Array.isArray(card.k)) {
    for (const value of Object.values(card.k as Record<string, unknown>)) pushShort(value);
  }
  pushShort(card.c);
  if (Array.isArray(card.x)) card.x.slice(0, MAX_EXTRA_REFS).forEach(pushShort);
  return { base: card.b, short };
}

export function isModelIndexFolderName(name: string): boolean {
  return name.trim().toLowerCase() === MODEL_INDEX_FOLDER_NAME.toLowerCase();
}

/** GALLERY_KEEP_MODEL_PHOTOS=off desliga a guarda das fotos de modelo: o cron volta a vencer tudo pelo prazo. */
export function keepModelPhotosEnabled(): boolean {
  return process.env.GALLERY_KEEP_MODEL_PHOTOS?.trim().toLowerCase() !== 'off';
}

/** Geração vencida lida para a limpeza (com o que uma denúncia pode citar dela). */
interface ExpiredGeneration {
  id: string;
  userId: string;
  userAvatarId: string | null;
  voiceProfileId: string | null;
  user: { id: string; email: string };
}

export interface GalleryCleanupSelection {
  /** gerações vencidas que podem sair da galeria */
  expired: string[];
  /** gerações vencidas que ficam por serem evidência (denúncia em aberto ou bloqueio por menor) */
  keptAsEvidence: number;
  /** a leitura parou no teto de páginas: pode haver mais vencidas para a próxima rodada (que continua dali) */
  scanCapped: boolean;
}

@Injectable()
export class GalleryCleanupService {
  private readonly logger = new Logger(GalleryCleanupService.name);
  /**
   * Id da última geração lida pela rodada anterior NESTE processo: a próxima continua depois dele e dá a volta no
   * começo. null = começa do menor id (1ª rodada depois de subir, ou a anterior deu a volta inteira). Em memória de
   * propósito: reiniciar o processo só faz a leitura voltar ao começo (a passada inteira é a reserva).
   */
  private resumeAfter: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadsService: UploadsService,
    private readonly cronLogger: CronLoggerService,
  ) {}

  @Cron(SCHEDULE)
  async handleGalleryCleanup() {
    try {
      return await this.cronLogger.wrap(
        {
          cronName: 'GalleryCleanupService.handleGalleryCleanup',
          schedule: SCHEDULE,
        },
        async () => {
          const now = new Date();
          // Antes da seleção: a foto de modelo que venceu hoje ainda sai do prazo em vez de sair da galeria. Se a guarda
          // falhar, a rodada para aqui (nada é apagado) e a próxima tenta de novo.
          const keptAsModel = await this.keepModelPhotos();
          if (keptAsModel > 0) {
            this.logger.log(
              `${keptAsModel} model photo(s) lost the gallery deadline (saved model identity)`,
            );
          }
          const selection = await this.selectExpired(now);

          if (selection.keptAsEvidence > 0) {
            this.logger.log(
              `${selection.keptAsEvidence} expired generation(s) kept as evidence (open report or minor block)`,
            );
          }
          if (selection.scanCapped) {
            this.logger.warn(
              `Gallery cleanup read ${MAX_SCAN_PAGES} page(s) without filling the batch: the next run resumes from where this one stopped`,
            );
          }
          if (selection.expired.length === 0) {
            return {
              expiredFound: 0,
              keptAsEvidence: selection.keptAsEvidence,
              keptAsModel,
              scanCapped: selection.scanCapped,
            };
          }

          // As mesmas travas de novo na escrita: a guarda legal pode ter tirado o prazo (expiresAt = null) entre a
          // leitura e aqui. Conta inativa sem guarda (exclusão LGPD já feita, bloqueio pelo admin) vence como sempre:
          // a guarda é quem protege a evidência, tirando o prazo de todas as gerações da conta.
          const guard = {
            id: { in: selection.expired },
            isDeleted: false,
            expiresAt: { lte: now },
          };
          const marked = await this.prisma.generation.updateMany({
            where: guard,
            data: { isDeleted: true },
          });

          this.logger.log(
            `Marked ${marked.count} expired generations as deleted`,
          );

          const confirmed =
            marked.count === selection.expired.length
              ? selection.expired
              : (
                  await this.prisma.generation.findMany({
                    where: { ...guard, isDeleted: true },
                    select: { id: true },
                  })
                ).map((generation) => generation.id);

          for (const generationId of confirmed) {
            this.deleteGenerationFiles(generationId).catch((err) => {
              this.logger.warn(
                `Failed to delete S3 files for generation ${generationId}: ${(err as Error).message}`,
              );
            });
          }

          return {
            expiredFound: marked.count,
            keptAsEvidence: selection.keptAsEvidence,
            keptAsModel,
            scanCapped: selection.scanCapped,
          };
        },
      );
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        `Gallery cleanup cron failed: ${failure.message}`,
        failure.stack,
      );
    }
  }

  /**
   * A foto que é a identidade de uma modelo salva perde o prazo da galeria (expiresAt = null): a base, o pack, a capa e
   * as referências extras da ficha, e as fotos do índice "Minhas influencers". Sem isto a modelo sumia com a galeria em
   * 7 dias sem assinatura e quem assinava depois já a tinha perdido (INF-01 e LIB-01 da auditoria de 28/12; decisão do
   * dono em 28/12). Só vale para a geração da PRÓPRIA dona da pasta, com conta ativa (conta bloqueada vence como sempre;
   * a exclusão LGPD apaga as gerações por conta própria). Mão única: a foto que perdeu o prazo não o recebe de volta se
   * sair da ficha depois (devolver exige guardar o motivo; rever junto com o TKT-135). Custo de armazenamento perto de
   * zero: até ~10 fotos por modelo, e hoje o cron só apaga as miniaturas (TKT-135).
   */
  async keepModelPhotos(): Promise<number> {
    if (!keepModelPhotosEnabled()) return 0;
    let kept = 0;
    let cursor: string | null = null;
    for (let page = 0; ; page++) {
      if (page >= KEEP_MAX_FOLDER_PAGES) {
        throw new Error(
          `Model photo guard read ${KEEP_MAX_FOLDER_PAGES} folder page(s) without finishing: cleanup stopped, nothing deleted`,
        );
      }
      const folders: Array<{
        id: string;
        userId: string;
        name: string;
        description: string | null;
        generationFolders: Array<{ generation: { id: string; userId: string } }>;
      }> = await this.prisma.folder.findMany({
        where: {
          user: { isActive: true },
          OR: [
            { description: { startsWith: MODEL_CARD_PREFIX } },
            {
              // contains no banco (que não apara espaços); quem decide é isModelIndexFolderName, que apara como a web
              name: { contains: MODEL_INDEX_FOLDER_NAME, mode: 'insensitive' },
              // índice sem foto com prazo não tem o que guardar: nem entra na leitura (não ocupa página)
              generationFolders: {
                some: { generation: { isDeleted: false, expiresAt: { not: null } } },
              },
            },
          ],
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: {
          id: true,
          userId: true,
          name: true,
          description: true,
          generationFolders: {
            where: { generation: { isDeleted: false, expiresAt: { not: null } } },
            select: { generation: { select: { id: true, userId: true } } },
          },
        },
        orderBy: { id: 'asc' },
        take: KEEP_FOLDER_PAGE,
      });
      if (folders.length === 0) break;

      const keep = new Set<string>();
      // donas por base: uma ficha de OUTRA conta citando a mesma base não pode tirar a guarda da dona (revisão do GPT)
      const baseOwners = new Map<string, Set<string>>();
      for (const folder of folders) {
        const own = folder.generationFolders
          .map(({ generation }) => generation)
          .filter((generation) => generation.userId === folder.userId);
        const card = modelCardIds(folder.description);
        if (card) {
          const owners = baseOwners.get(card.base) ?? new Set<string>();
          owners.add(folder.userId);
          baseOwners.set(card.base, owners);
          for (const generation of own) {
            if (
              generation.id === card.base ||
              card.short.some((short) => generation.id.endsWith(short))
            )
              keep.add(generation.id);
          }
        } else if (isModelIndexFolderName(folder.name)) {
          for (const generation of own) keep.add(generation.id);
        }
      }
      // a base da ficha que não está em nenhuma das pastas lidas (ex.: índice apagado) também é a identidade
      const missingBases = [...baseOwners.keys()].filter((id) => !keep.has(id));
      if (missingBases.length > 0) {
        const bases: Array<{ id: string; userId: string }> =
          await this.prisma.generation.findMany({
            where: {
              id: { in: missingBases },
              isDeleted: false,
              expiresAt: { not: null },
            },
            select: { id: true, userId: true },
          });
        for (const base of bases) {
          if (baseOwners.get(base.id)?.has(base.userId)) keep.add(base.id);
        }
      }

      if (keep.size > 0) {
        const updated = await this.prisma.generation.updateMany({
          where: {
            id: { in: [...keep] },
            isDeleted: false,
            expiresAt: { not: null },
            user: { isActive: true },
          },
          data: { expiresAt: null },
        });
        kept += updated.count;
      }
      if (folders.length < KEEP_FOLDER_PAGE) break;
      cursor = folders[folders.length - 1].id;
    }
    return kept;
  }

  /**
   * Gerações vencidas que podem sair da galeria. Ficam de fora (evidência, nunca apagadas por aqui):
   * - de conta sob guarda legal: a guarda tira o prazo (expiresAt = null) de todas as gerações da conta e o processador
   *   não grava prazo para conta inativa, então elas nem entram na consulta;
   * - citadas por denúncia com o caso aberto (não descartada e sem a evidência liberada), pela própria geração, por um
   *   post dela, pelo avatar ou voz usados, ou pelo perfil ou e-mail da dona;
   * - com bloqueio por menor de idade ligado a elas (content_safety_events.generation_id) ainda não liberado.
   *
   * A leitura é em anel: começa depois da última geração lida pela rodada anterior (resumeAfter), vai até o fim e dá a
   * volta do começo até o ponto de partida, no máximo MAX_SCAN_PAGES páginas. Quando a volta fecha, a próxima rodada
   * começa do começo (passada inteira); quando para no teto ou com o lote cheio, a próxima continua dali.
   */
  async selectExpired(now: Date): Promise<GalleryCleanupSelection> {
    const expired: string[] = [];
    let keptAsEvidence = 0;
    let openReports: Array<Pick<HoldReport, 'target' | 'description'>> | null =
      null;
    const start = this.resumeAfter;
    // 1º trecho: depois do ponto de partida até o fim; 2º (a volta): do começo até o ponto de partida
    let wrapped = start === null;
    let cursor: string | null = start;
    let lastRead: string | null = null;
    let pages = 0;
    let scanCapped = false;
    let fullPass = false;

    while (expired.length < BATCH_SIZE) {
      if (pages >= MAX_SCAN_PAGES) {
        scanCapped = true;
        break;
      }
      pages++;
      const idRange: { gt?: string; lte?: string } = {};
      if (cursor) idRange.gt = cursor;
      if (wrapped && start) idRange.lte = start;
      const page: ExpiredGeneration[] = await this.prisma.generation.findMany({
        where: {
          expiresAt: { lte: now },
          isDeleted: false,
          ...(idRange.gt || idRange.lte ? { id: idRange } : {}),
        },
        select: {
          id: true,
          userId: true,
          userAvatarId: true,
          voiceProfileId: true,
          user: { select: { id: true, email: true } },
        },
        orderBy: { id: 'asc' },
        take: BATCH_SIZE,
      });

      let batchFull = false;
      if (page.length > 0) {
        openReports ??= await this.readOpenReports();
        const held = await this.evidenceAmong(page, openReports);
        for (const generation of page) {
          if (expired.length >= BATCH_SIZE) {
            batchFull = true;
            break;
          }
          lastRead = generation.id;
          if (held.has(generation.id)) {
            keptAsEvidence++;
            continue;
          }
          expired.push(generation.id);
        }
        cursor = page[page.length - 1].id;
      }
      // lote cheio no meio da página: o resto dela fica para a próxima rodada (que continua de lastRead)
      if (batchFull) break;
      if (page.length < BATCH_SIZE) {
        if (wrapped) {
          fullPass = true;
          break;
        }
        wrapped = true;
        cursor = null;
      }
    }

    this.resumeAfter = fullPass ? null : lastRead;
    return { expired, keptAsEvidence, scanCapped };
  }

  /** Denúncias com o caso aberto (todas, em páginas; a tabela é pequena e a leitura é uma vez por rodada). */
  private async readOpenReports(): Promise<
    Array<Pick<HoldReport, 'target' | 'description'>>
  > {
    const open: Array<Pick<HoldReport, 'target' | 'description'>> = [];
    let cursor: string | null = null;
    for (;;) {
      const page: Array<
        Pick<
          HoldReport,
          'id' | 'status' | 'evidenceReleasedAt' | 'target' | 'description'
        >
      > = await this.prisma.contentReport.findMany({
        where: {
          status: { not: ContentReportStatus.DISMISSED },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        select: {
          id: true,
          status: true,
          evidenceReleasedAt: true,
          target: true,
          description: true,
        },
        orderBy: { id: 'asc' },
        take: REPORT_PAGE,
      });
      for (const report of page) if (reportCaseOpen(report)) open.push(report);
      if (page.length < REPORT_PAGE) break;
      cursor = page[page.length - 1].id;
    }
    return open;
  }

  /** Ids da página que são evidência: bloqueio por menor ligado à geração ou citação por denúncia em aberto. */
  private async evidenceAmong(
    page: ExpiredGeneration[],
    openReports: Array<Pick<HoldReport, 'target' | 'description'>>,
  ): Promise<Set<string>> {
    const ids = page.map((generation) => generation.id);
    const held = await minorBlockedGenerationIds(this.prisma, ids);
    if (openReports.length === 0) return held;

    const posts = await this.prisma.communityPost.findMany({
      where: { generationId: { in: ids } },
      select: { id: true, generationId: true },
    });
    const candidates: EvidenceCandidate[] = page.map((generation) => ({
      id: generation.id,
      userId: generation.userId,
      email: holdAccountEmail(generation.user),
      userAvatarId: generation.userAvatarId,
      voiceProfileId: generation.voiceProfileId,
    }));
    for (const id of generationsCitedByReports(openReports, candidates, posts))
      held.add(id);
    return held;
  }

  /**
   * ATENÇÃO, não corrigir sem resolver o TKT-135 antes: as saídas das gerações ficam em `generations/<id>/` (é o que os
   * provedores gravam), então `outputs/<id>/` aqui não apaga o arquivo de verdade, só as miniaturas saem. Trocar o
   * prefixo agora começaria a apagar arquivos de planos pagos enquanto a retenção nula do TKT-135 estiver aberta.
   */
  private async deleteGenerationFiles(generationId: string): Promise<void> {
    const [outputsDeleted, thumbnailsDeleted] = await Promise.all([
      this.uploadsService.deleteByPrefix(`outputs/${generationId}/`),
      this.uploadsService.deleteByPrefix(`thumbnails/${generationId}/`),
    ]);

    if (outputsDeleted + thumbnailsDeleted > 0) {
      this.logger.log(
        `Deleted ${outputsDeleted + thumbnailsDeleted} S3 file(s) for expired generation ${generationId}`,
      );
    }
  }
}
