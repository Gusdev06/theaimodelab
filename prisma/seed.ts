import { PrismaClient, Plan, CreditPackage } from '@prisma/client';
import * as bcrypt from 'bcrypt';

const prisma = new PrismaClient();

// Modelos liberados em modo ilimitado por plano.
// modelVariant + resolutions válidos. Atualize aqui ao mudar a oferta dos planos.
const UNLIMITED_MODELS = {
  creator: [
    { modelVariant: 'THEAIMODELAB_FAST', resolutions: ['RES_720P'] },
  ],
  pro: [
    { modelVariant: 'THEAIMODELAB_FAST', resolutions: ['RES_720P', 'RES_1080P'] },
  ],
  advanced: [
    { modelVariant: 'THEAIMODELAB_FAST', resolutions: ['RES_720P'] },
    { modelVariant: 'THEAIMODELAB_QUALITY', resolutions: ['RES_720P'] },
    { modelVariant: 'NB2', resolutions: ['RES_1K'] },
  ],
  studio: [
    { modelVariant: 'THEAIMODELAB_FAST', resolutions: ['RES_720P', 'RES_1080P'] },
    { modelVariant: 'THEAIMODELAB_QUALITY', resolutions: ['RES_720P', 'RES_1080P'] },
    { modelVariant: 'NB2', resolutions: ['RES_1K'] },
    { modelVariant: 'NBP', resolutions: ['RES_1K'] },
  ],
  // Agency (2026-09-16): tudo do Studio + NB2 em 2K.
  agency: [
    { modelVariant: 'THEAIMODELAB_FAST', resolutions: ['RES_720P', 'RES_1080P'] },
    { modelVariant: 'THEAIMODELAB_QUALITY', resolutions: ['RES_720P', 'RES_1080P'] },
    { modelVariant: 'NB2', resolutions: ['RES_1K', 'RES_2K'] },
    { modelVariant: 'NBP', resolutions: ['RES_1K'] },
  ],
} as const;

// Stripe Price IDs — lidos do .env (dev usa test IDs, prod usa live IDs)
const STRIPE = {
  // ── v5 plans (BRL) ──
  planUltraBasic: process.env.STRIPE_PRICE_PLAN_ULTRABASIC ?? '',
  planBasic: process.env.STRIPE_PRICE_PLAN_BASIC ?? '',
  planAdvanced: process.env.STRIPE_PRICE_PLAN_ADVANCED ?? '',
  // ── v5 plans USD ──
  planUltraBasicUsd: process.env.STRIPE_PRICE_PLAN_ULTRABASIC_USD ?? '',
  planBasicUsd: process.env.STRIPE_PRICE_PLAN_BASIC_USD ?? '',
  planAdvancedUsd: process.env.STRIPE_PRICE_PLAN_ADVANCED_USD ?? '',
  // ── v5 plans EUR ──
  planUltraBasicEur: process.env.STRIPE_PRICE_PLAN_ULTRABASIC_EUR ?? '',
  planBasicEur: process.env.STRIPE_PRICE_PLAN_BASIC_EUR ?? '',
  planAdvancedEur: process.env.STRIPE_PRICE_PLAN_ADVANCED_EUR ?? '',
  // ── Legacy plans (kept for grandfathering existing subscribers) ──
  planStarter: process.env.STRIPE_PRICE_PLAN_STARTER ?? '',
  planCreator: process.env.STRIPE_PRICE_PLAN_CREATOR ?? '',
  planPro: process.env.STRIPE_PRICE_PLAN_PRO ?? '',
  planStudio: process.env.STRIPE_PRICE_PLAN_STUDIO ?? '',
  planStarterUsd: process.env.STRIPE_PRICE_PLAN_STARTER_USD ?? '',
  planCreatorUsd: process.env.STRIPE_PRICE_PLAN_CREATOR_USD ?? '',
  planProUsd: process.env.STRIPE_PRICE_PLAN_PRO_USD ?? '',
  planStudioUsd: process.env.STRIPE_PRICE_PLAN_STUDIO_USD ?? '',
  planStarterEur: process.env.STRIPE_PRICE_PLAN_STARTER_EUR ?? '',
  planCreatorEur: process.env.STRIPE_PRICE_PLAN_CREATOR_EUR ?? '',
  planProEur: process.env.STRIPE_PRICE_PLAN_PRO_EUR ?? '',
  planStudioEur: process.env.STRIPE_PRICE_PLAN_STUDIO_EUR ?? '',
  // ── Agency (2026-09-16) — sem Stripe; USD vem do fallback do controller / plan_prices ──
  planAgencyUsd: process.env.STRIPE_PRICE_PLAN_AGENCY_USD ?? '',
  planAgencyEur: process.env.STRIPE_PRICE_PLAN_AGENCY_EUR ?? '',
  // ── Legacy products (inactive) ──
  priceStarter: process.env.STRIPE_PRICE_STARTER ?? '',
  pricePro: process.env.STRIPE_PRICE_PRO ?? '',
  priceBusiness: process.env.STRIPE_PRICE_BUSINESS ?? '',
  priceCredits500: process.env.STRIPE_PRICE_CREDITS_500 ?? '',
  priceCredits1000: process.env.STRIPE_PRICE_CREDITS_1000 ?? '',
  priceCredits5000: process.env.STRIPE_PRICE_CREDITS_5000 ?? '',
  // ── Boost packages (avulsos) ──
  priceBoostP: process.env.STRIPE_PRICE_BOOST_P ?? '',
  priceBoostM: process.env.STRIPE_PRICE_BOOST_M ?? '',
  priceBoostG: process.env.STRIPE_PRICE_BOOST_G ?? '',
  priceBoostXg: process.env.STRIPE_PRICE_BOOST_XG ?? '',
  priceBoostXxg: process.env.STRIPE_PRICE_BOOST_XXG ?? '',
  priceBoostPUsd: process.env.STRIPE_PRICE_BOOST_P_USD ?? '',
  priceBoostMUsd: process.env.STRIPE_PRICE_BOOST_M_USD ?? '',
  priceBoostGUsd: process.env.STRIPE_PRICE_BOOST_G_USD ?? '',
  priceBoostXgUsd: process.env.STRIPE_PRICE_BOOST_XG_USD ?? '',
  priceBoostXxgUsd: process.env.STRIPE_PRICE_BOOST_XXG_USD ?? '',
  priceBoostPEur: process.env.STRIPE_PRICE_BOOST_P_EUR ?? '',
  priceBoostMEur: process.env.STRIPE_PRICE_BOOST_M_EUR ?? '',
  priceBoostGEur: process.env.STRIPE_PRICE_BOOST_G_EUR ?? '',
  priceBoostXgEur: process.env.STRIPE_PRICE_BOOST_XG_EUR ?? '',
  priceBoostXxgEur: process.env.STRIPE_PRICE_BOOST_XXG_EUR ?? '',
};

// ── Links de checkout externos (sem Stripe) — um por pacote de créditos ──
// Preencher via env quando os links do novo provedor estiverem prontos.
// ── Links de checkout da ASSINATURA MENSAL recorrente na Perfect Pay ──
// Cada plano é uma assinatura recorrente própria. O front redireciona o usuário
// para esse link; a Perfect Pay cobra mensalmente e dispara o webhook a cada ciclo.
const CHECKOUT = {
  creator: process.env.CHECKOUT_URL_CREATOR ?? 'https://checkout.centerpag.com/pay/PPU38CQDTOF',
  pro: process.env.CHECKOUT_URL_PRO ?? 'https://checkout.centerpag.com/pay/PPU38CQDTOD',
  advanced: process.env.CHECKOUT_URL_ADVANCED ?? 'https://checkout.centerpag.com/pay/PPU38CQDTOH',
  studio: process.env.CHECKOUT_URL_STUDIO ?? 'https://checkout.centerpag.com/pay/PPU38CQDTOA',
  agency: process.env.CHECKOUT_URL_AGENCY ?? 'https://checkout.centerpag.com/pay/PPU38CQG710',
};

// ── Preços dos planos ANUAIS (centavos) — 7 meses pelo preço de 12 (decisão 2026-09-16) ──
// checkout/ppCode = recorrência anual na Perfect Pay (criadas pelo Gusta em 16/09;
// ppCode é o plan.code do POSTBACK). Cakto (BRL) entra pelo /admin/planos.
const ANNUAL_PLANS: Record<string, { usd: number; brl: number; eur: number; checkout: string; ppCode: string }> = {
  pro: { usd: 27900, brl: 129700, eur: 26500, checkout: 'https://checkout.centerpag.com/pay/PPU38CQG711', ppCode: 'PPLQQQGA0' }, // mensal 39,90 / 179,90 / 37,90
  advanced: { usd: 37900, brl: 179700, eur: 37900, checkout: 'https://checkout.centerpag.com/pay/PPU38CQG712', ppCode: 'PPLQQQGA1' }, // 54,90 / 249,90 / 54,90
  studio: { usd: 55900, brl: 269700, eur: 52400, checkout: 'https://checkout.centerpag.com/pay/PPU38CQG713', ppCode: 'PPLQQQGA2' }, // 79,90 / 369,90 / 74,90
  agency: { usd: 139900, brl: 629700, eur: 132900, checkout: 'https://checkout.centerpag.com/pay/PPU38CQG714', ppCode: 'PPLQQQGA3' }, // 199,90 / 899,90 / 189,90
};

