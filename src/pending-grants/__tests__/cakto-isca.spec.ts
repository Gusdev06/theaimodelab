import { CaktoWebhookService } from '../cakto-webhook.service';
import { caktoMembersAreaId, isCaktoIscaOffer, parseCaktoIscaOfferCodes } from '../cakto-isca';
import { hotmartSellsPack } from '../hotmart-webhook.service';
import { PERFECTPAY_COURSE_BUNDLE } from '../pending-grants.service';

/**
 * Isca (Pack 300+) vendida na Cakto em R$ e matrícula automática na área de membros da Cakto (14/12/2026).
 * A oferta da isca não é plano nem pacote: ganha o bundle do Pack por e-mail; toda compradora paga entra na área.
 */
const SECRET = 's-principal';
const ISCA_OFFER = 'dbq7tx3';
const AREA = 'area-academy';

function cakto(env: Record<string, string | undefined>, opts: { created?: boolean; plan?: unknown } = {}) {
  const paymentsService = {
    processCreditPurchase: jest.fn(async () => undefined),
    activateOrRenewPerfectpaySubscription: jest.fn(async () => ({ processed: true })),
  };
  const prisma = {
    user: { findUnique: jest.fn(async () => ({ id: 'user-9', referredByCode: null })) },
    plan: { findFirst: jest.fn(async () => opts.plan ?? null), findUnique: jest.fn(async () => null) },
    creditPackage: { findFirst: jest.fn(async () => null) },
  };
  const checkoutCodes = { findSaleTarget: jest.fn(async () => null) };
  const config = { get: jest.fn((key: string) => ({ CAKTO_WEBHOOK_SECRET: SECRET, ...env })[key]) };
  const pendingGrants = {
    createPending: jest.fn(async () => ({ created: opts.created ?? true, id: 'grant-1' })),
    revokeForRefund: jest.fn(async () => ({ grants: 1, removed: {} })),
  };
  const emailService = { sendPendingGrantsEmail: jest.fn(async () => undefined) };
  const caktoApi = {
    isConfigured: jest.fn(() => true),
    enrollInMembersArea: jest.fn(async () => ({ criados: 1 })),
  };
  const service = new CaktoWebhookService(
    config as any,
    { create: jest.fn(async () => ({ id: 'log-1' })) } as any,
    prisma as any,
    paymentsService as any,
    checkoutCodes as any,
    undefined,
    undefined,
    pendingGrants as any,
    emailService as any,
    caktoApi as any,
  );
  return { service, pendingGrants, emailService, caktoApi, paymentsService };
}

const sale = (overrides: Record<string, unknown> = {}) => ({
  secret: SECRET,
  event: 'purchase_approved',
  data: {
    id: 'order-isca-1',
    status: 'paid',
    amount: 27.9,
    offer: { id: ISCA_OFFER, name: 'Pack 300+' },
    customer: { email: 'Compradora@Exemplo.com', name: 'Ana Souza' },
    ...overrides,
  },
});

describe('cakto-isca · envs', () => {
  it('lê as ofertas da isca sem diferença de maiúscula e com espaços', () => {
    const env = { CAKTO_ISCA_OFFER_CODES: ' DBQ7TX3 , outra ,' };
    expect([...parseCaktoIscaOfferCodes(env)]).toEqual(['dbq7tx3', 'outra']);
    expect(isCaktoIscaOffer(['x', 'dbq7tx3'], env)).toBe(true);
    expect(isCaktoIscaOffer(['x'], env)).toBe(false);
  });

  it('sem env a isca e a matrícula ficam desligadas', () => {
    expect(isCaktoIscaOffer(['dbq7tx3'], {})).toBe(false);
    expect(caktoMembersAreaId({})).toBeNull();
    expect(caktoMembersAreaId({ CAKTO_MEMBERS_AREA_ID: '  ' })).toBeNull();
    expect(caktoMembersAreaId({ CAKTO_MEMBERS_AREA_ID: ' a1 ' })).toBe('a1');
  });

  it('HOTMART_BUNDLE=pack troca o bundle da Hotmart pelo do Pack; o resto segue o de sempre', () => {
    expect(hotmartSellsPack('pack')).toBe(true);
    expect(hotmartSellsPack(' PACK ')).toBe(true);
    expect(hotmartSellsPack(undefined)).toBe(false);
    expect(hotmartSellsPack('hubla')).toBe(false);
  });
});

