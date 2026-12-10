import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { FreeGenerationType, Prisma } from '@prisma/client';
import { PP_BUNDLE_DEAD_TYPE_SWAP, isPpBundleLiveTypesEnabled } from './bundle-live-types';
import {
  COCKPIT_ISCA_EMAILED_SOURCE,
  COCKPIT_ISCA_GRANT_SOURCE,
  MARK_PRODUCT_CODE_KEY,
  isCockpitIscaSource,
} from './grant-sources';

export type FreeGenerationBundle = Partial<Record<FreeGenerationType, number>>;

/**
 * Bundle padrão entregue por compra do curso na Hubla:
 * 1 geração de cada tipo.
 */
export const DEFAULT_HUBLA_BUNDLE: FreeGenerationBundle = {
  NB2: 1,
  NB_PRO: 1,
  FACE_SWAP: 1,
  VIRTUAL_TRY_ON: 1,
  THEAIMODELAB_FAST: 1,
  UPSCALE: 1,
};

/**
 * Bundle entregue na compra do CURSO via Perfect Pay.
 * 2 gerações de cada modelo — TODOS os modelos, exceto SEEDANCE_2
 * (custo muito alto). Cobre imagem (básica + premium), ferramentas e vídeo.
 */
export const PERFECTPAY_COURSE_BUNDLE: FreeGenerationBundle = {
  // Imagem básica
  NB2: 2,
  NB_PRO: 2,
  GPT_IMAGE_2: 2,
  GPT_IMAGE_2_5: 2,
  SEEDREAM_LITE: 2,
  // Imagem premium (GROK_IMAGINE e GEMINI_OMNI são VÍDEO: credit_costs e DTO; a nota antiga os chamava de imagem)
  GROK_IMAGINE: 2,
  GEMINI_OMNI: 2,
  SEM_CENSURA: 2,
  DEEPDEEP: 2,
  // Vídeo Veo 3.1 do provedor próprio (desligado): valem no Veo 3 Fast da kie (TKT-496, credits/veo-legacy-free.ts)
  THEAIMODELAB_QUALITY: 2,
  THEAIMODELAB_FAST: 2,
  // Ferramentas
  FACE_SWAP: 2,
  VIRTUAL_TRY_ON: 2,
  UPSCALE: 2,
  MOTION_CONTROL: 2,
  // Vídeo (exceto SEEDANCE_2)
  VEO_FAST: 2,
  VEO_MAX: 2,
  KLING_V3_TURBO: 2,
  COMFYDEPLOY_WAN: 2,
};

type EnvLike = Record<string, string | undefined>;

export {
  PP_BUNDLE_DEAD_TYPE_SWAP,
  isPpBundleLiveTypesEnabled,
  liveFreeGenerationType,
} from './bundle-live-types';

function swapDeadTypes(base: FreeGenerationBundle, env: EnvLike): FreeGenerationBundle {
  if (!isPpBundleLiveTypesEnabled(env)) return base;
  const bundle: FreeGenerationBundle = { ...base };
  for (const [dead, live] of Object.entries(PP_BUNDLE_DEAD_TYPE_SWAP) as [FreeGenerationType, FreeGenerationType][]) {
    const amount = bundle[dead] ?? 0;
    delete bundle[dead];
    if (amount > 0) bundle[live] = (bundle[live] ?? 0) + amount;
  }
  return bundle;
}

/** Bundle do Pack para a venda que chega agora (sem a env, o mesmo PERFECTPAY_COURSE_BUNDLE de sempre). */
export function perfectpayCourseBundle(env: EnvLike = process.env): FreeGenerationBundle {
  return swapDeadTypes(PERFECTPAY_COURSE_BUNDLE, env);
}

/** Bundle da Hubla/Hotmart/CartPanda para a venda que chega agora (sem a env, o DEFAULT_HUBLA_BUNDLE de sempre). */
export function hublaDefaultBundle(env: EnvLike = process.env): FreeGenerationBundle {
  return swapDeadTypes(DEFAULT_HUBLA_BUNDLE, env);
}

