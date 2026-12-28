/**
 * Catálogo no contexto white (lado comum da Funvmake): o servidor não devolve item 18+.
 *
 * O sinal é explícito, `?catalog=white` na própria URL. A marca do pedido (Origin) não serve: o lado white e a
 * FunvmakeX (+18) moram no mesmo domínio e o navegador só manda a origem, nunca o caminho. Sem o sinal (TAML,
 * FunvmakeX, cliente antigo) a resposta é a de sempre. `CATALOG_WHITE_FILTER=off` desliga.
 *
 * O que é 18+ repete a regra do site da Funvmake (lib/prompt-adult.ts e lib/model-guide.ts): mudou lá, muda aqui.
 */

export const WHITE_CATALOG_FILTER_ENV = 'CATALOG_WHITE_FILTER';

/** Seção 18+ nasce com este prefixo no slug (criada assim pelo admin). */
export const ADULT_SECTION_PREFIX = '18-';

/** Seções sensuais criadas antes do prefixo: ficam fora do white como as 18+. */
export const SENSUAL_SECTION_SLUGS: readonly string[] = [
  'video-lingerie-e-boudoir',
  'video-chuveiro-e-banho',
  'video-latex-couro-e-vinil',
  'video-praia-piscina-e-molhada',
  'video-lifestyle-e-intimista',
];

const ADULT_MODEL_SLUGS: ReadonlySet<string> = new Set([
  'sem-censura',
  'sem-censura-fallback',
  'deepdeep',
  'wan-animate',
  'wan3-reference',
  'wavespeed-ltx-spicy',
  'wavespeed-seedance-spicy',
  'wavespeed-minimax-h3',
  'comfydeploy-wan',
]);

const ADULT_MODEL_LABEL = /\bnsfw\b|\bspicy\b|unlocked|\+18|18\+/i;

const FULL_CATALOG: ReadonlySet<string> = new Set(['', 'all']);

/** Só vazio e `all` abrem o catálogo inteiro; qualquer outro valor restringe, para grafia errada não abrir o 18+. */
export function isWhiteCatalog(param: unknown, env: NodeJS.ProcessEnv = process.env): boolean {
  if ((env[WHITE_CATALOG_FILTER_ENV] ?? '').trim().toLowerCase() === 'off') return false;
  return (Array.isArray(param) ? param : [param]).some((value) => !FULL_CATALOG.has(String(value ?? '').trim().toLowerCase()));
}

export function isAdultSectionSlug(slug: string): boolean {
  const normalized = slug.toLowerCase();
  return normalized.startsWith(ADULT_SECTION_PREFIX) || SENSUAL_SECTION_SLUGS.includes(normalized);
}

/** Aceita o slug do catálogo (`sem-censura`) e o nome do enum gravado na geração (`SEM_CENSURA`). */
export function isAdultModel(slugOrVariant: string | null | undefined, label?: string | null): boolean {
  const slug = (slugOrVariant ?? '').toLowerCase().replace(/_/g, '-');
  return ADULT_MODEL_SLUGS.has(slug) || (!!label && ADULT_MODEL_LABEL.test(label));
}
