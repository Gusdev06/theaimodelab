import { PerfectpayWebhookService } from '../perfectpay-webhook.service';
import {
  DEFAULT_HUBLA_BUNDLE,
  PERFECTPAY_COURSE_BUNDLE,
  hublaDefaultBundle,
  liveFreeGenerationType,
  perfectpayCourseBundle,
  ppProductGetsBundle,
} from '../pending-grants.service';

/** Auditoria de brindes 29/11: C2 (trava inerte até o TKT-177) e C20 (bundle sem os 2 tipos de vídeo desligados). */

const PACK_CODES = 'PPPBFJAQ,PPPBFJAR,PPPBFM1J,PPPBFHBE,PPPBFHC5,PPPBEQL0';
const total = (bundle: Record<string, number | undefined>) =>
  Object.values(bundle).reduce<number>((sum, value) => sum + (value ?? 0), 0);

function perfectpay(env: Record<string, string | undefined>) {
  const pendingGrantsService = { createPending: jest.fn(async () => ({ created: true, id: 'g1' })) };
  const emailService = { sendPendingGrantsEmail: jest.fn(async () => undefined) };
  const prisma = {
    user: { findUnique: jest.fn(async () => null) },
    plan: { findFirst: jest.fn(async () => null) },
    creditPackage: { findFirst: jest.fn(async () => null) },
  };
  const config = { get: jest.fn((key: string) => (key === 'PERFECTPAY_WEBHOOK_TOKEN' ? 'tok' : env[key])) };
  const service = new PerfectpayWebhookService(
    config as any,
    pendingGrantsService as any,
    { create: jest.fn(async () => ({ id: 'log-1' })) } as any,
    emailService as any,
    prisma as any,
    {} as any,
    { findSaleTarget: jest.fn(async () => null) } as any,
  );
  return { service, pendingGrantsService, emailService };
}

const sale = (productCode: string) => ({
  token: 'tok',
  code: `SALE-${productCode}`,
  sale_amount: 12.99,
  sale_status_enum: 2,
  sale_status_detail: 'approved',
  customer: { email: 'buyer@mail.com', full_name: 'Buyer' },
  product: { code: productCode, name: 'Produto' },
});

describe('C2 · PP_BUNDLE_PRODUCT_CODES (inerte sem a env)', () => {
  it('com a lista da verificação, o AI Influencer Pack US$ 27 (PPPBEQL0, checkout FR) continua ganhando', async () => {
    const { service, pendingGrantsService } = perfectpay({ PP_BUNDLE_PRODUCT_CODES: PACK_CODES });
    const result = await service.handle(sale('PPPBEQL0'));
    expect(result.processed).toBe(true);
    expect(pendingGrantsService.createPending).toHaveBeenCalledTimes(1);
  });

  it('sem a env, todo produto fora de plano/pacote ganha o bundle (igual hoje)', async () => {
    expect(ppProductGetsBundle('PPPBFJAH', {})).toBe(true);
    const { service, pendingGrantsService, emailService } = perfectpay({});
    const result = await service.handle(sale('PPPBFJAH'));
    expect(result.processed).toBe(true);
    expect(pendingGrantsService.createPending).toHaveBeenCalledWith(
      expect.objectContaining({ bundle: PERFECTPAY_COURSE_BUNDLE, externalEventId: 'perfectpay-sale-SALE-PPPBFJAH' }),
    );
    expect(emailService.sendPendingGrantsEmail).toHaveBeenCalled();
  });

  it('com a env, o Pack ganha o bundle', async () => {
    const { service, pendingGrantsService } = perfectpay({ PP_BUNDLE_PRODUCT_CODES: PACK_CODES });
    const result = await service.handle(sale('PPPBFM1J'));
    expect(result.processed).toBe(true);
    expect(pendingGrantsService.createPending).toHaveBeenCalledTimes(1);
  });

  it('com a env, bump/upsell/VIP não ganham o bundle nem o e-mail de gerações grátis', async () => {
    const { service, pendingGrantsService, emailService } = perfectpay({ PP_BUNDLE_PRODUCT_CODES: PACK_CODES });
    const result = await service.handle(sale('PPPBFJAH'));
    expect(result.processed).toBe(false);
    expect(result.reason).toContain('outside PP_BUNDLE_PRODUCT_CODES');
    expect(pendingGrantsService.createPending).not.toHaveBeenCalled();
    expect(emailService.sendPendingGrantsEmail).not.toHaveBeenCalled();
  });

  it('lista ignora espaço e caixa; produto sem código não ganha com a env ligada', () => {
    const env = { PP_BUNDLE_PRODUCT_CODES: ' pppbfjaq , PPPBFJAR ' };
    expect(ppProductGetsBundle('PPPBFJAQ', env)).toBe(true);
    expect(ppProductGetsBundle('pppbfjar', env)).toBe(true);
    expect(ppProductGetsBundle(null, env)).toBe(false);
    expect(ppProductGetsBundle('PPPBFKG0', env)).toBe(false);
  });
});