// ── candy-vitrine (24/11/2026): planos novos, fora da vitrine até o link existir ──
// usd/brl em centavos. Trimestral: −25% no USD contra 3× o mensal; no BRL o desconto que fecha a conta
// (câmbio 5,30, pior caso US$ 0,000805/cr): Creator −18% (R$ 219,90), Pro −9% (R$ 489,90).
const CANDY_PLANS: Array<{ slug: string; base: string; billingInterval: string; usd: number; brl: number }> = [
  { slug: 'creator-entrada', base: 'creator', billingInterval: 'month', usd: 1490, brl: 6990 }, // 1º mês; renova a 19,90 / 89,90
  { slug: 'creator-trimestral', base: 'creator', billingInterval: 'quarter', usd: 4490, brl: 21990 },
  { slug: 'pro-trimestral', base: 'pro', billingInterval: 'quarter', usd: 8990, brl: 48990 },
  { slug: 'creator-28d', base: 'creator', billingInterval: '28d', usd: 1990, brl: 8990 },
  { slug: 'pro-28d', base: 'pro', billingInterval: '28d', usd: 3990, brl: 17990 },
];

// ── Cakto (gateway BRL, Brasil) — assinatura recorrente ──
// Produto único "THE AI MODEL LAB" (id d954f7b1-…); cada plano é uma OFERTA cujo
// short-code é o segmento do link pay.cakto.com.br/<offer>. Esse offer code casa a
// venda com o plano no webhook (Plan.caktoOfferCode) e vira o checkoutUrl BRL em
// plan_prices. Fonte: API Cakto /public_api/offers/?product=<id>.
const CAKTO_OFFERS: Record<string, string> = {
  'ultra-basic': process.env.CAKTO_OFFER_ULTRABASIC ?? '3bs2w2w',
  starter: process.env.CAKTO_OFFER_STARTER ?? '6y427as',
  basic: process.env.CAKTO_OFFER_BASIC ?? 'uxrhbdr',
  creator: process.env.CAKTO_OFFER_CREATOR ?? 'sdqeha6',
  pro: process.env.CAKTO_OFFER_PRO ?? '372vqec',
  advanced: process.env.CAKTO_OFFER_ADVANCED ?? 'ooy9qkc',
  studio: process.env.CAKTO_OFFER_STUDIO ?? '3a7idye',
  // Agency: oferta ainda não criada na Cakto — sem env, a linha BRL não ganha checkoutUrl
  // e o plano não aparece na vitrine BRL até o link existir.
  ...(process.env.CAKTO_OFFER_AGENCY ? { agency: process.env.CAKTO_OFFER_AGENCY } : {}),
};
const caktoCheckoutUrl = (offer: string) => `https://pay.cakto.com.br/${offer}`;

// ── Códigos de PLANO na Perfect Pay (mapeiam o postback → plano/assinatura) ──
// Por padrão é o último segmento do link de checkout (ex: .../pay/PPU38CQDTOF).
// O webhook coleta candidatos (plan.code, segmento da URL, etc.) e casa com
// Plan.perfectpayPlanCode. Preencher via env se o code do postback for diferente.
// Códigos de POSTBACK (plan.code que a Perfect Pay envia no webhook), da aba Planos.
// NÃO são os codes do link de checkout (PPU38…) — usar o code errado faz o webhook
// não casar o plano. Ver memória perfectpay-plan-codes.
const PERFECTPAY = {
  creator: process.env.PERFECTPAY_PLAN_CREATOR ?? 'PPLQQPTQU', // Plan Creator ($19,90)
  pro: process.env.PERFECTPAY_PLAN_PRO ?? 'PPLQQPTQS', // Plan Pro ($39,90)
  advanced: process.env.PERFECTPAY_PLAN_ADVANCED ?? 'PPLQQPTQV', // Plan Advanced ($54,90)
  studio: process.env.PERFECTPAY_PLAN_STUDIO ?? 'PPLQQPTQQ', // Plan Studio ($79,90)
  agency: process.env.PERFECTPAY_PLAN_AGENCY ?? 'PPLQQQG9V', // Plan Agency ($199,90) — code do postback (16/09)
};

// ── Pacotes de crédito avulsos (top-up) — checkout de PAGAMENTO ÚNICO na Perfect Pay ──
// Diferente dos planos, cada pacote é uma venda avulsa (não recorrente). Qualquer
// usuário com conta pode comprar; o webhook credita em bonus_credits_remaining (não expira).
// checkoutUrl = link que o front abre.
// perfectpayPlanCode = code que a Perfect Pay envia no POSTBACK do webhook
//   (⚠️ é o plan.code do postback, tipo PPLQQ…, NÃO o code do link de checkout PPU38…).
// Preencher via env DEPOIS de criar os 5 produtos avulsos na Perfect Pay — enquanto
// estiver vazio, o pacote aparece na vitrine mas o webhook não casa a venda (não credita).
const PACKAGE_CHECKOUT = {
  plus: process.env.CHECKOUT_URL_PACK_PLUS ?? 'https://checkout.centerpag.com/pay/PPU38CQDSUI',
  turbo: process.env.CHECKOUT_URL_PACK_TURBO ?? 'https://checkout.centerpag.com/pay/PPU38CQDSUH',
  mega: process.env.CHECKOUT_URL_PACK_MEGA ?? 'https://checkout.centerpag.com/pay/PPU38CQDSUJ',
  ultra: process.env.CHECKOUT_URL_PACK_ULTRA ?? 'https://checkout.centerpag.com/pay/PPU38CQDSUG',
  max: process.env.CHECKOUT_URL_PACK_MAX ?? 'https://checkout.centerpag.com/pay/PPU38CQENO8',
};
// Códigos de postback (plan.code que a Perfect Pay envia no webhook), lidos da aba
// Planos do produto AI MODEL LAB. NÃO são os codes do link de checkout (PPU38…).
const PACKAGE_PERFECTPAY: Record<string, string | null> = {
  plus: process.env.PERFECTPAY_PACK_PLUS ?? 'PPLQQPTKB', // THE AI MODEL LAB - PLUS ($11,90)
  turbo: process.env.PERFECTPAY_PACK_TURBO ?? 'PPLQQPTKA', // THE AI MODEL LAB - TURBO ($24,90)
  mega: process.env.PERFECTPAY_PACK_MEGA ?? 'PPLQQPTKC', // THE AI MODEL LAB - MEGA ($46,90)
  ultra: process.env.PERFECTPAY_PACK_ULTRA ?? 'PPLQQPTK9', // THE AI MODEL LAB - ULTRA ($74,90)
  max: process.env.PERFECTPAY_PACK_MAX ?? 'PPLQQQ3AN', // THE AI MODEL LAB - MAX ($99,90)
};

// ── Pacotes de crédito avulsos em BRL via Cakto (coexiste com Perfect Pay USD) ──
// Produto de PAGAMENTO ÚNICO na Cakto; cada pacote é uma OFERTA. O offer short-code
// (= segmento do link pay.cakto.com.br/<offer>) casa a venda no webhook via
// CreditPackage.caktoOfferCode. Preencher DEPOIS de rodar
//   `npx ts-node scripts/cakto-create-credit-packages.ts`
// (ou via env). Enquanto o offer code estiver vazio, o pacote NÃO aparece em BRL
// (o front esconde a seção) e o webhook não credita a venda.
//
// Preços BRL (âncora acima do câmbio, terminando em ,90 — padrão dos planos).
// FONTE DA VERDADE dos preços BRL dos pacotes — ajuste aqui para mudar os valores.
const PACKAGE_CAKTO: Record<
  string,
  { name: string; priceCentsBrl: number; caktoOfferCode: string | null }
> = {
  plus: { name: 'Plus', priceCentsBrl: 3990, caktoOfferCode: process.env.CAKTO_PACK_PLUS ?? null }, // R$39,90 (escada sem prejuízo 28/11)
  turbo: { name: 'Turbo', priceCentsBrl: 7990, caktoOfferCode: process.env.CAKTO_PACK_TURBO ?? null }, // R$79,90
  mega: { name: 'Mega', priceCentsBrl: 14990, caktoOfferCode: process.env.CAKTO_PACK_MEGA ?? null }, // R$149,90
  ultra: { name: 'Ultra', priceCentsBrl: 23990, caktoOfferCode: process.env.CAKTO_PACK_ULTRA ?? null }, // R$239,90
  max: { name: 'Max', priceCentsBrl: 33990, caktoOfferCode: process.env.CAKTO_PACK_MAX ?? null }, // R$339,90 (câmbio 5,584, 29/11)
};