describe('Cakto · isca paga', () => {
  const ENV = { CAKTO_ISCA_OFFER_CODES: ISCA_OFFER, CAKTO_MEMBERS_AREA_ID: AREA };

  it('grava o bundle do Pack (38) pelo e-mail, manda o acesso em PT e matricula na área', async () => {
    const { service, pendingGrants, emailService, caktoApi } = cakto(ENV);

    const result = await service.handle(sale());

    expect(result).toMatchObject({ processed: true });
    expect(pendingGrants.createPending).toHaveBeenCalledWith({
      email: 'compradora@exemplo.com',
      bundle: PERFECTPAY_COURSE_BUNDLE,
      source: 'cakto:isca',
      externalEventId: 'cakto-order-isca-1',
    });
    const total = Object.values(PERFECTPAY_COURSE_BUNDLE).reduce((soma, n) => soma + (n ?? 0), 0);
    expect(total).toBe(38);
    expect(emailService.sendPendingGrantsEmail).toHaveBeenCalledWith('compradora@exemplo.com', 'Ana', 'pt');
    expect(caktoApi.enrollInMembersArea).toHaveBeenCalledWith(AREA, ['compradora@exemplo.com']);
  });

  it('venda repetida não manda o e-mail de novo (o bundle já existia)', async () => {
    const { service, emailService } = cakto(ENV, { created: false });
    await expect(service.handle(sale())).resolves.toMatchObject({ processed: true });
    expect(emailService.sendPendingGrantsEmail).not.toHaveBeenCalled();
  });

  it('reembolso da isca tira o que sobra do bundle', async () => {
    const { service, pendingGrants, caktoApi } = cakto(ENV);
    const result = await service.handle({ ...sale({ status: 'refunded' }), event: 'refund' });
    expect(result).toMatchObject({ processed: true });
    expect(pendingGrants.revokeForRefund).toHaveBeenCalledWith('cakto-order-isca-1', 'cakto refund');
    expect(caktoApi.enrollInMembersArea).not.toHaveBeenCalled();
  });

  it('sem CAKTO_ISCA_OFFER_CODES a oferta segue sem casar, como hoje', async () => {
    const { service, pendingGrants, caktoApi } = cakto({});
    const result = await service.handle(sale());
    expect(result.processed).toBe(false);
    expect(result.reason).toContain('no plan/package matched');
    expect(pendingGrants.createPending).not.toHaveBeenCalled();
    expect(caktoApi.enrollInMembersArea).not.toHaveBeenCalled();
  });
});

describe('Cakto · matrícula de quem paga plano em R$', () => {
  it('assinatura paga matricula na área; sem a env, não chama a Cakto', async () => {
    const PLAN = { id: 'plan-creator', slug: 'creator', name: 'Creator' };
    const ligado = cakto({ CAKTO_MEMBERS_AREA_ID: AREA }, { plan: PLAN });
    await ligado.service.handle(sale({ offer: { id: 'creatorbr' } }));
    expect(ligado.paymentsService.activateOrRenewPerfectpaySubscription).toHaveBeenCalled();
    expect(ligado.caktoApi.enrollInMembersArea).toHaveBeenCalledWith(AREA, ['compradora@exemplo.com']);

    const desligado = cakto({}, { plan: PLAN });
    await desligado.service.handle(sale({ offer: { id: 'creatorbr' } }));
    expect(desligado.caktoApi.enrollInMembersArea).not.toHaveBeenCalled();
  });
});