/**
 * C2 (auditoria 29/11): a verificação deu FALSA para hoje. Os produtos baratos (bump, vídeo, VIP) da brain2 não
 * chegam a este webhook (401 desde 29/10, TKT-177), a renovação recorrente sem plano já sai antes, e os únicos
 * produtos que recebem o bundle por aqui são PPPBEQL0 (AI Influencer Pack US$ 27, checkout FR) e PPPBEKMJ, que
 * prometem as 38. Por isso a trava fica INERTE: sem PP_BUNDLE_PRODUCT_CODES, todo produto fora de plano/pacote ganha,
 * igual hoje. É proteção para o dia em que o TKT-177 religar o webhook da brain2: só então gravar
 *   PP_BUNDLE_PRODUCT_CODES=PPPBFJAQ,PPPBFJAR,PPPBFM1J,PPPBFHBE,PPPBFHC5,PPPBEQL0
 * (+ PPPBEKMJ se a página dele prometer as gerações). Produto fora da lista: registra e responde processed:false.
 * NUNCA gravar sem o PPPBEQL0, ou o pack de US$ 27 perde as 38 prometidas.
 */
export function parsePpBundleProductCodes(env: EnvLike = process.env): ReadonlySet<string> | null {
  const raw = env.PP_BUNDLE_PRODUCT_CODES;
  if (raw === undefined || raw.trim() === '') return null;
  return new Set(
    raw
      .split(',')
      .map((code) => code.trim().toUpperCase())
      .filter(Boolean),
  );
}

export function ppProductGetsBundle(productCode: unknown, env: EnvLike = process.env): boolean {
  const allowed = parsePpBundleProductCodes(env);
  if (!allowed) return true;
  const code = typeof productCode === 'string' ? productCode.trim().toUpperCase() : '';
  return code.length > 0 && allowed.has(code);
}

/**
 * C3 (auditoria 29/11): o webhook da API SOMA o bundle (+2 por tipo) e o reforço da isca no cockpit GRAVA o valor
 * absoluto (2) pelo PATCH /admin/users/:id/free-generations. Se o cockpit aplica a venda primeiro e o webhook da mesma
 * venda chega depois, a conta fica com 4 por tipo; se o webhook aplica primeiro e a cliente já usou algumas, o
 * cockpit recarrega os tipos usados. Dedupe POR VENDA: com PP_BUNDLE_SALE_DEDUPE=on e o sale_code no PATCH, o
 * cockpit reserva a venda com a MESMA chave do webhook (perfectpay-sale-<código>): uma marca já consumida pela conta,
 * cujo bundle guarda o que o cockpit gravou de fato (tipo por tipo), para o reembolso conseguir retirar. O webhook que
 * chegar depois acha a chave e não cria outro bundle (manda só o e-mail de acesso, uma vez); o cockpit que chegar
 * depois de o webhook já ter entregue essa venda não grava nada. Outra venda (quem comprou 2 vezes) tem outra chave e
 * recebe normal. Venda já reembolsada não recebe nada.
 */
export {
  COCKPIT_ISCA_GRANT_SOURCE,
  COCKPIT_ISCA_EMAILED_SOURCE,
  MARK_PRODUCT_CODE_KEY,
  PACK_SALE_LIVE_SOURCES,
} from './grant-sources';

export function isPpBundleSaleDedupeEnabled(env: EnvLike = process.env): boolean {
  return (env.PP_BUNDLE_SALE_DEDUPE ?? '').trim().toLowerCase() === 'on';
}

/** Mesma chave do webhook da Perfect Pay (extractSaleEventId). Aceita o código puro ou já com o prefixo. */
export function perfectpaySaleEventIdFor(saleCode: string): string | null {
  const code = saleCode.trim().replace(/^perfectpay-sale-/, '').replace(/^perfectpay-/, '');
  return code ? `perfectpay-sale-${code}` : null;
}