describe('C20 · PP_BUNDLE_LIVE_TYPES', () => {
  it('sem a env, o bundle é o mesmo de sempre (com os tipos desligados)', () => {
    expect(perfectpayCourseBundle({})).toBe(PERFECTPAY_COURSE_BUNDLE);
    expect(PERFECTPAY_COURSE_BUNDLE.THEAIMODELAB_QUALITY).toBe(2);
  });

  it('com a env, troca THEAIMODELAB_QUALITY/FAST por SEEDREAM_LITE (o tipo vivo mais barato) e mantém 38', () => {
    const bundle = perfectpayCourseBundle({ PP_BUNDLE_LIVE_TYPES: 'on' });
    expect(bundle.THEAIMODELAB_QUALITY).toBeUndefined();
    expect(bundle.THEAIMODELAB_FAST).toBeUndefined();
    expect(bundle.SEEDREAM_LITE).toBe(6);
    expect(bundle.NB2).toBe(2);
    expect(total(bundle)).toBe(38);
    expect(total(PERFECTPAY_COURSE_BUNDLE)).toBe(38);
    // a constante original não é alterada (saldo e grants antigos seguem iguais)
    expect(PERFECTPAY_COURSE_BUNDLE.SEEDREAM_LITE).toBe(2);
  });

  it('Hubla/Hotmart/CartPanda: FAST:1 vira SEEDREAM_LITE:1 só com a env', () => {
    expect(hublaDefaultBundle({})).toBe(DEFAULT_HUBLA_BUNDLE);
    const bundle = hublaDefaultBundle({ PP_BUNDLE_LIVE_TYPES: 'on' });
    expect(bundle.THEAIMODELAB_FAST).toBeUndefined();
    expect(bundle.SEEDREAM_LITE).toBe(1);
    expect(total(bundle)).toBe(total(DEFAULT_HUBLA_BUNDLE));
    expect(DEFAULT_HUBLA_BUNDLE.THEAIMODELAB_FAST).toBe(1);
  });

  it('boas-vindas do Ultra Basic: o tipo morto vira SEEDREAM_LITE só com a env', () => {
    expect(liveFreeGenerationType('THEAIMODELAB_FAST' as never, {})).toBe('THEAIMODELAB_FAST');
    expect(liveFreeGenerationType('THEAIMODELAB_FAST' as never, { PP_BUNDLE_LIVE_TYPES: 'on' })).toBe('SEEDREAM_LITE');
    expect(liveFreeGenerationType('NB2' as never, { PP_BUNDLE_LIVE_TYPES: 'on' })).toBe('NB2');
  });

  it('o webhook grava o bundle trocado na venda nova', async () => {
    const { service, pendingGrantsService } = perfectpay({ PP_BUNDLE_PRODUCT_CODES: PACK_CODES, PP_BUNDLE_LIVE_TYPES: 'on' });
    await service.handle(sale('PPPBFJAR'));
    expect(pendingGrantsService.createPending).toHaveBeenCalledWith(
      expect.objectContaining({ bundle: expect.objectContaining({ NB2: 2, SEEDREAM_LITE: 6 }) }),
    );
  });
});
