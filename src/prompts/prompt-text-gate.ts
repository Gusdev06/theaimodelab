import { envFlagOn, envNonNegativeInt } from '../common/env-flag';

/**
 * Privacidade do catálogo (env PROMPTS_TEXT_GATE=on): nas rotas públicas, quem não está logado vê o texto inteiro só
 * dos N primeiros prompts de cada seção (PROMPTS_ANON_FULL_PER_SECTION, padrão 3); nos demais o texto vira uma prévia
 * curta e o item ganha `locked: true`. Conta logada (qualquer plano) recebe tudo, como antes.
 *
 * Tudo aqui é puro e trabalha sobre CÓPIA: o objeto recebido (que pode ter vindo de cache) nunca é alterado.
 */

export const PROMPTS_TEXT_GATE_ENV = 'PROMPTS_TEXT_GATE';
export const PROMPTS_ANON_FULL_PER_SECTION_ENV = 'PROMPTS_ANON_FULL_PER_SECTION';
export const DEFAULT_ANON_FULL_PER_SECTION = 3;
/** Tamanho máximo da prévia, já contando a reticência. */
export const PROMPT_PREVIEW_MAX = 140;

/** Campos que carregam o texto do prompt (ou variações dele). */
const PROMPT_TEXT_FIELDS = [
  'prompt',
  'negativePrompt',
  'fullPrompt',
  'promptText',
] as const;
/** Listas cujos itens carregam o texto do prompt nos mesmos campos. */
const PROMPT_VARIANT_LISTS = ['variants'] as const;

export interface PromptTextGateConfig {
  enabled: boolean;
  fullPerSection: number;
}

export function readPromptTextGate(
  env: NodeJS.ProcessEnv = process.env,
): PromptTextGateConfig {
  return {
    enabled: envFlagOn(PROMPTS_TEXT_GATE_ENV, env),
    fullPerSection: envNonNegativeInt(
      PROMPTS_ANON_FULL_PER_SECTION_ENV,
      DEFAULT_ANON_FULL_PER_SECTION,
      env,
    ),
  };
}

/**
 * Prévia do texto: no máximo PROMPT_PREVIEW_MAX caracteres (com a reticência) e nunca mais que a metade do texto,
 * para o prompt curto também não sair inteiro. Corta no último espaço dentro do limite.
 */
export function previewPromptText(
  text: unknown,
  max = PROMPT_PREVIEW_MAX,
): string {
  if (typeof text !== 'string') return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const limit = Math.max(1, Math.min(max - 1, Math.floor(clean.length / 2)));
  let cut = clean.slice(0, limit);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > 0) cut = cut.slice(0, lastSpace);
  cut = cut.replace(/[\s,;:.\-–—(]+$/u, '');
  return `${cut}…`;
}

type Indexable = Record<string, unknown>;

function maskTextFields(source: Indexable): Indexable {
  const copy: Indexable = { ...source };
  for (const field of PROMPT_TEXT_FIELDS) {
    if (typeof copy[field] === 'string') {
      copy[field] = previewPromptText(copy[field]);
    }
  }
  for (const list of PROMPT_VARIANT_LISTS) {
    const items = copy[list];
    if (Array.isArray(items)) {
      copy[list] = items.map((item: unknown) =>
        item && typeof item === 'object'
          ? maskTextFields(item as Indexable)
          : item,
      );
    }
  }
  return copy;
}

/** Cópia do item com o texto em prévia e `locked: true`. */
export function lockPromptItem<T extends object>(
  item: T,
): T & { locked: true } {
  return { ...(maskTextFields(item as Indexable) as T), locked: true };
}

/** Cópia do item com o texto inteiro e `locked: false` (anônimo, dentro dos N abertos). */
export function openPromptItem<T extends object>(
  item: T,
): T & { locked: false } {
  return { ...item, locked: false };
}

interface SectionLike<T extends object> {
  categories: Array<{ prompts: T[] }>;
}

/**
 * Seção para anônimo: os `fullPerSection` primeiros prompts da seção (na ordem das categorias e dos prompts, a mesma
 * que a API devolve) ficam inteiros; o resto em prévia.
 */
export function gateSectionForAnonymous<
  T extends object,
  S extends SectionLike<T>,
>(section: S, fullPerSection: number): S {
  let position = 0;
  return {
    ...section,
    categories: section.categories.map((category) => ({
      ...category,
      prompts: category.prompts.map((prompt) =>
        position++ < fullPerSection
          ? openPromptItem(prompt)
          : lockPromptItem(prompt),
      ),
    })),
  };
}

export function gateSectionsForAnonymous<
  T extends object,
  S extends SectionLike<T>,
>(sections: S[], fullPerSection: number): S[] {
  return sections.map((section) =>
    gateSectionForAnonymous<T, S>(section, fullPerSection),
  );
}

/** Busca para anônimo: a posição de cada resultado na seção não vem na consulta, então todos vão em prévia. */
export function gateSearchForAnonymous<T extends object>(
  items: T[],
): Array<T & { locked: true }> {
  return items.map((item) => lockPromptItem(item));
}

/** Post público (carrossel): cada post conta como uma seção; os N primeiros slides ficam inteiros. */
export function gatePromptPostForAnonymous<
  T extends object,
  P extends { slides?: T[] },
>(post: P, fullPerSection: number): P {
  if (!Array.isArray(post.slides)) return { ...post };
  return {
    ...post,
    slides: post.slides.map((slide, index) =>
      index < fullPerSection ? openPromptItem(slide) : lockPromptItem(slide),
    ),
  };
}

interface SeriesResponseLike {
  series: Array<{
    episodes: Array<{ locked: boolean; scene?: object }>;
  }>;
}

/**
 * Séries para anônimo: o episódio aberto continua aberto (mídia, título), mas o texto da cena vira prévia e a cena
 * ganha `locked: true` (a posição da cena na seção dela não vem no catálogo das séries).
 */
export function gateSeriesForAnonymous<R extends SeriesResponseLike>(
  response: R,
): R {
  return {
    ...response,
    series: response.series.map((series) => ({
      ...series,
      episodes: series.episodes.map((episode) =>
        !episode.locked && episode.scene
          ? { ...episode, scene: lockPromptItem(episode.scene) }
          : { ...episode },
      ),
    })),
  };
}
