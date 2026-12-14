import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/** Prefixo com que o externalSubscriptionId da Cakto é salvo (ver cakto-webhook.service). */
const CAKTO_SUB_PREFIX = 'cakto-sub-';

/**
 * Resultado do cancelamento na Cakto. `not_found` (404) = a assinatura não existe NESTA conta da Cakto: pode viver em
 * outra conta e seguir cobrando, então nunca conta como cancelada.
 */
export type CaktoCancelResult = 'cancelled' | 'not_found';

/**
 * Cliente HTTP da API pública da Cakto (gateway BRL do Brasil). Hoje usado só para
 * CANCELAR a recorrência: quando o usuário cancela no painel, chamamos a Cakto de
 * fato — sem isso, marcar cancelAtPeriodEnd localmente não interrompia a cobrança
 * mensal, que seguia até o cliente cancelar manualmente no gateway.
 *
 * Auth: OAuth client credentials. POST /public_api/token/ (form-urlencoded com
 * client_id + client_secret) → access_token Bearer (expires_in ~36000s, sem
 * refresh). O token é cacheado em memória até perto de expirar.
 *
 * Credenciais só em env (CAKTO_CLIENT_ID / CAKTO_CLIENT_SECRET). Sem elas, o
 * service fica "não configurado" e o chamador degrada graciosamente (só marca
 * cancelAtPeriodEnd local, comportamento anterior).
 */
@Injectable()
export class CaktoApiService {
  private readonly logger = new Logger(CaktoApiService.name);
  private readonly baseUrl = 'https://api.cakto.com.br/public_api';
  private readonly clientId: string;
  private readonly clientSecret: string;

  private accessToken: string | null = null;
  private tokenExpiresAt = 0; // epoch ms

  constructor(private readonly configService: ConfigService) {
    this.clientId = this.configService.get<string>('CAKTO_CLIENT_ID', '').trim();
    this.clientSecret = this.configService
      .get<string>('CAKTO_CLIENT_SECRET', '')
      .trim();
  }

  isConfigured(): boolean {
    return Boolean(this.clientId && this.clientSecret);
  }

  /**
   * Normaliza o externalSubscriptionId salvo (`cakto-sub-<uuid>`) para o UUID puro
   * que a API da Cakto espera na rota /subscriptions/{id}/cancel/.
   */
  static toCaktoSubscriptionId(externalSubscriptionId: string): string {
    return externalSubscriptionId.startsWith(CAKTO_SUB_PREFIX)
      ? externalSubscriptionId.slice(CAKTO_SUB_PREFIX.length)
      : externalSubscriptionId;
  }

  /**
   * Cancela IMEDIATAMENTE a recorrência na Cakto (interrompe as cobranças futuras).
   * O acesso do usuário no app segue até o fim do período pago — quem controla isso
   * é o cancelAtPeriodEnd/cron, não esta chamada. A Cakto ainda dispara o webhook
   * `subscription_canceled` de volta, que é idempotente com o cancelamento local.
   *
   * 404 volta como `not_found` (não lança): quem chama decide, mas não pode dizer que a cobrança parou.
   */
  async cancelSubscription(externalSubscriptionId: string): Promise<CaktoCancelResult> {
    const id = CaktoApiService.toCaktoSubscriptionId(externalSubscriptionId);
    const token = await this.getAccessToken();
    const url = `${this.baseUrl}/subscriptions/${encodeURIComponent(id)}/cancel/`;

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': 'theaimodelab-api',
      },
    });

    if (!res.ok) {
      if (res.status === 404) {
        this.logger.warn(
          `Cakto subscription ${id} não encontrada nesta conta da Cakto (404): a cobrança pode seguir em outra conta, conferir no painel`,
        );
        return 'not_found';
      }
      const text = await res.text().catch(() => '');
      throw new Error(
        `Cakto cancel falhou: HTTP ${res.status} ${text.slice(0, 300)}`,
      );
    }

    this.logger.log(`Cakto subscription ${id} cancelada via API`);
    return 'cancelled';
  }

  /**
   * Matricula e-mails na área de membros (Cakto Members V3, 14/12/2026). Quem já tem conta na Cakto entra na hora;
   * quem não tem recebe o convite por e-mail da própria Cakto. Quem já é aluno volta como `ja_existe` (sem e-mail novo),
   * então repetir a chamada na renovação não duplica nada. Exige o escopo `members` na chave (403 sem ele).
   * Devolve o resumo da Cakto (`criados`, `convites`, `ja_existe`, `erros`) quando ela manda.
   */
  async enrollInMembersArea(
    memberAreaId: string,
    emails: readonly string[],
  ): Promise<Record<string, unknown> | null> {
    const items = emails
      .map((email) => email.trim().toLowerCase())
      .filter((email) => email.length > 0)
      .map((email) => ({ email }));
    if (items.length === 0) return null;

    const token = await this.getAccessToken();
    const url = `${this.baseUrl}/members/areas/${encodeURIComponent(memberAreaId)}/enrollments/import/`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'theaimodelab-api',
      },
      body: JSON.stringify({ items }),
    });

    const text = await res.text().catch(() => '');
    if (!res.ok) {
      throw new Error(`Cakto matrícula falhou: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    try {
      const parsed = text ? (JSON.parse(text) as { summary?: Record<string, unknown> }) : {};
      return parsed.summary ?? null;
    } catch {
      return null;
    }
  }

  private async getAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.accessToken && now < this.tokenExpiresAt) {
      return this.accessToken;
    }

    const form = new URLSearchParams();
    form.set('client_id', this.clientId);
    form.set('client_secret', this.clientSecret);

    const res = await fetch(`${this.baseUrl}/token/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': 'theaimodelab-api',
      },
      body: form.toString(),
    });

    const text = await res.text();
    let parsed: { access_token?: string; expires_in?: number } = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }

    if (!res.ok || !parsed.access_token) {
      throw new Error(
        `Cakto auth falhou: HTTP ${res.status} ${text.slice(0, 200)}`,
      );
    }

    this.accessToken = parsed.access_token;
    // Renova 60s antes de expirar por margem (default 36000s se a Cakto omitir).
    const ttlMs = (parsed.expires_in ?? 36000) * 1000;
    this.tokenExpiresAt = now + ttlMs - 60_000;
    return this.accessToken;
  }
}