export type ManualSaleClaim =
  | 'apply' // venda reservada (ou já reservada pelo próprio cockpit): grava
  | 'already_delivered' // o webhook já entregou essa venda a esta conta: não grava
  | 'pending_in_api' // o webhook guardou a venda e ainda não aplicou: aplica no login/cadastro, não grava agora
  | 'other_account' // a venda já foi para outra conta: não grava
  | 'refunded'; // a venda foi reembolsada: não grava

type GrantClient = Pick<Prisma.TransactionClient, 'pendingFreeGenerationGrant'>;

function productCodeFor(raw: string | null | undefined): string | null {
  const code = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  return code || null;
}

function isCockpitMarkFor(grant: { source: string; consumedByUserId: string | null }, userId: string): boolean {
  return isCockpitIscaSource(grant.source) && grant.consumedByUserId === userId;
}

export async function claimPerfectpaySaleForManualGrant(
  client: GrantClient,
  params: { userId: string; email: string; saleCode: string; productCode?: string | null },
  attempt = 0,
): Promise<ManualSaleClaim> {
  const eventId = perfectpaySaleEventIdFor(params.saleCode);
  if (!eventId) return 'apply';
  const grants = await client.pendingFreeGenerationGrant.findMany({
    where: { OR: [{ externalEventId: eventId }, { externalEventId: { startsWith: `${eventId}-` } }] },
  });
  const live = grants.filter((grant) => !grant.source.endsWith(':refunded'));
  if (live.length === 0 && grants.length > 0) return 'refunded';
  if (live.length === 0) {
    try {
      await client.pendingFreeGenerationGrant.create({
        data: {
          email: params.email.trim().toLowerCase(),
          // o código do produto fica na marca: o webhook_logs da venda pode nem existir (cartão e crédito diário)
          bundle: (productCodeFor(params.productCode)
            ? { [MARK_PRODUCT_CODE_KEY]: productCodeFor(params.productCode) }
            : {}) as Prisma.InputJsonValue,
          source: COCKPIT_ISCA_GRANT_SOURCE,
          externalEventId: eventId,
          consumedByUserId: params.userId,
          consumedAt: new Date(),
        },
      });
      return 'apply';
    } catch (error: unknown) {
      // o webhook gravou a mesma venda ao mesmo tempo: relê e decide de novo (uma vez)
      if ((error as { code?: string } | null)?.code === 'P2002') {
        if (attempt === 0) return claimPerfectpaySaleForManualGrant(client, params, 1);
        // a linha existe e não apareceu na releitura: não grava (sem 500 para o reforço), a API decide a venda
        return 'pending_in_api';
      }
      throw error;
    }
  }
  if (live.some((grant) => isCockpitMarkFor(grant, params.userId))) {
    return 'apply';
  }
  if (live.some((grant) => grant.consumedByUserId === params.userId)) return 'already_delivered';
  if (live.some((grant) => grant.consumedByUserId === null)) return 'pending_in_api';
  return 'other_account';
}

/**
 * Depois do PATCH do cockpit: soma na marca da venda o que foi gravado de fato naquele tipo (o PATCH é absoluto, então
 * só a diferença conta). É o que o revokeForRefund retira no reembolso. O reforço do cockpit grava um tipo por vez.
 */
export async function recordManualSaleGrant(
  client: GrantClient,
  params: { userId: string; saleCode: string; type: FreeGenerationType; added: number },
): Promise<void> {
  if (params.added <= 0) return;
  const eventId = perfectpaySaleEventIdFor(params.saleCode);
  if (!eventId) return;
  const marks = await client.pendingFreeGenerationGrant.findMany({ where: { externalEventId: eventId } });
  const mark = marks.find((grant) => isCockpitMarkFor(grant, params.userId) && !grant.source.endsWith(':refunded'));
  if (!mark) return;
  const bundle: Record<string, number | string> = {};
  if (mark.bundle && typeof mark.bundle === 'object' && !Array.isArray(mark.bundle)) {
    for (const [key, raw] of Object.entries(mark.bundle)) {
      if (typeof raw === 'number' && Number.isFinite(raw)) bundle[key] = raw;
      // o código do produto (texto) segue na marca; parseBundle o ignora no reembolso
      else if (key === MARK_PRODUCT_CODE_KEY && typeof raw === 'string') bundle[key] = raw;
    }
  }
  const previous = bundle[params.type];
  bundle[params.type] = (typeof previous === 'number' ? previous : 0) + params.added;
  await client.pendingFreeGenerationGrant.update({
    where: { id: mark.id },
    data: { bundle: bundle as Prisma.InputJsonValue },
  });
}

@Injectable()
export class PendingGrantsService {
  private readonly logger = new Logger(PendingGrantsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * C3: o webhook da venda chegou depois do reforço do cockpit (createPending devolveu created=false por causa da
   * marca dele). O bundle já está na conta, mas o e-mail de acesso da isca só sai no webhook: devolve true UMA vez
   * por venda (a marca vira perfectpay:cockpit:emailed), para o webhook mandar o e-mail sem repetir no approved/completed.
   */
  async takeCockpitAccessEmail(saleEventId: string | null | undefined): Promise<boolean> {
    if (!saleEventId) return false;
    const taken = await this.prisma.pendingFreeGenerationGrant.updateMany({
      where: { externalEventId: saleEventId, source: COCKPIT_ISCA_GRANT_SOURCE },
      data: { source: COCKPIT_ISCA_EMAILED_SOURCE },
    });
    return taken.count > 0;
  }

  /**
   * Cria uma pending grant. Idempotente via externalEventId — se já existir
   * uma grant com o mesmo id externo, não cria outra.
   */
  async createPending(params: {
    email: string;
    bundle: FreeGenerationBundle;
    source: string;
    externalEventId?: string | null;
  }): Promise<{ created: boolean; id: string }> {
    const email = params.email.trim().toLowerCase();

    if (params.externalEventId) {
      const existing = await this.prisma.pendingFreeGenerationGrant.findUnique({
        where: { externalEventId: params.externalEventId },
      });
      if (existing) {
        return { created: false, id: existing.id };
      }
    }

    try {
      const created = await this.prisma.pendingFreeGenerationGrant.create({
        data: {
          email,
          bundle: params.bundle as Prisma.InputJsonValue,
          source: params.source,
          externalEventId: params.externalEventId ?? null,
        },
      });
      await this.applyToExistingAccount(email);
      return { created: true, id: created.id };
    } catch (error: any) {
      // Race on unique externalEventId — treat as idempotent hit
      if (error?.code === 'P2002') {
        const existing = await this.prisma.pendingFreeGenerationGrant.findUnique({
          where: { externalEventId: params.externalEventId! },
        });
        if (existing) return { created: false, id: existing.id };
      }
      throw error;
    }
  }

  /**
   * Consome todas as pending grants não utilizadas do email, creditando no
   * usuário recém-criado. Executado dentro de transação pra ser atômico com
   * o signup.
   */
  async consumeForUser(
    userId: string,
    email: string,
    tx?: Prisma.TransactionClient,
  ): Promise<number> {
    if (!tx) {
      // um upsert por tipo (até 19 por compra) num banco remoto: no limite padrão de 5 s a transação fechava no meio e
      // a compra ficava presa para sempre (TKT-432)
      return this.prisma.$transaction(
        (client) => this.consumeForUser(userId, email, client),
        { maxWait: 10_000, timeout: 30_000 },
      );
    }
    const client = tx;
    const normalizedEmail = email.trim().toLowerCase();

    const pendings = await client.pendingFreeGenerationGrant.findMany({
      where: {
        email: normalizedEmail,
        consumedByUserId: null,
      },
    });

    if (pendings.length === 0) return 0;

    let consumed = 0;
    for (const pending of pendings) {
      // Reserva atômica: webhook, cadastro e login podem consumir a mesma grant
      // ao mesmo tempo — só quem marcar primeiro credita.
      const claimed = await client.pendingFreeGenerationGrant.updateMany({
        where: { id: pending.id, consumedByUserId: null },
        data: { consumedByUserId: userId, consumedAt: new Date() },
      });
      if (claimed.count === 0) continue;
      consumed += 1;

      const bundle = this.parseBundle(pending.bundle);
      for (const [type, amount] of Object.entries(bundle)) {
        if (!amount || amount <= 0) continue;
        const freeType = type as FreeGenerationType;
        await client.userFreeGeneration.upsert({
          where: { userId_type: { userId, type: freeType } },
          create: { userId, type: freeType, remaining: amount },
          update: { remaining: { increment: amount } },
        });
      }
    }

    if (consumed > 0) {
      this.logger.log(
        `Consumed ${consumed} pending grant(s) for ${normalizedEmail} → user ${userId}`,
      );
    }
    return consumed;
  }

  /**
   * Comprador que JÁ tem conta: antes o bundle só era aplicado no cadastro e
   * ele nunca recebia (TKT-109). Falha aqui não derruba o webhook — o login
   * aplica de novo.
   */
  async applyToExistingAccount(email: string): Promise<number> {
    try {
      const user = await this.prisma.user.findFirst({
        where: { email: { equals: email.trim(), mode: 'insensitive' } },
        select: { id: true, email: true },
      });
      if (!user) return 0;
      return await this.consumeForUser(user.id, user.email);
    } catch (error) {
      this.logger.error(
        `Não consegui aplicar as gerações grátis de ${email} na conta existente: ${(error as Error).message}`,
      );
      return 0;
    }
  }

  /**
   * Reembolso/chargeback da isca: o bundle da venda deixa de valer. Grant ainda
   * não usada vira bundle vazio (a linha fica para o dedupe do evento); grant já
   * aplicada tira das gerações grátis o que ainda sobra (até o valor do bundle).
   * `saleEventId` é o id por venda; ids antigos com o status no fim também casam.
   */
  async revokeForRefund(
    saleEventId: string,
    reason: string,
  ): Promise<{ grants: number; removed: Record<string, number> }> {
    const grants = await this.prisma.pendingFreeGenerationGrant.findMany({
      where: {
        OR: [
          { externalEventId: saleEventId },
          { externalEventId: { startsWith: `${saleEventId}-` } },
        ],
      },
    });
    const removed: Record<string, number> = {};
    let revoked = 0;
    for (const grant of grants) {
      if (grant.source.endsWith(':refunded')) continue;
      const bundle = this.parseBundle(grant.bundle);
      await this.prisma.$transaction(async (tx) => {
        if (grant.consumedByUserId) {
          for (const [type, amount] of Object.entries(bundle)) {
            if (!amount || amount <= 0) continue;
            const freeType = type as FreeGenerationType;
            const row = await tx.userFreeGeneration.findUnique({
              where: {
                userId_type: { userId: grant.consumedByUserId, type: freeType },
              },
            });
            const take = Math.min(row?.remaining ?? 0, amount);
            if (take <= 0) continue;
            await tx.userFreeGeneration.update({
              where: {
                userId_type: { userId: grant.consumedByUserId, type: freeType },
              },
              data: { remaining: { decrement: take } },
            });
            removed[freeType] = (removed[freeType] ?? 0) + take;
          }
        }
        await tx.pendingFreeGenerationGrant.update({
          where: { id: grant.id },
          data: { bundle: {}, source: `${grant.source}:refunded` },
        });
      });
      revoked += 1;
    }
    if (revoked > 0) {
      this.logger.warn(
        `Isca reembolsada (${reason}) venda ${saleEventId}: ${revoked} grant(s) revogada(s); gerações retiradas ${JSON.stringify(removed)}`,
      );
    }
    return { grants: revoked, removed };
  }

  private parseBundle(value: Prisma.JsonValue): FreeGenerationBundle {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: FreeGenerationBundle = {};
    for (const [key, raw] of Object.entries(value)) {
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        out[key as FreeGenerationType] = raw;
      }
    }
    return out;
  }
}