async function main() {
  console.log('🌱 Starting database seed...');

  // ============================================
  // Seed Plans
  // ============================================
  console.log('📋 Creating plans...');

  const planData = [
    // ── PLANOS MENSAIS ATIVOS (assinatura recorrente via Perfect Pay, 2026-07) ──
    // Monetização é 100% assinatura mensal. Estes 5 são os planos ativos; a vitrine
    // (GET /api/v1/plans) mostra só os isPublic (Pro/Advanced/Studio/Agency). checkoutUrl = link recorrente Perfect Pay (front redireciona);
    // perfectpayPlanCode = casa o postback do webhook com o plano.
    // Creator: vivo (renovação/webhook/upgrade) mas FORA da vitrine desde 2026-09-16 — entrada é o Pro.
    { slug: 'creator', update: { name: 'Creator', priceCents: 8990, creditsPerMonth: 12000, maxConcurrentGenerations: 3, hasWatermark: false, galleryRetentionDays: 180, hasApiAccess: false, isActive: true, isPublic: false, sortOrder: 4, stripePriceId: STRIPE.planCreator, avatar_clone_enabled: true, avatar_clone_limit: 2, unlimitedPriority: 4, unlimitedModels: UNLIMITED_MODELS.creator, perfectpayPlanCode: PERFECTPAY.creator, checkoutUrl: CHECKOUT.creator }, create: { slug: 'creator', name: 'Creator', priceCents: 8990, creditsPerMonth: 12000, maxConcurrentGenerations: 3, hasWatermark: false, galleryRetentionDays: 180, hasApiAccess: false, isPublic: false, sortOrder: 4, stripePriceId: STRIPE.planCreator, avatar_clone_enabled: true, avatar_clone_limit: 2, unlimitedPriority: 4, unlimitedModels: UNLIMITED_MODELS.creator, perfectpayPlanCode: PERFECTPAY.creator, checkoutUrl: CHECKOUT.creator } },
    { slug: 'pro', update: { name: 'Pro', priceCents: 17990, creditsPerMonth: 30000, maxConcurrentGenerations: 5, hasWatermark: false, galleryRetentionDays: 365, hasApiAccess: false, isActive: true, sortOrder: 5, stripePriceId: STRIPE.planPro, avatar_clone_enabled: true, avatar_clone_limit: 5, unlimitedPriority: 3, unlimitedModels: UNLIMITED_MODELS.pro, perfectpayPlanCode: PERFECTPAY.pro, checkoutUrl: CHECKOUT.pro }, create: { slug: 'pro', name: 'Pro', priceCents: 17990, creditsPerMonth: 30000, maxConcurrentGenerations: 5, hasWatermark: false, galleryRetentionDays: 365, hasApiAccess: false, sortOrder: 5, stripePriceId: STRIPE.planPro, avatar_clone_enabled: true, avatar_clone_limit: 5, unlimitedPriority: 3, unlimitedModels: UNLIMITED_MODELS.pro, perfectpayPlanCode: PERFECTPAY.pro, checkoutUrl: CHECKOUT.pro } },
    { slug: 'advanced', update: { name: 'Advanced', priceCents: 27990, creditsPerMonth: 50000, maxConcurrentGenerations: 10, hasWatermark: false, galleryRetentionDays: null as number | null, hasApiAccess: true, isActive: true, sortOrder: 6, stripePriceId: STRIPE.planAdvanced, avatar_clone_enabled: true, avatar_clone_limit: 8, unlimitedPriority: 2, unlimitedModels: UNLIMITED_MODELS.advanced, perfectpayPlanCode: PERFECTPAY.advanced, checkoutUrl: CHECKOUT.advanced }, create: { slug: 'advanced', name: 'Advanced', priceCents: 27990, creditsPerMonth: 50000, maxConcurrentGenerations: 10, hasWatermark: false, galleryRetentionDays: null as number | null, hasApiAccess: true, sortOrder: 6, stripePriceId: STRIPE.planAdvanced, avatar_clone_enabled: true, avatar_clone_limit: 8, unlimitedPriority: 2, unlimitedModels: UNLIMITED_MODELS.advanced, perfectpayPlanCode: PERFECTPAY.advanced, checkoutUrl: CHECKOUT.advanced } },
    { slug: 'studio', update: { name: 'Studio', priceCents: 43990, creditsPerMonth: 80000, maxConcurrentGenerations: 10, hasWatermark: false, galleryRetentionDays: 365, hasApiAccess: true, isActive: true, sortOrder: 7, stripePriceId: STRIPE.planStudio, avatar_clone_enabled: true, avatar_clone_limit: 10, unlimitedPriority: 1, unlimitedModels: UNLIMITED_MODELS.studio, perfectpayPlanCode: PERFECTPAY.studio, checkoutUrl: CHECKOUT.studio }, create: { slug: 'studio', name: 'Studio', priceCents: 43990, creditsPerMonth: 80000, maxConcurrentGenerations: 10, hasWatermark: false, galleryRetentionDays: 365, hasApiAccess: true, sortOrder: 7, stripePriceId: STRIPE.planStudio, avatar_clone_enabled: true, avatar_clone_limit: 10, unlimitedPriority: 1, unlimitedModels: UNLIMITED_MODELS.studio, perfectpayPlanCode: PERFECTPAY.studio, checkoutUrl: CHECKOUT.studio } },
    // Agency (2026-09-16): tier acima do Studio pro operador de vídeo/agência de OFM.
    // Mesmo preço por crédito do Studio (US$ 1,00/1k) — o valor é capacidade, fila
    // (prioridade 0 = passa na frente de todo mundo), concorrência e galeria ilimitada.
    { slug: 'agency', update: { name: 'Agency', priceCents: 89990, creditsPerMonth: 200000, maxConcurrentGenerations: 20, hasWatermark: false, galleryRetentionDays: null as number | null, hasApiAccess: true, isActive: true, isPublic: true, sortOrder: 8, stripePriceId: STRIPE.planAgencyUsd, avatar_clone_enabled: true, avatar_clone_limit: 20, unlimitedPriority: 0, unlimitedModels: UNLIMITED_MODELS.agency, perfectpayPlanCode: PERFECTPAY.agency, checkoutUrl: CHECKOUT.agency }, create: { slug: 'agency', name: 'Agency', priceCents: 89990, creditsPerMonth: 200000, maxConcurrentGenerations: 20, hasWatermark: false, galleryRetentionDays: null as number | null, hasApiAccess: true, isPublic: true, sortOrder: 8, stripePriceId: STRIPE.planAgencyUsd, avatar_clone_enabled: true, avatar_clone_limit: 20, unlimitedPriority: 0, unlimitedModels: UNLIMITED_MODELS.agency, perfectpayPlanCode: PERFECTPAY.agency, checkoutUrl: CHECKOUT.agency } },
    // ── PLANOS DESATIVADOS (grandfathering — não expostos em /plans) ──
    // Mantidos no banco para assinantes legados; isActive:false os oculta da vitrine.
    // Sem plano Free: novos usuários precisam assinar para gerar.
    { slug: 'free', update: { name: 'Free', priceCents: 0, creditsPerMonth: 0, maxConcurrentGenerations: 1, hasWatermark: false, galleryRetentionDays: 7, hasApiAccess: false, isActive: false, sortOrder: 0, avatar_clone_enabled: false, avatar_clone_limit: 0 }, create: { slug: 'free', name: 'Free', priceCents: 0, creditsPerMonth: 0, maxConcurrentGenerations: 1, hasWatermark: false, galleryRetentionDays: 7, hasApiAccess: false, isActive: false, sortOrder: 0, avatar_clone_enabled: false, avatar_clone_limit: 0 } },
    { slug: 'ultra-basic', update: { name: 'Ultra Basic', priceCents: 1290, creditsPerMonth: 700, maxConcurrentGenerations: 2, hasWatermark: false, galleryRetentionDays: 90, hasApiAccess: false, isActive: false, sortOrder: 1, stripePriceId: STRIPE.planUltraBasic, avatar_clone_enabled: false, avatar_clone_limit: 0 }, create: { slug: 'ultra-basic', name: 'Ultra Basic', priceCents: 1290, creditsPerMonth: 700, maxConcurrentGenerations: 2, hasWatermark: false, galleryRetentionDays: 90, hasApiAccess: false, isActive: false, sortOrder: 1, stripePriceId: STRIPE.planUltraBasic, avatar_clone_enabled: false, avatar_clone_limit: 0 } },
    { slug: 'starter', update: { name: 'Starter', priceCents: 3990, creditsPerMonth: 4000, maxConcurrentGenerations: 2, hasWatermark: false, galleryRetentionDays: 90, hasApiAccess: false, isActive: false, sortOrder: 2, stripePriceId: STRIPE.planStarter, avatar_clone_enabled: true, avatar_clone_limit: 1 }, create: { slug: 'starter', name: 'Starter', priceCents: 3990, creditsPerMonth: 4000, maxConcurrentGenerations: 2, hasWatermark: false, galleryRetentionDays: 90, hasApiAccess: false, isActive: false, sortOrder: 2, stripePriceId: STRIPE.planStarter, avatar_clone_enabled: true, avatar_clone_limit: 1 } },
    { slug: 'basic', update: { name: 'Basic', priceCents: 5990, creditsPerMonth: 7000, maxConcurrentGenerations: 3, hasWatermark: false, galleryRetentionDays: 180, hasApiAccess: false, isActive: false, sortOrder: 3, stripePriceId: STRIPE.planBasic, avatar_clone_enabled: true, avatar_clone_limit: 1 }, create: { slug: 'basic', name: 'Basic', priceCents: 5990, creditsPerMonth: 7000, maxConcurrentGenerations: 3, hasWatermark: false, galleryRetentionDays: 180, hasApiAccess: false, isActive: false, sortOrder: 3, stripePriceId: STRIPE.planBasic, avatar_clone_enabled: true, avatar_clone_limit: 1 } },
    { slug: 'business', update: { isActive: false, sortOrder: 99 }, create: { slug: 'business', name: 'Business', priceCents: 24990, creditsPerMonth: 10000, maxConcurrentGenerations: 10, hasWatermark: false, galleryRetentionDays: null as number | null, hasApiAccess: true, sortOrder: 99, isActive: false, stripePriceId: STRIPE.priceBusiness } },
  ];

  // ── PLANOS ANUAIS (2026-09-16): 7 meses pelo preço de 12 (~42% off) ──
  // Mesmo slug + "-anual", billingInterval 'year', basePlanSlug = mensal irmão,
  // limites/ilimitado iguais ao mensal, créditos mensais (cron AnnualCreditsRefill).
  // Links de checkout entram pelo /admin/planos (ou env CHECKOUT_URL_<PLANO>_ANUAL,
  // PERFECTPAY_PLAN_<PLANO>_ANUAL, CAKTO_OFFER_<PLANO>_ANUAL).
  for (const [base, annual] of Object.entries(ANNUAL_PLANS)) {
    const monthly = planData.find((p) => p.slug === base);
    if (!monthly) continue;
    const src = monthly.create as Record<string, unknown>;
    const envKey = base.toUpperCase();
    const shared = {
      name: src.name as string,
      priceCents: annual.brl,
      creditsPerMonth: src.creditsPerMonth as number,
      maxConcurrentGenerations: src.maxConcurrentGenerations as number,
      hasWatermark: src.hasWatermark as boolean,
      galleryRetentionDays: src.galleryRetentionDays as number | null,
      hasApiAccess: src.hasApiAccess as boolean,
      isActive: true,
      isPublic: true,
      billingInterval: 'year',
      basePlanSlug: base,
      sortOrder: src.sortOrder as number,
      avatar_clone_enabled: src.avatar_clone_enabled as boolean,
      avatar_clone_limit: src.avatar_clone_limit as number,
      unlimitedPriority: src.unlimitedPriority as number,
      unlimitedModels: src.unlimitedModels,
      perfectpayPlanCode: process.env[`PERFECTPAY_PLAN_${envKey}_ANUAL`] ?? annual.ppCode,
      checkoutUrl: process.env[`CHECKOUT_URL_${envKey}_ANUAL`] ?? annual.checkout,
    };
    planData.push({ slug: `${base}-anual`, update: shared, create: { slug: `${base}-anual`, ...shared } } as any);
  }

  // ── candy-vitrine (24/11/2026): 1º mês de entrada (L03), trimestral (L13) e 28 dias (L21) ──
  // Nascem FORA da vitrine (isActive:false, sem checkoutUrl nem código de postback). O link entra pela env
  // CANDY_CHECKOUT_USD/BRL ("slug=url") e o código do postback por CANDY_PLAN_CODES ("CODIGO=slug") quando o
  // produto existir na Perfect Pay/Cakto. update vazio: rodar o seed de novo não mexe no que o banco já tem.
  // Preços pela conta de prejuízo zero (PRODUTO/INTELIGENCIA-NICHO/2026-11-24-CANDY-VENDAS/matriz-completa.json).
  for (const candy of CANDY_PLANS) {
    const monthly = planData.find((p) => p.slug === candy.base);
    if (!monthly) continue;
    const src = monthly.create as Record<string, unknown>;
    planData.push({
      slug: candy.slug,
      update: {},
      create: {
        slug: candy.slug,
        name: src.name as string,
        priceCents: candy.brl,
        creditsPerMonth: src.creditsPerMonth as number,
        maxConcurrentGenerations: src.maxConcurrentGenerations as number,
        hasWatermark: src.hasWatermark as boolean,
        galleryRetentionDays: src.galleryRetentionDays as number | null,
        hasApiAccess: src.hasApiAccess as boolean,
        isActive: false,
        isPublic: true,
        billingInterval: candy.billingInterval,
        basePlanSlug: candy.base,
        sortOrder: src.sortOrder as number,
        avatar_clone_enabled: src.avatar_clone_enabled as boolean,
        avatar_clone_limit: src.avatar_clone_limit as number,
        unlimitedPriority: src.unlimitedPriority as number,
        unlimitedModels: src.unlimitedModels,
      },
    } as any);
  }

  const plans: Plan[] = [];
  for (const plan of planData) {
    plans.push(
      await prisma.plan.upsert({
        where: { slug: plan.slug },
        update: plan.update,
        create: plan.create as any,
      }),
    );
  }

  console.log(`✅ Created ${plans.length} plans`);

  // ============================================
  // Seed Plan Prices (multi-currency)
  // ============================================
  console.log('💱 Creating plan prices (multi-currency)...');

  const planPriceData: Array<{ slug: string; currency: string; priceCents: number; stripePriceId: string }> = [
    // ── v5 plans ──
    // BRL
    { slug: 'ultra-basic', currency: 'BRL', priceCents: 1490, stripePriceId: STRIPE.planUltraBasic },
    { slug: 'basic', currency: 'BRL', priceCents: 5990, stripePriceId: STRIPE.planBasic },
    { slug: 'advanced', currency: 'BRL', priceCents: 27990, stripePriceId: STRIPE.planAdvanced },
    // USD
    { slug: 'ultra-basic', currency: 'USD', priceCents: 290, stripePriceId: STRIPE.planUltraBasicUsd },
    { slug: 'basic', currency: 'USD', priceCents: 1290, stripePriceId: STRIPE.planBasicUsd },
    { slug: 'advanced', currency: 'USD', priceCents: 5490, stripePriceId: STRIPE.planAdvancedUsd },
    // EUR
    { slug: 'ultra-basic', currency: 'EUR', priceCents: 290, stripePriceId: STRIPE.planUltraBasicEur },
    { slug: 'basic', currency: 'EUR', priceCents: 1290, stripePriceId: STRIPE.planBasicEur },
    { slug: 'advanced', currency: 'EUR', priceCents: 5490, stripePriceId: STRIPE.planAdvancedEur },
    // ── Legacy plans (mantidos para grandfathering — não expostos em /plans) ──
    // BRL
    { slug: 'starter', currency: 'BRL', priceCents: 3990, stripePriceId: STRIPE.planStarter },
    { slug: 'creator', currency: 'BRL', priceCents: 8990, stripePriceId: STRIPE.planCreator },
    { slug: 'pro', currency: 'BRL', priceCents: 17990, stripePriceId: STRIPE.planPro },
    { slug: 'studio', currency: 'BRL', priceCents: 43990, stripePriceId: STRIPE.planStudio },
    { slug: 'agency', currency: 'BRL', priceCents: 89990, stripePriceId: '' },
    // USD
    { slug: 'starter', currency: 'USD', priceCents: 990, stripePriceId: STRIPE.planStarterUsd },
    { slug: 'creator', currency: 'USD', priceCents: 1990, stripePriceId: STRIPE.planCreatorUsd },
    { slug: 'pro', currency: 'USD', priceCents: 3990, stripePriceId: STRIPE.planProUsd },
    { slug: 'studio', currency: 'USD', priceCents: 7990, stripePriceId: STRIPE.planStudioUsd },
    { slug: 'agency', currency: 'USD', priceCents: 19990, stripePriceId: STRIPE.planAgencyUsd },
    // EUR
    { slug: 'starter', currency: 'EUR', priceCents: 890, stripePriceId: STRIPE.planStarterEur },
    { slug: 'creator', currency: 'EUR', priceCents: 1890, stripePriceId: STRIPE.planCreatorEur },
    { slug: 'pro', currency: 'EUR', priceCents: 3790, stripePriceId: STRIPE.planProEur },
    { slug: 'studio', currency: 'EUR', priceCents: 7490, stripePriceId: STRIPE.planStudioEur },
    { slug: 'agency', currency: 'EUR', priceCents: 18990, stripePriceId: STRIPE.planAgencyEur },
  ];
  for (const [base, annual] of Object.entries(ANNUAL_PLANS)) {
    // Sem Stripe: USD/EUR entram com stripePriceId vazio (o loop abaixo aceita pra anuais).
    planPriceData.push(
      { slug: `${base}-anual`, currency: 'USD', priceCents: annual.usd, stripePriceId: '' },
      { slug: `${base}-anual`, currency: 'BRL', priceCents: annual.brl, stripePriceId: '' },
      { slug: `${base}-anual`, currency: 'EUR', priceCents: annual.eur, stripePriceId: '' },
    );
    const offer = process.env[`CAKTO_OFFER_${base.toUpperCase()}_ANUAL`];
    if (offer) CAKTO_OFFERS[`${base}-anual`] = offer;
  }
  // candy-vitrine: preço USD e BRL sem link (o link vem da env CANDY_CHECKOUT_USD/BRL).
  for (const candy of CANDY_PLANS) {
    planPriceData.push(
      { slug: candy.slug, currency: 'USD', priceCents: candy.usd, stripePriceId: '' },
      { slug: candy.slug, currency: 'BRL', priceCents: candy.brl, stripePriceId: '' },
    );
  }
  const candySlugs = new Set(CANDY_PLANS.map((candy) => candy.slug));

  const plansBySlug = new Map(plans.map((p) => [p.slug, p]));
  let planPriceCount = 0;
  for (const pp of planPriceData) {
    const plan = plansBySlug.get(pp.slug);
    if (!plan) continue;

    // BRL é cobrado pela Cakto (checkout externo, sem Stripe). Para essas linhas o
    // que habilita o preço é ter uma oferta Cakto, não um stripePriceId.
    const caktoOffer = pp.currency === 'BRL' ? CAKTO_OFFERS[pp.slug] : undefined;
    // Anuais (e o Agency) não têm Stripe: a linha existe pra vitrine mesmo sem price id.
    const isAnnual = pp.slug.endsWith('-anual') || pp.slug === 'agency' || candySlugs.has(pp.slug);
    if (!pp.stripePriceId && !caktoOffer && !isAnnual) continue;

    const checkoutUrl = caktoOffer ? caktoCheckoutUrl(caktoOffer) : null;

    await prisma.planPrice.upsert({
      where: { planId_currency: { planId: plan.id, currency: pp.currency } },
      update: { priceCents: pp.priceCents, stripePriceId: pp.stripePriceId, isActive: true, checkoutUrl },
      create: { planId: plan.id, currency: pp.currency, priceCents: pp.priceCents, stripePriceId: pp.stripePriceId, checkoutUrl },
    });

    // Guarda o offer code da Cakto no plano (casamento da venda no webhook).
    if (caktoOffer && plan.caktoOfferCode !== caktoOffer) {
      await prisma.plan.update({ where: { id: plan.id }, data: { caktoOfferCode: caktoOffer } });
      plan.caktoOfferCode = caktoOffer;
    }

    planPriceCount++;
  }
  console.log(`✅ Created ${planPriceCount} plan prices`);

  // ============================================
  // Seed Credit Costs
  // ============================================
  console.log('💰 Creating credit costs...');

  // Tabela v6 (2026-10-14, auditoria de créditos): corrige Seedance Spicy sem áudio, Motion Control e Veo Quality.
  // Seedance 2.5 1080p (hardcoded em plans.service.ts) também mudou: 2.650 / 1.600 cr/s.
  // Espelho em SQL: prisma/update-credit-costs-v6.sql. Vertex (THEAIMODELAB_FAST/QUALITY) segue desligado;
  // se religar, reprecificar antes (Fast 2.700/3.200 sem/com áudio, Quality 5.400/10.700 — custo de lista Vertex).

  const creditCosts = [
    // Images - Nano Banana 2 (NB2) — v5 pricing (~70% margem no pior plano; créditos = custo_USD × 3333)
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_1K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 135, isPerSecond: false },
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 200, isPerSecond: false },
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 300, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_1K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 135, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 200, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 300, isPerSecond: false },

    // Images - Sem censura (SEM_CENSURA) — matches NB2 pricing, no 1K
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'SEM_CENSURA', creditsPerUnit: 200, isPerSecond: false },
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'SEM_CENSURA', creditsPerUnit: 300, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'SEM_CENSURA', creditsPerUnit: 200, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'SEM_CENSURA', creditsPerUnit: 300, isPerSecond: false },

    // Images - GPT Image 2 (GPT_IMAGE_2) — mirrors NB2 pricing
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_1K', hasAudio: false, modelVariant: 'GPT_IMAGE_2', creditsPerUnit: 135, isPerSecond: false },
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'GPT_IMAGE_2', creditsPerUnit: 200, isPerSecond: false },
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'GPT_IMAGE_2', creditsPerUnit: 300, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_1K', hasAudio: false, modelVariant: 'GPT_IMAGE_2', creditsPerUnit: 135, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'GPT_IMAGE_2', creditsPerUnit: 200, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'GPT_IMAGE_2', creditsPerUnit: 300, isPerSecond: false },
    // GPT Image 2.5 Flare (KIE, 2026-09-16) — KIE cobra US$ 0,03 / 0,05 / 0,08 (1K/2K/4K); créditos = custo × 3333.
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_1K', hasAudio: false, modelVariant: 'GPT_IMAGE_2_5', creditsPerUnit: 100, isPerSecond: false },
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'GPT_IMAGE_2_5', creditsPerUnit: 170, isPerSecond: false },
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'GPT_IMAGE_2_5', creditsPerUnit: 270, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_1K', hasAudio: false, modelVariant: 'GPT_IMAGE_2_5', creditsPerUnit: 100, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'GPT_IMAGE_2_5', creditsPerUnit: 170, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'GPT_IMAGE_2_5', creditsPerUnit: 270, isPerSecond: false },

    // Images - Nano Banana Pro (NBP) — v5 pricing (~70% margem)
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_1K', hasAudio: false, modelVariant: 'NBP', creditsPerUnit: 300, isPerSecond: false },
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'NBP', creditsPerUnit: 300, isPerSecond: false },
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'NBP', creditsPerUnit: 400, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_1K', hasAudio: false, modelVariant: 'NBP', creditsPerUnit: 300, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'NBP', creditsPerUnit: 300, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'NBP', creditsPerUnit: 400, isPerSecond: false },

    // Motion Control (no model variant) — per second pricing.
    // v6 (2026-10-14): kie cobra US$ 0,055/s (720p) e 0,09/s (1080p) → 185 / 300 cr/s (= custo × 3333).
    // A tabela v5 (100/155) vendia abaixo de 50% de margem no pior plano.
    { generationType: 'MOTION_CONTROL', resolution: 'RES_720P', hasAudio: false, modelVariant: null, creditsPerUnit: 185, isPerSecond: true },
    { generationType: 'MOTION_CONTROL', resolution: 'RES_1080P', hasAudio: false, modelVariant: null, creditsPerUnit: 300, isPerSecond: true },

    // The AI Model Lab Fast (THEAIMODELAB_FAST) — theaimodelab-provider — Text to Video
    // Custo de provedor não documentado → bump proporcional +67% (v4→v5) para acompanhar as demais famílias.
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 1000, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_1080P', hasAudio: false, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 1000, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 935, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 935, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_4K', hasAudio: false, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 2665, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 1865, isPerSecond: false },

    // The AI Model Lab Fast (THEAIMODELAB_FAST) — theaimodelab-provider — Image to Video
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 1000, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: false, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 1000, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 935, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 935, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_4K', hasAudio: false, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 2665, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 1865, isPerSecond: false },

    // The AI Model Lab Fast (THEAIMODELAB_FAST) — theaimodelab-provider — Reference Video
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 1000, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_1080P', hasAudio: false, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 1000, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 935, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 935, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_4K', hasAudio: false, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 2665, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'THEAIMODELAB_FAST', creditsPerUnit: 1865, isPerSecond: false },

    // The AI Model Lab Quality (THEAIMODELAB_QUALITY) — theaimodelab-provider — Text to Video
    // Custo de provedor não documentado → bump proporcional +67% (v4→v5) para acompanhar as demais famílias.
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 1665, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_1080P', hasAudio: false, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 1665, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 2065, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 2065, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_4K', hasAudio: false, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 3335, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 2900, isPerSecond: false },

    // The AI Model Lab Quality (THEAIMODELAB_QUALITY) — theaimodelab-provider — Image to Video
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 1665, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: false, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 1665, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 2065, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 2065, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_4K', hasAudio: false, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 3335, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 2900, isPerSecond: false },

    // The AI Model Lab Quality (THEAIMODELAB_QUALITY) — theaimodelab-provider — Reference Video
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 1665, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_1080P', hasAudio: false, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 1665, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 2065, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 2065, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_4K', hasAudio: false, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 3335, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'THEAIMODELAB_QUALITY', creditsPerUnit: 2900, isPerSecond: false },

    // Veo 3.1 Fast (VEO_FAST) — KIE API — always hasAudio=true — ~70% margem (créditos = custo_USD × 3333)
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'VEO_FAST', creditsPerUnit: 1920, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'VEO_FAST', creditsPerUnit: 1920, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'VEO_FAST', creditsPerUnit: 3810, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'VEO_FAST', creditsPerUnit: 1920, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'VEO_FAST', creditsPerUnit: 1920, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'VEO_FAST', creditsPerUnit: 3810, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'VEO_FAST', creditsPerUnit: 1920, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'VEO_FAST', creditsPerUnit: 1920, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'VEO_FAST', creditsPerUnit: 3810, isPerSecond: false },

    // Veo 3.1 Quality (VEO_MAX) — KIE API — always hasAudio=true.
    // v6 (2026-10-14): kie cobra US$ 2,00 por vídeo de 8 s (400 cr) → 6.700 cr; 4K extrapolado 2× → 10.000.
    // A tabela v5 (4.260/6.010) equivalia a US$ 1,28 de custo — vendia abaixo do custo no plano anual.
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'VEO_MAX', creditsPerUnit: 6700, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'VEO_MAX', creditsPerUnit: 6700, isPerSecond: false },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'VEO_MAX', creditsPerUnit: 10000, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'VEO_MAX', creditsPerUnit: 6700, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'VEO_MAX', creditsPerUnit: 6700, isPerSecond: false },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'VEO_MAX', creditsPerUnit: 10000, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'VEO_MAX', creditsPerUnit: 6700, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'VEO_MAX', creditsPerUnit: 6700, isPerSecond: false },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_4K', hasAudio: true, modelVariant: 'VEO_MAX', creditsPerUnit: 10000, isPerSecond: false },

    // Grok Imagine (GROK_IMAGINE) — KIE API — Fast mode (normal), no audio, duration 6-30s charged per second
    // Custo de provedor não documentado → bump proporcional +67% (v4→v5) para acompanhar as demais famílias.
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_480P', hasAudio: false, modelVariant: 'GROK_IMAGINE', creditsPerUnit: 67, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'GROK_IMAGINE', creditsPerUnit: 135, isPerSecond: true },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_480P', hasAudio: false, modelVariant: 'GROK_IMAGINE', creditsPerUnit: 67, isPerSecond: true },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'GROK_IMAGINE', creditsPerUnit: 135, isPerSecond: true },

    // Kling V3 Turbo (KLING_V3_TURBO) — KIE API — image-to-video, 3-15s, cobrado por segundo.
    // Áudio nativo incluso na kie SEM custo extra (~$0,11/s 720p, ~$0,14/s 1080p com ou
    // sem som) → linhas hasAudio true/false com o MESMO preço.
    // Precificado para ~70% de margem no PIOR plano (Studio, ~$0,001/cr); créditos = custo_USD × 3333.
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'KLING_V3_TURBO', creditsPerUnit: 370, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: false, modelVariant: 'KLING_V3_TURBO', creditsPerUnit: 470, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'KLING_V3_TURBO', creditsPerUnit: 370, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'KLING_V3_TURBO', creditsPerUnit: 470, isPerSecond: true },

    // ComfyDeploy WanImageToVideo (COMFYDEPLOY_WAN) — NSFW/legacy — image-to-video, sem áudio, apenas 2s/5s, cobrado por segundo.
    // Custo real US$0,06/s → 200 cr/s garante margem ~70% no pior plano (Studio). 2s = 400 cr, 5s = 1000 cr.
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_480P', hasAudio: false, modelVariant: 'COMFYDEPLOY_WAN', creditsPerUnit: 200, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'COMFYDEPLOY_WAN', creditsPerUnit: 200, isPerSecond: true },

    // WaveSpeed LTX 2.3 Spicy (WAVESPEED_LTX_SPICY) — NSFW — image-to-video, sem áudio, 5-20s, cobrado por segundo.
    // Custo real WaveSpeed US$0,02/s (480p), US$0,04/s (720p), US$0,06/s (1080p) — mínimo faturado 5s.
    // Precificado para ~70% de margem no PIOR plano (Studio, ~$0,001/cr); planos menores rendem mais.
    // Escala 1x/2x/3x espelha o multiplicador de resolução do próprio provider.
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_480P', hasAudio: false, modelVariant: 'WAVESPEED_LTX_SPICY', creditsPerUnit: 70, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'WAVESPEED_LTX_SPICY', creditsPerUnit: 135, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: false, modelVariant: 'WAVESPEED_LTX_SPICY', creditsPerUnit: 200, isPerSecond: true },

    // WaveSpeed Seedance 2.0 Fast Spicy (WAVESPEED_SEEDANCE_SPICY) — NSFW — image-to-video, 4-15s, cobrado por segundo.
    // Custo real WaveSpeed: US$0,10/s (480p) × mult. resolução 1x/2x/4x. v6 (2026-10-14): a WaveSpeed cobra o
    // MESMO com ou sem áudio, então as linhas hasAudio=false têm o mesmo preço das com áudio (antes custavam metade
    // e vendiam a ~40% de margem).
    // Precificado para ~70% de margem no PIOR plano (Studio, ~$0,001/cr); planos menores rendem mais.
    // 4K removido de propósito (custo real absurdo). Tiers: 480p/720p/1080p.
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_480P', hasAudio: true, modelVariant: 'WAVESPEED_SEEDANCE_SPICY', creditsPerUnit: 335, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'WAVESPEED_SEEDANCE_SPICY', creditsPerUnit: 670, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: true, modelVariant: 'WAVESPEED_SEEDANCE_SPICY', creditsPerUnit: 1670, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_480P', hasAudio: false, modelVariant: 'WAVESPEED_SEEDANCE_SPICY', creditsPerUnit: 335, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: false, modelVariant: 'WAVESPEED_SEEDANCE_SPICY', creditsPerUnit: 670, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_1080P', hasAudio: false, modelVariant: 'WAVESPEED_SEEDANCE_SPICY', creditsPerUnit: 1670, isPerSecond: true },

    // WaveSpeed MiniMax H3 (WAVESPEED_MINIMAX_H3) — modelo geral, áudio nativo sempre incluso, 5-15s, cobrado por segundo.
    // Custo real WaveSpeed US$0,04/s (480p) e US$0,08/s (768p). Fórmula do projeto créditos = custo_USD × 3333 → 135 / 270 cr/s.
    // RES_720P representa o tier 768p (evita migração do enum). Mesmos 3 modos: text/image/reference to video.
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_480P', hasAudio: true, modelVariant: 'WAVESPEED_MINIMAX_H3', creditsPerUnit: 135, isPerSecond: true },
    { generationType: 'TEXT_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'WAVESPEED_MINIMAX_H3', creditsPerUnit: 270, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_480P', hasAudio: true, modelVariant: 'WAVESPEED_MINIMAX_H3', creditsPerUnit: 135, isPerSecond: true },
    { generationType: 'IMAGE_TO_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'WAVESPEED_MINIMAX_H3', creditsPerUnit: 270, isPerSecond: true },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_480P', hasAudio: true, modelVariant: 'WAVESPEED_MINIMAX_H3', creditsPerUnit: 135, isPerSecond: true },
    { generationType: 'REFERENCE_VIDEO', resolution: 'RES_720P', hasAudio: true, modelVariant: 'WAVESPEED_MINIMAX_H3', creditsPerUnit: 270, isPerSecond: true },

    // Seedream Lite (SEEDREAM_LITE) — KIE API — 100cr basic (2K) / 135cr high (3K), T2I e I2I
    // Custo de provedor não documentado → bump proporcional +67% (v4→v5) para acompanhar as demais famílias.
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'SEEDREAM_LITE', creditsPerUnit: 100, isPerSecond: false },
    { generationType: 'TEXT_TO_IMAGE', resolution: 'RES_3K', hasAudio: false, modelVariant: 'SEEDREAM_LITE', creditsPerUnit: 135, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'SEEDREAM_LITE', creditsPerUnit: 100, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_3K', hasAudio: false, modelVariant: 'SEEDREAM_LITE', creditsPerUnit: 135, isPerSecond: false },

    // Deepdeep (DEEPDEEP) — n88ed API — image-to-image, resolução fixa (front manda RES_2K).
    // Custo real US$0,10 (~R$0,567) → 335 créditos garante margem ~70% no PIOR plano (Studio).
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_1K', hasAudio: false, modelVariant: 'DEEPDEEP', creditsPerUnit: 335, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_2K', hasAudio: false, modelVariant: 'DEEPDEEP', creditsPerUnit: 335, isPerSecond: false },
    { generationType: 'IMAGE_TO_IMAGE', resolution: 'RES_4K', hasAudio: false, modelVariant: 'DEEPDEEP', creditsPerUnit: 335, isPerSecond: false },

    // Virtual Try-On — NB2 (mirrors IMAGE_TO_IMAGE NB2 pricing)
    { generationType: 'VIRTUAL_TRY_ON', resolution: 'RES_1K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 135, isPerSecond: false },
    { generationType: 'VIRTUAL_TRY_ON', resolution: 'RES_2K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 200, isPerSecond: false },
    { generationType: 'VIRTUAL_TRY_ON', resolution: 'RES_4K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 300, isPerSecond: false },

    // Virtual Try-On — NBP (mirrors IMAGE_TO_IMAGE NBP pricing)
    { generationType: 'VIRTUAL_TRY_ON', resolution: 'RES_1K', hasAudio: false, modelVariant: 'NBP', creditsPerUnit: 300, isPerSecond: false },
    { generationType: 'VIRTUAL_TRY_ON', resolution: 'RES_2K', hasAudio: false, modelVariant: 'NBP', creditsPerUnit: 300, isPerSecond: false },
    { generationType: 'VIRTUAL_TRY_ON', resolution: 'RES_4K', hasAudio: false, modelVariant: 'NBP', creditsPerUnit: 400, isPerSecond: false },

    // Face Swap — NB2 (mirrors IMAGE_TO_IMAGE NB2 pricing)
    { generationType: 'FACE_SWAP', resolution: 'RES_1K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 135, isPerSecond: false },
    { generationType: 'FACE_SWAP', resolution: 'RES_2K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 200, isPerSecond: false },
    { generationType: 'FACE_SWAP', resolution: 'RES_4K', hasAudio: false, modelVariant: 'NB2', creditsPerUnit: 300, isPerSecond: false },
  ];

  // Deactivate all existing credit costs, then upsert new ones
  await prisma.creditCost.updateMany({ data: { isActive: false } });

  for (const cost of creditCosts) {
    // For nullable modelVariant in compound unique, we need to find-or-create manually
    const existing = await prisma.creditCost.findFirst({
      where: {
        generationType: cost.generationType as any,
        resolution: cost.resolution as any,
        hasAudio: cost.hasAudio,
        modelVariant: cost.modelVariant,
      },
    });

    if (existing) {
      await prisma.creditCost.update({
        where: { id: existing.id },
        data: {
          creditsPerUnit: cost.creditsPerUnit,
          isPerSecond: cost.isPerSecond,
          isActive: true,
        },
      });
    } else {
      await prisma.creditCost.create({
        data: cost as any,
      });
    }
  }

  console.log(`✅ Created ${creditCosts.length} credit costs`);

  // ============================================
  // Seed Credit Packages
  // ============================================
  console.log('📦 Creating credit packages...');

  const packageData = [
    // ── Pacotes de crédito avulsos ATIVOS (top-up, USD) — vitrine em GET /credits/packages ──
    // Preço por crédito é premium vs. assinatura (nunca abaixo do plano Studio ~$1,00/1k),
    // com desconto por volume, pra não canibalizar a recorrência. Crédito não expira.
    // priceCents = centavos de USD; o valor de exibição vem da linha USD em packagePriceData.
    { name: 'Plus', update: { credits: 5000, priceCents: 1190, sortOrder: 10, isActive: true, checkoutUrl: PACKAGE_CHECKOUT.plus || null, perfectpayPlanCode: PACKAGE_PERFECTPAY.plus, caktoOfferCode: PACKAGE_CAKTO.plus.caktoOfferCode }, create: { name: 'Plus', credits: 5000, priceCents: 1190, sortOrder: 10, isActive: true, checkoutUrl: PACKAGE_CHECKOUT.plus || null, perfectpayPlanCode: PACKAGE_PERFECTPAY.plus, caktoOfferCode: PACKAGE_CAKTO.plus.caktoOfferCode } },
    { name: 'Turbo', update: { credits: 12000, priceCents: 2490, sortOrder: 11, isActive: true, checkoutUrl: PACKAGE_CHECKOUT.turbo || null, perfectpayPlanCode: PACKAGE_PERFECTPAY.turbo, caktoOfferCode: PACKAGE_CAKTO.turbo.caktoOfferCode }, create: { name: 'Turbo', credits: 12000, priceCents: 2490, sortOrder: 11, isActive: true, checkoutUrl: PACKAGE_CHECKOUT.turbo || null, perfectpayPlanCode: PACKAGE_PERFECTPAY.turbo, caktoOfferCode: PACKAGE_CAKTO.turbo.caktoOfferCode } },
    { name: 'Mega', update: { credits: 25000, priceCents: 4690, sortOrder: 12, isActive: true, checkoutUrl: PACKAGE_CHECKOUT.mega || null, perfectpayPlanCode: PACKAGE_PERFECTPAY.mega, caktoOfferCode: PACKAGE_CAKTO.mega.caktoOfferCode }, create: { name: 'Mega', credits: 25000, priceCents: 4690, sortOrder: 12, isActive: true, checkoutUrl: PACKAGE_CHECKOUT.mega || null, perfectpayPlanCode: PACKAGE_PERFECTPAY.mega, caktoOfferCode: PACKAGE_CAKTO.mega.caktoOfferCode } },
    { name: 'Ultra', update: { credits: 42000, priceCents: 7490, sortOrder: 13, isActive: true, checkoutUrl: PACKAGE_CHECKOUT.ultra || null, perfectpayPlanCode: PACKAGE_PERFECTPAY.ultra, caktoOfferCode: PACKAGE_CAKTO.ultra.caktoOfferCode }, create: { name: 'Ultra', credits: 42000, priceCents: 7490, sortOrder: 13, isActive: true, checkoutUrl: PACKAGE_CHECKOUT.ultra || null, perfectpayPlanCode: PACKAGE_PERFECTPAY.ultra, caktoOfferCode: PACKAGE_CAKTO.ultra.caktoOfferCode } },
    { name: 'Max', update: { credits: 60000, priceCents: 9990, sortOrder: 14, isActive: true, checkoutUrl: PACKAGE_CHECKOUT.max || null, perfectpayPlanCode: PACKAGE_PERFECTPAY.max, caktoOfferCode: PACKAGE_CAKTO.max.caktoOfferCode }, create: { name: 'Max', credits: 60000, priceCents: 9990, sortOrder: 14, isActive: true, checkoutUrl: PACKAGE_CHECKOUT.max || null, perfectpayPlanCode: PACKAGE_PERFECTPAY.max, caktoOfferCode: PACKAGE_CAKTO.max.caktoOfferCode } },
    // ── Pacotes avulsos DESATIVADOS: monetização migrou 100% para assinatura mensal ──
    // (os antigos pacotes Creator/Pro/Advanced/Studio viraram os PLANOS mensais acima).
    // Mantidos no banco (isActive:false) só para histórico de pagamentos legados.
    { name: 'Creator', update: { credits: 12000, priceCents: 8990, sortOrder: 0, isActive: false, checkoutUrl: null, perfectpayPlanCode: null }, create: { name: 'Creator', credits: 12000, priceCents: 8990, sortOrder: 0, isActive: false } },
    { name: 'Pro', update: { credits: 30000, priceCents: 17990, sortOrder: 1, isActive: false, checkoutUrl: null, perfectpayPlanCode: null }, create: { name: 'Pro', credits: 30000, priceCents: 17990, sortOrder: 1, isActive: false } },
    { name: 'Advanced', update: { credits: 50000, priceCents: 24990, sortOrder: 2, isActive: false, checkoutUrl: null, perfectpayPlanCode: null }, create: { name: 'Advanced', credits: 50000, priceCents: 24990, sortOrder: 2, isActive: false } },
    { name: 'Studio', update: { credits: 80000, priceCents: 36990, sortOrder: 3, isActive: false, checkoutUrl: null, perfectpayPlanCode: null }, create: { name: 'Studio', credits: 80000, priceCents: 36990, sortOrder: 3, isActive: false } },
    // ── Boost packages (desativados — substituídos pelos pacotes acima) ──
    { name: 'Boost P', update: { isActive: false, sortOrder: 80 }, create: { name: 'Boost P', credits: 550, priceCents: 1690, sortOrder: 80, isActive: false, stripePriceId: STRIPE.priceBoostP } },
    { name: 'Boost M', update: { isActive: false, sortOrder: 81 }, create: { name: 'Boost M', credits: 1700, priceCents: 2690, sortOrder: 81, isActive: false, stripePriceId: STRIPE.priceBoostM } },
    { name: 'Boost G', update: { isActive: false, sortOrder: 82 }, create: { name: 'Boost G', credits: 3200, priceCents: 3690, sortOrder: 82, isActive: false, stripePriceId: STRIPE.priceBoostG } },
    { name: 'Boost XG', update: { isActive: false, sortOrder: 83 }, create: { name: 'Boost XG', credits: 6500, priceCents: 6990, sortOrder: 83, isActive: false, stripePriceId: STRIPE.priceBoostXg } },
    { name: 'Boost XXG', update: { isActive: false, sortOrder: 84 }, create: { name: 'Boost XXG', credits: 14000, priceCents: 14990, sortOrder: 84, isActive: false, stripePriceId: STRIPE.priceBoostXxg } },
    // ── Pacotes convertidos dos planos v5 — desativados (fora da vitrine) ──
    { name: 'Ultra Basic', update: { isActive: false, sortOrder: 85 }, create: { name: 'Ultra Basic', credits: 700, priceCents: 1290, sortOrder: 85, isActive: false } },
    { name: 'Basic', update: { isActive: false, sortOrder: 86 }, create: { name: 'Basic', credits: 7000, priceCents: 5990, sortOrder: 86, isActive: false } },
    // Legacy packages (kept for backward compatibility, marked inactive)
    { name: 'Starter', update: { isActive: false, sortOrder: 90 }, create: { name: 'Starter', credits: 600, priceCents: 3900, sortOrder: 90, isActive: false } },
    { name: 'Pacote 500', update: { isActive: false }, create: { name: 'Pacote 500', credits: 500, priceCents: 1790, sortOrder: 94, isActive: false, stripePriceId: STRIPE.priceCredits500 } },
    { name: 'Pacote 1.000', update: { isActive: false }, create: { name: 'Pacote 1.000', credits: 1000, priceCents: 2990, sortOrder: 95, isActive: false, stripePriceId: STRIPE.priceCredits1000 } },
    { name: 'Pacote 5.000', update: { isActive: false }, create: { name: 'Pacote 5.000', credits: 5000, priceCents: 12990, sortOrder: 96, isActive: false, stripePriceId: STRIPE.priceCredits5000 } },
  ];

  const packages: CreditPackage[] = [];
  for (const pkg of packageData) {
    packages.push(
      await prisma.creditPackage.upsert({
        where: { name: pkg.name },
        update: pkg.update,
        create: pkg.create as any,
      }),
    );
  }

  console.log(`✅ Created ${packages.length} credit packages`);

  // ============================================
  // Seed Credit Package Prices (multi-currency)
  // ============================================
  console.log('💱 Creating credit package prices (multi-currency)...');

  const packagePriceData: Array<{ name: string; currency: string; priceCents: number; stripePriceId: string; checkoutUrl?: string | null }> = [
    // BRL
    { name: 'Boost P', currency: 'BRL', priceCents: 1690, stripePriceId: STRIPE.priceBoostP },
    { name: 'Boost M', currency: 'BRL', priceCents: 2690, stripePriceId: STRIPE.priceBoostM },
    { name: 'Boost G', currency: 'BRL', priceCents: 3690, stripePriceId: STRIPE.priceBoostG },
    { name: 'Boost XG', currency: 'BRL', priceCents: 6990, stripePriceId: STRIPE.priceBoostXg },
    { name: 'Boost XXG', currency: 'BRL', priceCents: 14990, stripePriceId: STRIPE.priceBoostXxg },
    // USD
    { name: 'Boost P', currency: 'USD', priceCents: 390, stripePriceId: STRIPE.priceBoostPUsd },
    { name: 'Boost M', currency: 'USD', priceCents: 690, stripePriceId: STRIPE.priceBoostMUsd },
    { name: 'Boost G', currency: 'USD', priceCents: 990, stripePriceId: STRIPE.priceBoostGUsd },
    { name: 'Boost XG', currency: 'USD', priceCents: 1890, stripePriceId: STRIPE.priceBoostXgUsd },
    { name: 'Boost XXG', currency: 'USD', priceCents: 3990, stripePriceId: STRIPE.priceBoostXxgUsd },
    // EUR
    { name: 'Boost P', currency: 'EUR', priceCents: 390, stripePriceId: STRIPE.priceBoostPEur },
    { name: 'Boost M', currency: 'EUR', priceCents: 650, stripePriceId: STRIPE.priceBoostMEur },
    { name: 'Boost G', currency: 'EUR', priceCents: 890, stripePriceId: STRIPE.priceBoostGEur },
    { name: 'Boost XG', currency: 'EUR', priceCents: 1890, stripePriceId: STRIPE.priceBoostXgEur },
    { name: 'Boost XXG', currency: 'EUR', priceCents: 3990, stripePriceId: STRIPE.priceBoostXxgEur },
    // ── Pacotes convertidos dos planos (checkout externo CenterPag, sem Stripe) ──
    // BRL
    { name: 'Creator', currency: 'BRL', priceCents: 8990, stripePriceId: '' },
    { name: 'Pro', currency: 'BRL', priceCents: 17990, stripePriceId: '' },
    { name: 'Advanced', currency: 'BRL', priceCents: 24990, stripePriceId: '' },
    { name: 'Studio', currency: 'BRL', priceCents: 36990, stripePriceId: '' },
    // USD
    { name: 'Creator', currency: 'USD', priceCents: 1990, stripePriceId: '' },
    { name: 'Pro', currency: 'USD', priceCents: 3990, stripePriceId: '' },
    { name: 'Advanced', currency: 'USD', priceCents: 5490, stripePriceId: '' },
    { name: 'Studio', currency: 'USD', priceCents: 7990, stripePriceId: '' },
    // ── Pacotes avulsos ATIVOS (top-up) — só USD (checkout externo Perfect Pay, sem Stripe) ──
    // resolvePackagePrice cai no preço USD para qualquer moeda quando não há a moeda do user.
    { name: 'Plus', currency: 'USD', priceCents: 1190, stripePriceId: '' },
    { name: 'Turbo', currency: 'USD', priceCents: 2490, stripePriceId: '' },
    { name: 'Mega', currency: 'USD', priceCents: 4690, stripePriceId: '' },
    { name: 'Ultra', currency: 'USD', priceCents: 7490, stripePriceId: '' },
    { name: 'Max', currency: 'USD', priceCents: 9990, stripePriceId: '' },
    // ── Pacotes avulsos ATIVOS em BRL (checkout externo Cakto, sem Stripe) ──
    // checkoutUrl = link Cakto (só existe quando o offer code está preenchido).
    // Preços/offers centralizados em PACKAGE_CAKTO (fonte da verdade — ajuste lá).
    ...Object.values(PACKAGE_CAKTO).map((c) => ({
      name: c.name,
      currency: 'BRL',
      priceCents: c.priceCentsBrl,
      stripePriceId: '',
      checkoutUrl: c.caktoOfferCode
        ? `https://pay.cakto.com.br/${c.caktoOfferCode}`
        : null,
    })),
  ];

  const packagesByName = new Map(packages.map((p) => [p.name, p]));
  let packagePriceCount = 0;
  for (const pp of packagePriceData) {
    const pkg = packagesByName.get(pp.name);
    // Pacotes com checkout externo não têm stripePriceId — ainda assim precisam
    // da linha de preço por moeda (BRL/USD) para o valor correto ser resolvido.
    if (!pkg) continue;
    await prisma.creditPackagePrice.upsert({
      where: { creditPackageId_currency: { creditPackageId: pkg.id, currency: pp.currency } },
      update: {
        priceCents: pp.priceCents,
        stripePriceId: pp.stripePriceId,
        isActive: true,
        // Só sobrescreve checkoutUrl quando fornecido (Cakto); não apaga o que já existir.
        ...(pp.checkoutUrl !== undefined ? { checkoutUrl: pp.checkoutUrl } : {}),
      },
      create: {
        creditPackageId: pkg.id,
        currency: pp.currency,
        priceCents: pp.priceCents,
        stripePriceId: pp.stripePriceId,
        checkoutUrl: pp.checkoutUrl ?? null,
      },
    });
    packagePriceCount++;
  }
  console.log(`✅ Created ${packagePriceCount} credit package prices`);

  // ============================================
  // Seed AI Models (video)
  // ============================================
  console.log('🎬 Creating AI video models...');

  const videoModels = [
    { slug: 'gemini-omni-video', label: 'Gemini Omni', provider: 'KIE' as const, modelVariant: 'GEMINI_OMNI', sortOrder: 0 },
    { slug: 'bytedance-seedance-2-5', label: 'Seedance 2.5', provider: 'KIE' as const, modelVariant: 'SEEDANCE_2_5', sortOrder: 0 },
    { slug: 'bytedance-seedance-2', label: 'Seedance 2', provider: 'KIE' as const, modelVariant: 'SEEDANCE_2', sortOrder: 1 },
    { slug: 'grok-imagine', label: 'Grok Imagine', provider: 'KIE' as const, modelVariant: 'GROK_IMAGINE', sortOrder: 2 },
    { slug: 'theaimodelab-quality', label: 'Veo 3.1 Quality', provider: 'THEAIMODELAB' as const, modelVariant: 'THEAIMODELAB_QUALITY', sortOrder: 3 },
    { slug: 'theaimodelab-fast', label: 'Veo 3.1 Fast', provider: 'THEAIMODELAB' as const, modelVariant: 'THEAIMODELAB_FAST', sortOrder: 4 },
    { slug: 'veo3', label: 'The AI Model Lab Quality', provider: 'KIE' as const, modelVariant: 'VEO_MAX', sortOrder: 5 },
    { slug: 'veo3_fast', label: 'The AI Model Lab Fast', provider: 'KIE' as const, modelVariant: 'VEO_FAST', sortOrder: 6 },
    { slug: 'kling-v3-turbo', label: 'Kling V3 Turbo', provider: 'KIE' as const, modelVariant: 'KLING_V3_TURBO', sortOrder: 7 },
    { slug: 'comfydeploy-wan', label: 'Wan (ComfyDeploy)', provider: 'COMFYDEPLOY' as const, modelVariant: 'COMFYDEPLOY_WAN', sortOrder: 8 },
    { slug: 'wavespeed-ltx-spicy', label: 'LTX 2.3 Spicy ( NSFW )', provider: 'WAVESPEED' as const, modelVariant: 'WAVESPEED_LTX_SPICY', sortOrder: 9 },
    { slug: 'wavespeed-seedance-spicy', label: 'Seedance 2.0 Fast Spicy ( NSFW )', provider: 'WAVESPEED' as const, modelVariant: 'WAVESPEED_SEEDANCE_SPICY', sortOrder: 10 },
    { slug: 'wavespeed-minimax-h3', label: 'MiniMax H3', provider: 'WAVESPEED' as const, modelVariant: 'WAVESPEED_MINIMAX_H3', sortOrder: 11 },
    {
      slug: 'avatar-video',
      label: 'Vídeo com avatar (HeyGen)',
      provider: 'HEYGEN' as const,
      modelVariant: 'heygen/avatar_iv+avatar_v',
      sortOrder: 101,
    },
    {
      slug: 'motion-control',
      label: 'Motion Control (Kling)',
      provider: 'KIE' as const,
      modelVariant: 'kling-2.6/motion-control',
      sortOrder: 102,
    },
    {
      slug: 'talking-avatar',
      label: 'Avatar falante (OmniHuman 2.0)',
      provider: 'WAVESPEED' as const,
      modelVariant: 'bytedance/omni-human-2.0',
      sortOrder: 103,
    },
  ];

  for (const model of videoModels) {
    await prisma.aiModel.upsert({
      where: { slug: model.slug },
      update: {}, // não sobrescrever se admin já togou
      create: {
        slug: model.slug,
        label: model.label,
        provider: model.provider,
        modelVariant: model.modelVariant,
        sortOrder: model.sortOrder,
        type: 'VIDEO',
        isActive: true,
      },
    });
  }

  console.log(`✅ Created ${videoModels.length} AI video models`);

  // ============================================
  // Seed AI Models (image)
  // ============================================
  console.log('🖼️  Creating AI image models...');

  const imageModels = [
    { slug: 'seedream-5-lite', label: 'Seedream Lite', provider: 'KIE' as const, modelVariant: 'SEEDREAM_LITE', sortOrder: 0 },
    { slug: 'sem-censura', label: 'The AI Model Lab Unlocked', provider: 'THEAIMODELAB' as const, modelVariant: 'SEM_CENSURA', sortOrder: 1 },
    { slug: 'deepdeep', label: 'DeepDeep', provider: 'KIE' as const, modelVariant: 'DEEPDEEP', sortOrder: 2 },
    {
      // ângulos da mesma foto (POST /generations/multiple-angles): nasce DESLIGADO, liga no admin depois do 1º teste
      slug: 'multiple-angles',
      label: 'Ângulos (Qwen Multiple Angles)',
      provider: 'WAVESPEED' as const,
      modelVariant: 'wavespeed-ai/qwen-image/edit-multiple-angles',
      sortOrder: 50,
      isActive: false,
    },
  ];

  for (const model of imageModels) {
    await prisma.aiModel.upsert({
      where: { slug: model.slug },
      update: {}, // não sobrescrever se admin já togou
      create: {
        slug: model.slug,
        label: model.label,
        provider: model.provider,
        modelVariant: model.modelVariant,
        sortOrder: model.sortOrder,
        type: 'IMAGE',
        isActive: model.isActive ?? true,
      },
    });
  }

  console.log(`✅ Created ${imageModels.length} AI image models`);

  // ============================================
  // Seed AI Models (audio)
  // ============================================
  console.log('🎙️  Creating AI audio models...');

  const audioModels = [
    {
      slug: 'audio-generation',
      label: 'Geração de áudio',
      description:
        'Gateway para geração de áudio (TTS Inworld 1.5 Max + clonagem OmniVoice). Desativar este modelo bloqueia todas as gerações de áudio temporariamente.',
      provider: 'WAVESPEED' as const,
      modelVariant: 'wavespeed/inworld+omnivoice',
      sortOrder: 100,
    },
  ];

  for (const model of audioModels) {
    await prisma.aiModel.upsert({
      where: { slug: model.slug },
      update: {}, // não sobrescrever se admin já togou
      create: {
        slug: model.slug,
        label: model.label,
        description: model.description,
        provider: model.provider,
        modelVariant: model.modelVariant,
        sortOrder: model.sortOrder,
        type: 'AUDIO',
        isActive: true,
      },
    });
  }

  console.log(`✅ Created ${audioModels.length} AI audio models`);

  // ============================================
  // Seed Test Users (Development only)
  // ============================================
  if (process.env.NODE_ENV === 'development') {
    console.log('👤 Creating test users...');

    // Admin user
    const adminUser = await prisma.user.upsert({
      where: { email: 'admin@theaimodelab.com' },
      update: {},
      create: {
        email: 'admin@theaimodelab.com',
        name: 'Admin User',
        passwordHash: await bcrypt.hash('admin123', 10),
        role: 'ADMIN',
        emailVerified: true,
      },
    });

    // Regular test users with different plans
    const testUsers = [
      { email: 'business@test.com', name: 'Business User', plan: 'business' },
    ];

    for (const userData of testUsers) {
      const user = await prisma.user.upsert({
        where: { email: userData.email },
        update: {},
        create: {
          email: userData.email,
          name: userData.name,
          passwordHash: await bcrypt.hash('password123', 10),
          role: 'USER',
          emailVerified: true,
        },
      });

      // Create subscription for the user
      const plan = plans.find(p => p.slug === userData.plan);
      if (plan) {
        const now = new Date();
        const endDate = new Date();
        endDate.setMonth(endDate.getMonth() + 1);

        await prisma.subscription.upsert({
          where: { id: (await prisma.subscription.findFirst({ where: { userId: user.id } }))?.id ?? '' },
          update: { planId: plan.id, status: 'ACTIVE', currentPeriodStart: now, currentPeriodEnd: endDate },
          create: {
            userId: user.id,
            planId: plan.id,
            status: 'ACTIVE',
            currentPeriodStart: now,
            currentPeriodEnd: endDate,
            paymentProvider: 'stripe',
          },
        });

        // Create credit balance
        await prisma.creditBalance.upsert({
          where: { userId: user.id },
          update: {
            planCreditsRemaining: plan.creditsPerMonth,
            planCreditsUsed: 0,
            periodStart: now,
            periodEnd: endDate,
          },
          create: {
            userId: user.id,
            planCreditsRemaining: plan.creditsPerMonth,
            bonusCreditsRemaining: 0,
            planCreditsUsed: 0,
            periodStart: now,
            periodEnd: endDate,
          },
        });

        // Create initial credit transaction
        await prisma.creditTransaction.create({
          data: {
            userId: user.id,
            type: 'SUBSCRIPTION_RENEWAL',
            amount: plan.creditsPerMonth,
            source: 'plan',
            description: `Initial ${plan.name} plan credits`,
          },
        });
      }
    }

    console.log(`✅ Created ${testUsers.length + 1} test users`);

    // Create some sample generations for the Pro user
    const proUser = await prisma.user.findUnique({
      where: { email: 'pro@test.com' },
    });

  }

  console.log('🎉 Seed completed successfully!');
}

main()
  .catch((e) => {
    console.error('❌ Seed failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });