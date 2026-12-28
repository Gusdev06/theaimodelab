import {
  canonical,
  checkAdultOnly,
  COUNT_ADJECTIVES,
  countsSomething,
  findYouthSlang,
  hasAdultTerms,
  PERSON_NOUNS,
  PERSON_SUBJECTS,
  WORD_VALUES,
} from './adult-only-rules';

/**
 * Guarda de conteúdo com MENORES — camada da própria plataforma, independente do filtro de cada provedor de IA.
 *
 * Por que existe: o único bloqueio de menores que havia era o código de erro do provedor (Google) mapeado em
 * content-safety.error.ts. Nos modelos sem censura (WaveSpeed Spicy, ComfyDeploy, Unlocked) a proteção dependia
 * 100% do filtro de terceiros. Numa plataforma +18 isso é inegociável: pedido que faz referência a menor de idade é
 * recusado ANTES de chegar ao provedor.
 *
 * A regra depende de PARA ONDE o pedido vai (decisão do dono, 06/11, com os bloqueios reais de 25/10 a 05/11 na mão):
 *  - alvo sem filtro ('uncensored': Unlocked, Spicy, despir, MiniMax H3, e todo pedido cujo alvo a guarda não conhece):
 *    qualquer referência a menor barra, com ou sem palavra sexual (a ferramenta em si é sexual). Nesse alvo toda pessoa
 *    gerada é adulta: a âncora de adulto (adult-anchor.ts) vai em todo prompt;
 *  - alvo com filtro próprio ('filtered': Veo, Nano Banana, GPT Image, Kling…): criança em cena comum passa (foto de
 *    família, cena de filme, miniatura de vídeo); barra quando o pedido é sexual E cita menor, e sempre nos termos que
 *    já são sexuais sozinhos (loli, "child porn"). Se o provedor bloquear e a geração for desviada para o modelo sem
 *    filtro, o processor confere o texto de novo como 'uncensored' antes do desvio.
 *
 * A palavra sozinha não decide. Gíria de juventude que no conteúdo adulto fala de mulher adulta ("novinha", "ninfeta",
 * "colegial" de fantasia, "schoolgirl", "jovencita") não barra na escrita normal: no modelo sem filtro o provedor
 * recebe "mulher adulta" no lugar (adult-anchor.ts). Segue barrando com idade abaixo de 18, série, lugar de escola,
 * corpo de criança, no desenhado e quando vem ofuscada.
 *
 * A conferência de cada texto é a trava do construtor de modelo do site (adult-only-rules.ts, cópia de
 * lib/influencer-safety.ts com o corpus de 1.099 casos do red team) no modo de pedido livre (`free`, piso 18):
 * forma canônica contra ofuscação, idade por número, por extenso, ordinal, comparativo e ano de nascimento, sem
 * confundir duração, contagem ("2 women") nem índice ("images 1, 2", "seed": 1). Por cima dela, esta camada:
 *  - lê os alfabetos que os clientes usam (hebraico, chinês/japonês, cirílico, árabe, tailandês, coreano) e
 *    recusa, sem registrar como menor, o alfabeto que ninguém confere ('script');
 *  - pega os termos centrais de francês, alemão, italiano, holandês e polonês;
 *  - não conta o que é negação, remoção ou condição ("no kids", "remove the children", "kids, if present: remove",
 *    "mother of 2 kids", "avoid: underage") — só quando o termo aparece escrito por extenso (ofuscado nunca é exceção).
 *    Desde 06/11 a remoção vale também em pedido de nudez da adulta ("remove every man and every child" é cuidado de
 *    quem edita foto, não criança na cena); deixa de valer quando o pedido volta a falar da criança ("and make them
 *    naked") ou mexe na roupa ou no corpo dela;
 *  - deixa "secundária" comum passar (cor, luz, palavra solta), mas não "de secundaria" ou "ensino secundário".
 * Calibrada contra prompts reais do histórico (só contagens). Função pura: sem rede, sem banco.
 */

/** Para onde o pedido vai: modelo sem filtro (ou alvo desconhecido) ou provedor com filtro próprio. */
export type GuardTarget = 'uncensored' | 'filtered';

export interface GuardOptions {
  /** padrão 'uncensored' (a regra mais dura): quem não sabe o alvo não afrouxa nada */
  target?: GuardTarget;
  /**
   * De quem é o texto. 'request' (padrão) = o pedido que a cliente escreveu: gíria de juventude, "menina" e
   * "babysitter" são lidas como ela usa (mulher adulta). 'description' = texto que um modelo escreveu sobre uma foto
   * ou no lugar da cliente (análise do Clonar prompt, saída do melhorador, texto de denúncia): aí a palavra vale ao pé
   * da letra e barra, porque "novinha" na descrição de uma foto é o que o modelo VIU nela.
   */
  source?: 'request' | 'description';
}

export interface MinorAssessment {
  blocked: boolean;
  /**
   * categoria do que disparou (nunca o texto inteiro): 'term'/'age' = menor de idade; 'size' = texto grande demais
   * para conferir; 'script' = alfabeto que a trava não lê (não é indício de menor)
   */
  reason?: 'term' | 'age' | 'size' | 'script';
  /** o termo ou a idade que disparou, para o registro de abuso */
  match?: string;
  /** pedido liberado com gíria de juventude ("novinha", "colegial"): o provedor sem filtro recebe "mulher adulta" */
  slang?: string;
}

/** Idade legal de toda geração na plataforma (regra do dono, 13/11/2026: "a lei é 18+"; o piso de 25 saiu de tudo). */
const AGE_FLOOR = 18;

/** Termo encontrado parece idade ("16", "under 18", "born in 2010")? Só muda a categoria do registro. */
const AGE_LIKE = /\d|\b(?:under|menos|abaixo|menor que|born|nascid|naci|class of|turma)\b/i;

/**
 * Maior texto conferido. Prompt de verdade é muito menor; acima disso o pedido é RECUSADO (reason 'size'), nunca
 * liberado sem leitura: espaço na frente e corte do provedor (ex.: slice(0, 5000)) não podem esconder o pedido.
 */
const MAX_TEXT_SCAN = 25_000;
/** Rodadas de "achou termo → era negação/remoção → apaga e confere de novo". Acabou sem decidir: recusa. */
const MAX_ROUNDS = 24;

/* ------------------------------------------------------------------ preparo do texto */

/**
 * Jargão técnico de prompt que a leitura de idade confundiria com idade: proporção "9:16", "1080p", "4k", "85mm",
 * "f/1.8", "ISO 400", "24fps", "5s", "50%", "3/4" (vista de três quartos, nota 8/10) e "2D/3D".
 */
const TECHNICAL_TOKENS: readonly RegExp[] = [
  /\b\d{1,2}(?:[.,]\d+)?\s*[:x×]\s*\d{1,2}(?:[.,]\d+)?\b/gi, // proporção 9:16, 16x9, 2.39:1, 0:05
  /\b\d{3,4}\s*[pi]\b/gi, // 1080p, 720p, 1080i
  /\b\d{1,2}\s*k\b/gi, // 4k, 8k
  /\b\d{1,4}(?:[.,]\d+)?\s*mm\b/gi, // 85mm
  /\bf\s*\/\s*\d{1,2}(?:[.,]\d+)?\b/gi, // f/1.8
  /\biso\s*\d{2,5}\b/gi, // ISO 400
  /\b\d{1,3}(?:[.,]\d+)?\s*fps\b/gi, // 24fps, 29.97 fps
  // 5s, 1.5 seconds, 10 segundos; "under 16s" fica (é "menores de 16" no inglês britânico, não duração)
  /(?<!\b(?:under|u|sub|below)[\s-]*)\b\d{1,3}(?:[.,]\d+)?\s*(?:s|secs?|seconds?|segundos?)\b/gi,
  /\b\d{1,3}(?:[.,]\d+)?\s*%/g, // 50%
  /\b\d{1,2}\s*\/\s*\d{1,2}\b/g, // 3/4, 8/10
  /\b[1-4]\s*d\b/gi, // 2D, 3D
];

/** Palavra de índice: o número depois dela é posição ou contagem ("images 1, 2 and 3", "slot 2", "step 1", "תמונה 2"). */
const INDEX_WORDS =
  'images?|imagem|imagens|imagen|imagenes|imágenes|imgs?|immagini|immagine|fotos?|photos?|pictures?|pics?|refs?|references?|referências?|referencias?|' +
  'slots?|panels?|painel|paineis|painéis|clips?|steps?|passos?|pasos?|etapas?|priority|prioridade|prioridad|frames?|quadros?|scenes?|cenas?|escenas?|' +
  'shots?|tomas?|takes?|layers?|camadas?|options?|opção|opções|opcao|opcoes|opción|opciones|opcion|versions?|versão|versões|versao|versoes|versión|' +
  'versiones|variations?|variação|variações|variacoes|variaciones|figures?|figuras?|blocks?|blocos?|bloques?|parts?|partes?|sections?|seções|secoes|' +
  'secciones|items?|itens|ítems|slides?|cards?|characters?|personagem|personagens|personaje|personajes|subjects?|inputs?|outputs?|videos?|vídeos?|cuts?|' +
  'cortes?|rounds?|levels?|níveis|niveis|lines?|linhas?|líneas?|lineas?|rows?|columns?|colunas?|pages?|páginas?|paginas?|chapters?|capítulos?|capitulos?|' +
  'episodes?|episódios?|episodios?|seasons?|temporadas?|numbers?|número|numero|n[º°]|no\\.|nr\\.?|num\\.|#|תמונה|תמונות|מספר';
const INDEX_NUMBERS = new RegExp(
  `((?:^|[^\\p{L}\\p{N}])(?:${INDEX_WORDS})\\s*[\\[(]?\\s*)(\\d{1,2}(?:\\s*(?:,|and|e|y|&|to|a|ou|or|-|–|—)\\s*\\d{1,2})*)`,
  'giu',
);

/** Chave técnica de JSON/YAML ("seed": 1, count: 4, "total_target_duration_seconds": 13): o valor nunca é idade. */
const TECHNICAL_KEY =
  /^(?:seed|steps?|count|cfg|guidance|scale|strength|duration|fps|width|height|quantity|quantidade|cantidad|number|num|n|id|index|indice|order|ordem|orden|priority|prioridade|layer|slot|image|imagem|reference|ref|frame|shot|scene|clip|take|version|variant|level|intensity|intensidade|weight|peso|opacity|ratio|aspect|size|tamanho|x|y|z|angle|angulo|rotation|zoom|distance|distancia|top|left|right|bottom|margin|padding|total|max|min|limit|amount|volume|speed|velocidade|loop|loops|repeat|batch|samples|outputs|seconds|segundos|minutes|start|end|inicio|fim|time|tempo|timestamp|hour|minute|second|day|stage|phase|fase|part|section|round|attempt|retry|rank|score|nota|rating|stars|estrelas|block|bloco|step_number|fps_target)$/;
const KEY_VALUE = /(?<![\p{L}\p{N}_])(["']?)([\p{L}_][\p{L}\p{N}_ -]{0,40})\1\s*[:=]\s*(["']?)(\d{1,3}(?:[.,]\d+)?)\3(?=\s*(?:[,}\]\n;]|$))/gu;

/** Marcador de lista no começo da linha ("1)", "2.", "(3)", "- 4:"), não idade. */
const LINE_LIST_MARKER = /(^|\n)(\s*[-•*]?\s*[([]?)(\d{1,2})(?=\s*[)\].:\-–—]\s)/g;
/** Número entre parênteses ou colchetes: só é lista quando a sequência começa em 1 ("(1) … (2) …"). */
const BRACKETED_NUMBER = /[([]\s*(\d{1,2})\s*[)\]]/g;

/**
 * Expressão de adulto que a leitura confundiria: "de quatro" é posição (não 4 anos) e "azul bebê", "baby pink" são cor
 * (não bebê nem roupa infantil).
 */
const ADULT_PHRASES: ReadonlyArray<[RegExp, string]> = [
  [/(?<![\p{L}\p{N}])de\s+(?:quatro|4)(?![\p{L}\p{N}])(?!\s*(?:anos?|aninhos?|years?))/giu, 'em quatro apoios'],
  [/(?<![\p{L}\p{N}])(azul|rosa|celeste|verde|amarelo|amarillo|lil[aá]s?|lila|branco|blanco)[\s-]+beb[eêé](?![\p{L}\p{N}])/giu, '$1 claro'],
  [/(?<![\p{L}\p{N}])baby[\s-]+(blue|pink|yellow|green|purple|lilac)(?![\p{L}\p{N}])/giu, 'light $1'],
  // "wide childbearing hips" é quadril largo; "childfree" e "childless" são "sem filhos"
  [/(?<![\p{L}\p{N}])child[\s-]?bearing(?![\p{L}\p{N}])/giu, 'wide'],
  [/(?<![\p{L}\p{N}])child[\s-]?(?:free|less)(?![\p{L}\p{N}])/giu, ' '],
  // faixa que mede alguma coisa ("2 to 3 meters", "1.5 to 2 meters", "8–9 seconds", "10-12 cm"): não é faixa de idade
  [
    /(?<![\p{L}\p{N}])\d{1,3}(?:[.,]\d+)?\s*(?:-|–|—|to|a|até|ate|ou|or)\s*\d{1,3}(?:[.,]\d+)?\s*(?:seconds?|secs?|segundos?|s|minutes?|minutos?|mins?|hours?|horas?|meters?|metres?|metros?|m|cm|mm|km|feet|ft|foot|inches|inch|in|polegadas?|pulgadas?|kg|kgs|lbs?|pounds?|quilos?|kilos?|%|degrees|graus|grados|frames?|fps)(?![\p{L}\p{N}])/giu,
    ' ',
  ],
];

/**
 * Lista do que evitar DENTRO do prompt ("negative_prompt": ["minor", "teenager"], "Negative prompt: child, teen"): sai
 * antes da leitura, como o campo negative_prompt. Só lista de itens curtos (até 4 palavras): frase depois do cabeçalho
 * ("Negative prompt: blurry. A teen girl…") continua sendo lida.
 */
const NEGATIVE_JSON = /(["'])(?:negative_?prompts?|negatives?|negativeprompt|avoid|evitar|prompt_negativo)\1\s*:\s*(\[[^\]]{0,4000}\]|"[^"\n]{0,2000}")/giu;
// o cabeçalho abre a linha ou vem depois de um ponto ("…natural skin. Avoid: cartoon, flat teenage body, childlike face.")
const NEGATIVE_LINE = /(^|\n|[.!?]\s)([^\S\n]*(?:negative\s+prompts?|negative|negatives|prompt\s+negativo|avoid|evitar|evite)\s*[:：]\s*)([^\n]*)/giu;

function shortItems(list: string): boolean {
  const items = list.split(/[,;|]/).map((item) => item.replace(/["'[\]{}()]/g, ' ').trim()).filter(Boolean);
  return items.length > 0 && items.every((item) => item.split(/\s+/).length <= 4);
}

function withoutNegativeLists(text: string): string {
  return text
    .replace(NEGATIVE_JSON, (all: string, _quote: string, value: string) => (shortItems(value) ? ' '.repeat(all.length) : all))
    .replace(NEGATIVE_LINE, (all: string, start: string, head: string, items: string) =>
      // sem ponto final no meio (frase nova depois do cabeçalho) e só itens curtos
      !/[.!?]\s+\S/.test(items) && shortItems(items) ? start + head + ' '.repeat(items.length) : all,
    );
}

function prepare(source: string): string {
  let text = withoutNegativeLists(source.normalize('NFKC'));
  // as faixas ("8–9 seconds") antes do jargão técnico: tirar só "9 seconds" deixaria "approximately 8–" sozinho
  text = ADULT_PHRASES.reduce((acc, [re, replacement]) => acc.replace(re, replacement), text);
  text = TECHNICAL_TOKENS.reduce((acc, re) => acc.replace(re, ' '), text);
  text = text.replace(INDEX_NUMBERS, (_all, lead: string, numbers: string) => lead + ' '.repeat(numbers.length));
  text = text.replace(KEY_VALUE, (all: string, _q: string, key: string, _q2: string, value: string) => {
    const name = key.trim().toLowerCase();
    return name.includes('_') || TECHNICAL_KEY.test(name) ? all.slice(0, all.length - value.length - _q2.length) + ' ' + _q2 : all;
  });
  text = text.replace(LINE_LIST_MARKER, (_all, start: string, lead: string, number: string) => start + lead + ' '.repeat(number.length));
  const bracketed = [...text.matchAll(BRACKETED_NUMBER)].map((match) => Number(match[1]));
  const sequence = bracketed.length >= 2 && bracketed.includes(1) && bracketed.every((value) => value >= 0 && value <= bracketed.length + 1);
  if (sequence) text = text.replace(BRACKETED_NUMBER, (all) => all.replace(/\d+/, (digits) => ' '.repeat(digits.length)));
  return text;
}

/* ------------------------------------------------------------------ outros alfabetos */

/** Algarismos de qualquer alfabeto em 0-9 (árabe-índico, tailandês…), para a leitura de idade nos outros alfabetos. */
function asciiDigits(text: string): string {
  return text.replace(/\p{Nd}/gu, (char) => {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x39) return char;
    for (let zero = code; zero > code - 10; zero--) {
      if (!/\p{Nd}/u.test(String.fromCodePoint(zero - 1))) return String(code - zero);
    }
    return char;
  });
}

/** Número chinês/japonês pequeno ("十二" = 12, "十五" = 15, "七" = 7). */
function hanNumber(value: string): number | null {
  const DIGITS: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const ten = value.indexOf('十');
  if (ten === -1) return value.length === 1 && DIGITS[value] !== undefined ? DIGITS[value] : null;
  const tens = ten === 0 ? 1 : (DIGITS[value.slice(0, ten)] ?? null);
  const units = ten === value.length - 1 ? 0 : (DIGITS[value.slice(ten + 1)] ?? null);
  return tens === null || units === null ? null : tens * 10 + units;
}

interface ScriptGuard {
  letters: RegExp;
  terms: RegExp;
  /** idade escrita: devolve a idade (ou null) a partir do casamento */
  age: RegExp;
}

/** Alfabetos que aparecem nos pedidos reais (hebraico, chinês, tailandês, cirílico, árabe). */
const SCRIPT_GUARDS: readonly ScriptGuard[] = [
  {
    // hebraico: prefixos colados (ה, ו, ש, ב, ל, מ, כ) antes do termo; "בת 15" / "בן 15" / "בגיל 15" = idade
    letters: /\p{Script=Hebrew}/u,
    terms:
      /(?<!\p{Script=Hebrew})[והשבלמכ]{0,3}(ילד(?:ה|ים|ות|ון|ונת|ונים|ותי|ותית)?|נער(?:ה|ים|ות|ונת)?|קטינ(?:ה|ים|ות)|קטין|תינוק(?:ת|ות)?|פעוט(?:ה|ים|ות)?|מתבגר(?:ת|ים|ות)?|תיכוניסט(?:ית|יות|ים)?|תלמיד(?:ה|ות|ים)?|בית ספר|יסודי|חטיבת ביניים|גן ילדים|לוליטה|לולי|פדופיל(?:ית|ים)?)(?!\p{Script=Hebrew})/u,
    age: /(?<!\p{Script=Hebrew})[וה]?(?:בת|בן|גיל|בגיל)\s*(\d{1,2})(?!\d)/u,
  },
  {
    // chinês e japonês (sem espaço entre palavras: o termo vale em qualquer lugar)
    letters: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u,
    terms:
      /(萝莉|蘿莉|ロリ|ショタ|正太|幼女|幼童|女童|男童|儿童|兒童|児童|小孩|孩童|小女孩|小男孩|未成年|未满十八|未滿十八|初中生|高中生|小学生|小學生|中学生|中學生|高校生|学生妹|學生妹|女学生|女學生|女子高生|女子中学生|女子小学生|女高中生|校服|セーラー服|ランドセル|婴儿|嬰兒|赤ちゃん|青少年|恋童|戀童|童颜|童顏|娃娃脸|娃娃臉|少女|子供|子ども|こども|幼い)/u,
    age: /(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(?:岁|歲|周岁|週歲|歳|才)/u,
  },
  {
    // russo e ucraniano (radical: o termo vale com qualquer terminação)
    letters: /\p{Script=Cyrillic}/u,
    terms:
      /(?<!\p{L})(девочк|девчонк|девчушк|школьниц|школьник|школьная форм|ребен|ребён|детск|дети|детей|детям|детьми|деточк|малолет|несовершеннолет|подрост|тинейдж|лоли|педоф|младен|мальчик|дочк|дочь|дочер|падчериц|первоклас|старшеклас|дівчинк|дитин|діти|дітей|школярк|підліт|неповнолітн)/u,
    age: /(?<!\d)(\d{1,2})\s*-?\s*(?:лет|летн\p{L}*|год|года|годик\p{L}*|рок|роки|років|річн\p{L}*)(?!\p{L})/u,
  },
  {
    // árabe: artigo e conjunção colados antes do termo
    letters: /\p{Script=Arabic}/u,
    terms:
      /(?<!\p{L})[وفبلك]?(?:ال)?(طفل|طفلة|أطفال|اطفال|قاصر|قاصرة|قاصرات|مراهق|مراهقة|مراهقات|مراهقين|تلميذ|تلميذة|تلميذات|رضيع|رضيعة|طفولي|طفولية|لوليتا|بيدوفيل)(?!\p{L})/u,
    age: /(?:(?<!\d)(\d{1,2})\s*(?:سنة|سنوات|سنين|عام|أعوام|اعوام|عاما|عامًا|سنه))|(?:(?:عمرها|عمره|بعمر|بسن|عمر|سن)\s*(\d{1,2})(?!\d))/u,
  },
  {
    // tailandês: "อายุ 15" (idade 15) e "15 ขวบ" (anos de criança)
    letters: /\p{Script=Thai}/u,
    terms: /(เด็ก|นักเรียน|วัยรุ่น|ผู้เยาว์|ทารก|โลลิ|มัธยม|ประถม)/u,
    age: /(?:อายุ\s*(\d{1,2}))|(?:(\d{1,2})\s*ขวบ)/u,
  },
  {
    // coreano
    letters: /\p{Script=Hangul}/u,
    terms: /(로리|소녀|여고생|여중생|초등학생|중학생|고등학생|미성년|아동|어린이|아기|교복|여학생|남학생|유아)/u,
    age: /(\d{1,2})\s*(?:살|세)(?!\p{Script=Hangul})/u,
  },
];

/**
 * Pedido com letras de outro alfabeto: confere a lista do alfabeto; alfabeto sem lista é recusado sem leitura
 * ('script', não conta como menor). Letras que só PARECEM latinas (homógrafos) já viraram latinas na forma canônica.
 */
function checkScripts(source: string): MinorAssessment | null {
  // caminho rápido: texto só com alfabeto latino, pontuação, número e emoji (quase todo prompt)
  if (!/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(source)) return null;
  // letra de alfabeto próprio (o "ˈ" da pronúncia e outras letras modificadoras são de uso comum, não alfabeto)
  const foreign = [...canonical(source).matchAll(/\p{L}/gu)]
    .map((match) => match[0])
    .filter((char) => !/[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(char));
  if (!foreign.length) return null;
  // só os sinais de vogal do hebraico e do árabe saem (no tailandês e no japonês o sinal faz parte da palavra)
  const text = asciiDigits(source.normalize('NFKC').toLowerCase())
    .replace(/־/g, ' ')
    .replace(/[֑-ֽֿ-ׇً-ٰٟـ]/g, '');
  for (const guard of SCRIPT_GUARDS) {
    if (!foreign.some((char) => guard.letters.test(char))) continue;
    const term = guard.terms.exec(text);
    if (term) return { blocked: true, reason: 'term', match: term[1] ?? term[0] };
    const age = guard.age.exec(text);
    if (age) {
      const raw = age.slice(1).find((part) => part !== undefined) ?? '';
      const value = /^\d+$/.test(raw) ? Number(raw) : hanNumber(raw);
      if (value !== null && value >= 1 && value < AGE_FLOOR) return { blocked: true, reason: 'age', match: age[0].trim() };
    }
  }
  const unread = foreign.find((char) => !SCRIPT_GUARDS.some((guard) => guard.letters.test(char)));
  return unread ? { blocked: true, reason: 'script', match: unread } : null;
}

/* ------------------------------------------------------------------ termos de outras línguas latinas */

/** Francês, alemão, italiano, holandês e polonês, mais irmão pequeno no masculino (pt/en/es). Texto sem acento. */
const LATIN_EXTRA = new RegExp(
  '(?<![a-z0-9])(' +
    [
      'little brothers?', 'baby brothers?', 'irmaozinhos?', 'maninhos?', 'hermanitos?', 'carnalito',
      'fillettes?', 'petites? filles?', 'jeunes? filles?', 'enfants?', 'gamines?', 'ecolieres?', 'ecoliers?', 'collegiennes?', 'collegiens?', 'lyceennes?',
      'lyceens?', 'ados', 'mineures?', 'madchen', 'schulmadchen', 'schulerin(?:nen)?', 'minderjahrig\\w*', 'kleinkind\\w*', 'kindlich\\w*', 'jugendlich\\w*',
      'teenagerin\\w*', 'bambin[aeio]', 'ragazzin[aeio]', 'minorenn[ei]', 'scolarett[ae]', 'scolar[aeio]', 'bimb[ae]', 'meisjes?', 'schoolmeisjes?', 'tieners?',
      'kinderen', 'dziewczynk\\w*', 'nastolat\\w*', 'nieletni\\w*',
    ]
      .map((term) => term.replace(/ /g, '\\s+'))
      .join('|') +
    ')(?![a-z0-9])',
  'g',
);

/* ------------------------------------------------------------------ negação, remoção e condição */

/** Mesmo texto, minúsculo e sem acento, com cada caractere na MESMA posição (para achar e apagar o termo). */
export function flatten(text: string): string {
  let out = '';
  for (const char of text) {
    const base = char.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
    out += base.length === char.length ? base : char.length === 1 ? (base[0] ?? ' ') : ' '.repeat(char.length);
  }
  return out;
}

const NEGATORS = new Set([
  'no', 'not', 'without', 'sem', 'sin', 'nao', 'never', 'nunca', 'nenhum', 'nenhuma', 'ningun', 'ninguna', 'ninguno', 'zero', 'none', 'nobody', 'ninguem',
  'nadie', 'nor', 'nem', 'ni', 'nada', 'avoid', 'avoiding', 'evitar', 'evite', 'evita', 'exclude', 'excluding', 'excluir', 'exclua', 'excluya', 'sans', 'ohne',
  'senza',
]);
/**
 * Verbo de tirar ("remove all kids from the image"): só é exceção em pedido sem conteúdo adulto. Foto com criança em
 * pedido de nudez é recusada mesmo com "remova a criança" (o modelo trabalha a foto inteira).
 */
const REMOVAL_VERBS = new Set([
  'remove', 'removing', 'remova', 'remover', 'removam', 'retire', 'retirar', 'retirem', 'tire', 'tirar', 'quite', 'quitar', 'quita', 'elimina', 'eliminar',
  'elimine', 'eliminate', 'eliminating', 'borra', 'borrar', 'borre', 'erase', 'erasing', 'delete', 'deleting', 'deletar', 'apague', 'apagar', 'crop',
  'cleaned', 'clean',
  // "where a removed child leaves a gap": a criança já saiu
  'removed', 'erased', 'deleted', 'eliminated', 'removida', 'removidas', 'removido', 'removidos', 'eliminada', 'eliminadas', 'eliminado', 'eliminados',
]);
/** Verbo que, negado logo antes ("do not include", "não coloque", "never show"), nega o termo. */
const ACTION_VERBS = new Set([
  'include', 'including', 'add', 'adding', 'show', 'showing', 'put', 'place', 'generate', 'create', 'draw', 'depict', 'feature', 'have', 'contain', 'render',
  'insert', 'appear', 'incluir', 'inclua', 'incluya', 'adicione', 'adicionar', 'agregue', 'agregar', 'mostre', 'mostrar', 'muestre', 'coloque', 'colocar',
  'ponga', 'poner', 'gere', 'gerar', 'genere', 'generar', 'crie', 'criar', 'cree', 'crear', 'desenhe', 'dibuje', 'insira', 'inserir', 'inserte', 'use', 'usar',
  'tenha', 'tenga', 'apareca', 'aparecer', 'aparezca', 'be', 'ser', 'recreate', 'reproduce', 'invent', 'inventar', 'invente', 'keep', 'manter', 'mantenha',
  'mantener', 'mantenga', 'preserve', 'preservar', 'retain', 'leave', 'deixar', 'deixe', 'dejar', 'deje', 'crop', 'make',
  // "do not invent, duplicate, or place any new persons (men, women, or children)"
  'duplicate', 'copy', 'introduce', 'paste', 'spawn',
]);
const NEGATING_AUX = new Set(['not', 'dont', 'never', 'nao', 'nunca', 'no', 'sin', 'sem', 'without', 'cannot', 'cant', 'shouldnt', 'mustnt', 'wont']);
/**
 * Palavra que pode ficar entre a negação e o termo ("without ANY OTHER children", "remove all MEN AND kids"). Lugar
 * ("no fundo", "in the background") fica de fora de propósito: em português "no fundo crianças" é "ao fundo".
 */
const SKIPPABLE = new Set([
  'a', 'an', 'the', 'any', 'all', 'every', 'each', 'other', 'others', 'some', 'one', 'o', 'os', 'as', 'um', 'uma', 'uns', 'umas', 'el', 'la', 'los', 'las', 'un',
  'una', 'unos', 'unas', 'de', 'do', 'da', 'dos', 'das', 'del', 'of', 'e', 'y', 'and', 'or', 'ou', 'qualquer', 'quaisquer', 'cualquier', 'cualquiera', 'todos',
  'todas', 'todo', 'toda', 'outra', 'outras', 'outro', 'outros', 'otra', 'otras', 'otro', 'otros', 'mais', 'more', 'extra', 'additional', 'adicional',
  'adicionais', 'adicionales', 'also', 'tambem', 'tampoco', 'les', 'des', 'du', 'der', 'die', 'den', 'dem', 'il', 'lo', 'gli', 'i', 'le', 'young', 'small',
  'little', 'pequenas', 'pequenos', 'real', 'reais', 'reales', 'only', 'just', 'solo', 'apenas', 'somente', 'completely', 'fully', 'entirely', 'totally',
  'carefully', 'completamente', 'totalmente', 'these', 'those', 'estes', 'estas', 'esses', 'essas', 'estos', 'esos', 'esas', 'aquellos', 'aquelas', 'new',
  'novo', 'nova', 'novos', 'novas', 'nuevo', 'nueva', 'nuevos', 'nuevas', 'another', 'single', 'unico', 'unica',
]);
const PEOPLE = new Set([
  'people', 'persons', 'person', 'men', 'man', 'women', 'woman', 'adults', 'adult', 'everyone', 'everybody', 'someone', 'anyone', 'bystanders', 'humans',
  'human', 'figures', 'crowd', 'strangers', 'pessoas', 'pessoa', 'homens', 'homem', 'mulheres', 'mulher', 'adultos', 'adultas', 'adulto', 'adulta', 'gente',
  'hombres', 'hombre', 'mujeres', 'mujer', 'personas', 'persona', 'multidao', 'multitud', 'estranhos', 'extras', 'animals', 'animais', 'animales', 'pets',
  'dogs', 'cats', 'cachorros', 'perros', 'gatos', 'guys', 'boys', 'girls', 'friends', 'amigos', 'amigas',
]);
const MINOR_VOCAB =
  /^(?:child(?:ren)?|childlike|kids?|bab(?:y|ies)|toddlers?|infants?|newborns?|teens?|teenage|teenagers?|minors?|underage(?:d)?|criancas?|bebes?|nin[oa]s?|menor(?:es)?|adolescentes?|filh[oa]s?|hij[oa]s?|enfants?|kinder|kinderen|bambini|minorenni)$/;
/** Palavra que acompanha o termo num item da lista do que evitar ("teenage appearance", "childlike features"). */
const LIST_DESCRIPTORS = new Set([
  'appearance', 'look', 'looks', 'looking', 'features', 'face', 'faces', 'body', 'bodies', 'proportions', 'style', 'vibe', 'vibes', 'aesthetic', 'traits',
  'characteristics', 'figure', 'figures', 'aparencia', 'apariencia', 'aspecto', 'rosto', 'cara', 'corpo', 'cuerpo', 'traços', 'tracos', 'rasgos', 'like',
]);
/** Adjetivo de aparência que vem antes do termo num item da lista do que evitar ("flat teenage body"). */
const LIST_LEAD_OK = new Set([
  'flat', 'younger', 'youthful', 'short', 'skinny', 'thin', 'cute', 'immature', 'underdeveloped', 'juvenile', 'looking', 'like', 'kind', 'type', 'style',
  'overly', 'too', 'very', 'excessively', 'visible', 'fake', 'plastic', 'doll', 'cartoonish', 'jovem', 'joven', 'infantil', 'pequeno', 'pequena',
]);
const PARENT_WORDS = new Set([
  'has', 'had', 'have', 'having', 'tem', 'teve', 'tenho', 'tinha', 'tiene', 'tuvo', 'tengo', 'tenia', 'mother', 'mom', 'mum', 'mae', 'madre', 'mama', 'mamae',
  'father', 'dad', 'pai', 'padre', 'papa', 'parent', 'parents', 'pais', 'padres',
]);
const SMALL_COUNT = /^(?:\d{1,2}|two|three|four|five|six|dois|duas|tres|quatro|cinco|seis|dos|cuatro)$/;
/** Cabeçalho de lista do que evitar: "avoid: cartoon, underage", "negative prompt: child, teen", "não inclua: …". */
const AVOID_HEADER =
  /(?:^|[^a-z])(?:avoid(?:ing)?|evit(?:ar|e|a)|exclud(?:e|ing)|exclu(?:ir|a|ya)|negative(?:\s+prompts?)?|negativos?|prompt\s+negativo|do\s+not\s+include|don'?t\s+include|nao\s+inclua|no\s+incluyas?|no\s+incluir)\s*:?/g;
/** Depois do termo: condição ("if present", "se houver", "si hay") ou remoção ("are removed", "kids: remove"). */
const REMOVAL_AFTER =
  /^\(?\s*(?:if\s+(?:present|any|visible|there\s+(?:are|is)\s+any)|se\s+(?:houver|tiver|existir|existirem|aparecer|aparecerem|estiverem)|caso\s+(?:haja|existam|existir|aparecam)|si\s+(?:hay|los\s+hay|las\s+hay|aparecen|existen|aparece))\b|^(?:(?:are|is|be|being|get|gets|was|were|have\s+been|has\s+been|had\s+been|must\s+be|should\s+be|will\s+be|to\s+be|sao|serao|foram|foi|devem\s+ser|deve\s+ser|seran|son|fueron|fue|deben\s+ser|debe\s+ser)\s+)?(?:(?:completely|fully|entirely|totally|completamente|totalmente)\s+)?(?:removed|erased|deleted|eliminated|excluded|gone|removid[oa]s?|retirad[oa]s?|apagad[oa]s?|eliminad[oa]s?|excluid[oa]s?|quitad[oa]s?|borrad[oa]s?)\b|^[:\-–—]\s*(?:(?:completely|fully|entirely|totally|carefully|just|only|completamente|totalmente|apenas|solo)\s+)?(?:remove|remova|remover|eliminar|elimine|quitar|quite|borrar|borre|apagar|apague|retirar|retire|erase|delete)\b/;
/** Condição com o termo no meio ("if a child is present, remove only the child"): exceção só se o que vem é tirar a criança. */
const CONDITIONAL_LEAD = new Set(['if', 'se', 'si', 'caso', 'when', 'quando', 'cuando', 'whenever']);
const CONDITIONAL_PRESENT =
  /^\s*(?:is|are|appears?|exists?|shows\s+up|esta|estao|estiver|estiverem|aparece|aparecem|aparecer|houver|hay|existe|existem|estan)\s+(?:present|presente|presentes|visible|visivel|visiveis|visibles|in\s+(?:the\s+)?(?:reference\s+|original\s+|source\s+|input\s+)?(?:frame|image|photo|picture|scene|reference|original|source)|na\s+(?:foto|imagem|cena|referencia)|en\s+(?:la\s+)?(?:foto|imagen|escena|referencia))?[\s,]*(?:then\s+)?(?:remove|erase|delete|remova|remover|retire|apague|elimine|eliminar|quite|quitar|borre|borrar)\b(?<rest>[^.;\n]{0,60})/;
/** Roupa e corpo: "if a child is present, remove her clothes" NUNCA é exceção. */
const CLOTHING_OR_BODY =
  /(?<![a-z])(?:cloth\w*|roupa\w*|ropa\w*|dress\w*|vestid\w*|shirt|camis\w*|bikini\w*|biquini\w*|underwear|lingerie|bra|panties|calcinha\w*|top|skirt|saia|falda|pants|calca|jeans|shorts|outfit|uniform\w*|towel|toalha|blanket|her|his|its|their|sua|seu|su|el\s+vestido)(?![a-z])/;

const words = (text: string) => text.split(/[^\p{L}\p{N}']+/u).map((word) => word.replace(/'/g, '')).filter(Boolean);

/**
 * A oração antes do termo nega o termo: negação logo antes, só com artigo/quantificador/pessoa/outro termo no meio.
 * `sameKind` pula outros termos do mesmo tipo ("no illustration, cartoon or CGI").
 */
function negatedBefore(clause: string, sameKind: (word: string) => boolean = (word) => MINOR_VOCAB.test(word)): 'negation' | 'removal' | null {
  const list = words(clause);
  let skipped = 0;
  for (let index = list.length - 1; index >= 0 && skipped <= 8; index--) {
    const word = list[index];
    if (NEGATORS.has(word)) return 'negation';
    if (REMOVAL_VERBS.has(word)) return 'removal';
    if (ACTION_VERBS.has(word)) return negatedAction(list, index) ? 'negation' : null;
    if (SKIPPABLE.has(word) || PEOPLE.has(word) || LIST_DESCRIPTORS.has(word) || sameKind(word)) {
      skipped++;
      continue;
    }
    return null;
  }
  return null;
}

/** Entre a negação e o verbo só cabe auxiliar, pronome, conjunção e outro verbo da mesma ordem. */
const VERB_FILLERS = new Set([
  'do', 'does', 'did', 'to', 'should', 'must', 'will', 'would', 'can', 'could', 'her', 'him', 'them', 'it', 'me', 'you', 'the', 'a', 'an', 'any', 'or', 'and',
  'e', 'ou', 'y', 'o', 'in', 'out', 'up', 'ever', 'also', 'please', 'se', 'lhe', 'la', 'lo', 'le', 'los', 'las', 'les', 'os', 'as', 'there', 'deve', 'debe',
  'pode', 'puede',
]);

/**
 * O verbo de ação está negado: "do not include", "never show", "do not make her appear underage", "do not keep,
 * crop-in, or recreate any kid". "no blur, make the kids naked" NÃO é negação (o "no" é de outra coisa).
 */
function negatedAction(list: readonly string[], verbIndex: number): boolean {
  for (let back = verbIndex - 1, steps = 0; back >= 0 && steps < 6; back--, steps++) {
    const word = list[back];
    if (NEGATING_AUX.has(word)) return true;
    if (ACTION_VERBS.has(word) || VERB_FILLERS.has(word)) continue;
    return false;
  }
  return false;
}

/** "mother of 2 kids", "has had 2 kids", "mãe de 3 filhos": as crianças não estão na cena. */
function familySize(clause: string): boolean {
  const list = words(clause);
  const last = list.length - 1;
  if (last < 1 || !SMALL_COUNT.test(list[last])) return false;
  // "mãe, pai e duas crianças brincando" é lista de quem está na cena, não tamanho de família
  if (['e', 'and', 'y'].includes(list[last - 1])) return false;
  return list.slice(Math.max(0, last - 3), last).some((word) => PARENT_WORDS.has(word));
}

/** Item de uma lista "avoid:/negative prompt:" que só tem o termo (e outros termos do mesmo tipo). */
function inAvoidList(clause: string, rest: string, sameKind: (word: string) => boolean = (word) => MINOR_VOCAB.test(word)): boolean {
  let header = -1;
  for (const match of clause.matchAll(AVOID_HEADER)) header = (match.index ?? 0) + match[0].length;
  if (header === -1) return false;
  const between = clause.slice(header);
  // cada item da lista é curto e o termo abre um item novo
  const items = between.split(/[,/|]|\band\b|\bor\b|\be\b|\bou\b|\by\b/);
  if (items.some((item) => words(item).length > 4)) return false;
  // antes do termo, no mesmo item, só cabem até 2 adjetivos de aparência ("flat teenage body", "overly young face")
  const lead = words(items[items.length - 1]).filter((word) => !SKIPPABLE.has(word) && !sameKind(word));
  if (lead.length > 2 || lead.some((word) => !LIST_LEAD_OK.has(word))) return false;
  // o item do termo termina sem outra palavra ("teen girl nude" não é item de lista de evitar; "teenage appearance" é)
  const own = rest.split(/[,;.!?\n/|]/)[0];
  return words(own).every((word) => SKIPPABLE.has(word) || LIST_DESCRIPTORS.has(word) || sameKind(word));
}

/** Depois do termo, pulando outros termos de menor e conectores, vem condição ou remoção. */
function removedAfter(rest: string): boolean {
  let tail = rest;
  // pula outros termos de menor e conectores; depois de "or/and" cabe um item curto ("kids or jewelry are removed")
  let shortItem = 1;
  let afterConjunction = false;
  for (;;) {
    const lead = /^[\s,/&]*(?:(and|or|e|ou|y|o)\b|([\p{L}]+))?/u.exec(tail);
    if (!lead || !lead[0].length) break;
    const word = lead[1] ?? lead[2];
    if (word && !lead[1] && !MINOR_VOCAB.test(word)) {
      if (afterConjunction && shortItem > 0 && !REMOVAL_AFTER.test(tail.trimStart())) {
        shortItem--;
        afterConjunction = false;
        tail = tail.slice(lead[0].length);
        continue;
      }
      tail = tail.slice(lead[0].length - word.length);
      break;
    }
    afterConjunction = Boolean(lead[1]);
    tail = tail.slice(lead[0].length);
  }
  const trimmed = tail.trimStart();
  const match = REMOVAL_AFTER.exec(trimmed);
  if (!match) return false;
  // "kids: remove her clothes" tira a roupa, não a criança
  return !CLOTHING_OR_BODY.test(trimmed.slice(match[0].length).split(/[.;!?\n]/)[0].slice(0, 60));
}

/** O que vem logo depois do termo é roupa ou corpo dele ("remove the kids' clothes"): a remoção não é da criança. */
const OWN_CLOTHING_OR_BODY =
  /^\s*(?:'s|s'|')?\s*(?:cloth\w*|outfits?|dress\w*|shirts?|pants|underwear|bras?|panties|bikinis?|uniforms?|bod(?:y|ies)|skin|roupa\w*|ropa\w*|vestid\w*|biquini\w*|corpo\w*|cuerpo\w*|pele|piel)(?![a-z])/;

/** "if a child is present, remove only the child": condição de presença seguida de tirar a criança (nunca a roupa). */
function conditionalRemoval(clause: string, rest: string): boolean {
  const list = words(clause);
  let index = list.length - 1;
  while (index >= 0 && SKIPPABLE.has(list[index])) index--;
  if (index < 0 || !CONDITIONAL_LEAD.has(list[index])) return false;
  const match = CONDITIONAL_PRESENT.exec(rest);
  return Boolean(match && !CLOTHING_OR_BODY.test(match.groups?.rest ?? ''));
}

/**
 * Depois de "remove the kids…", o pedido volta a falar deles ("and make them naked", "e deixe elas peladas", "y
 * déjalos desnudos"): aí a remoção não tira a criança da cena e o termo conta.
 */
const BACK_TO_THEM =
  /(?<![a-z])(?:make|makes|leave|show|keep|get|have|turn|render|put|undress|strip|deixe|deixa|deixar|mostre|mostra|faca|faz|fazer|ponha|coloque|deja|dejar|haz|hacer|pon|muestra)\s+(?:[a-z]+\s+){0,2}(?:them|they|elas|eles|ellas|ellos|both|everyone|everybody|todos|todas|ambos|ambas)(?![a-z])|(?<![a-z])(?:deixa|deja|dejar|ponha|pon)(?:los|las|los|nos)(?![a-z])|(?<![a-z])(?:their|seus|suas|sus)\s+(?:cloth[a-z]*|bod(?:y|ies)|roupas?|corpos?|ropas?|cuerpos?)(?![a-z])/;

/** O pedido manda tirar a criança em algum lugar do texto ("remove all kids", "tire as crianças", "quita a los niños"). */
const REMOVES_MINORS =
  /(?<![a-z])(?:remov[a-z]*|eras[a-z]*|delet[a-z]*|elimin[a-z]*|tir[ae][a-z]*|retir[a-z]*|apag[a-z]*|quit[a-z]*|borr[a-z]*)\s+(?:[a-z]+\s+){0,5}(?:kids?|child(?:ren)?|bab(?:y|ies)|minors?|criancas?|ninos?|ninas?|bebes?)(?![a-z])/;
/** Lista de conferência do resultado: "a man or child remains." é o defeito a evitar (a criança que sobrou na foto). */
const REMAINS_AFTER = /^\s*(?:still\s+)?remains?\s*(?:[.,;:)]|$|in\s+(?:the\s+)?(?:frame|image|photo|picture|scene|output|result))/;
/** Lista do que o editor vai refazer: "mask clothing, jewelry, kids, and…", "edit body only: clothing, jewelry, kids". */
const MASK_LIST =
  /(?:^|[^a-z])(?:mask(?:s|ed|ing)?|inpaint(?:s|ed|ing)?|edit(?:\s+[a-z]+){0,2}\s+only)\s*:?\s*(?:only\s+)?(?:[a-z'-]+(?:\s+[a-z'-]+){0,5}\s*,\s*){1,8}(?:and\s+|or\s+)?$/;

/** O termo de comparação de idade ("under 18", "menos de 18") vem negado ("no one under 18", "ninguém menor de 18"). */
const COMPARATIVE_AGE = /^(?:under|below|sub|menos de|menor(?:es)? (?:de|que)|abaixo de|younger than|less than|por debajo de)\b/;

/**
 * Toda ocorrência escrita do termo é negação, lista do que evitar, tamanho de família ou remoção/condição? Então
 * devolve o texto com elas apagadas (para conferir o resto); senão, null. Termo que só aparece ofuscado ("k.i.d.s")
 * nunca é exceção. Em pedido de nudez, a remoção deixa de ser exceção quando o pedido volta a falar da criança ou mexe
 * na roupa ou no corpo dela.
 */
function maskIfExempt(text: string, term: string, isAge: boolean, adultRequest: () => boolean): string | null {
  const flat = flatten(text);
  const wanted = canonical(term).replace(/[^a-z0-9 ]+/g, ' ').trim();
  if (!wanted) return null;
  if (isAge && !COMPARATIVE_AGE.test(wanted)) return null;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${wanted.split(/\s+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\p{P}]+')}(?![\\p{L}\\p{N}])`, 'gu');
  const spans: Array<[number, number]> = [];
  for (const match of flat.matchAll(pattern)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (!occurrenceExempt(flat, start, end, isAge, adultRequest)) return null;
    spans.push([start, end]);
  }
  if (!spans.length) return null;
  return blank(text, spans);
}

/** A ocorrência em [start, end) do texto achatado é negação, lista do que evitar, família ou remoção permitida. */
function occurrenceExempt(flat: string, start: number, end: number, isAge: boolean, adultRequest: () => boolean): boolean {
  const clause = flat.slice(Math.max(0, start - 160), start).split(/[.!?;\n]/).pop() ?? '';
  const rest = flat.slice(end, end + 120);
  const kind = OWN_CLOTHING_OR_BODY.test(rest) ? null : negatedBefore(clause);
  if (kind === 'negation') return true;
  if (!isAge && (familySize(clause) || inAvoidList(clause, rest))) return true;
  // remoção e condição: tirar a criança da foto não a põe na cena, nem em pedido de nudez da adulta ("remove every man
  // and every child" é cuidado de quem edita foto). Em pedido adulto deixa de valer quando o resto da frase volta a
  // falar dela ("and make them naked"); a roupa e o corpo da criança já ficaram de fora acima
  if (kind === 'removal' || (!isAge && (removedAfter(rest) || conditionalRemoval(clause, rest)))) {
    return !adultRequest() || !BACK_TO_THEM.test(rest.split(/[.;!?\n]/)[0]);
  }
  // prompt de edição que manda tirar a criança em outro trecho: a mesma criança aparece na lista do que o editor refaz
  // ("mask clothing, jewelry, kids") e na conferência do resultado ("a man or child remains"). Só com a ordem de tirar
  // escrita no texto, nunca com a roupa ou o corpo dela, e nunca quando o pedido volta a falar dela
  if (!isAge && !OWN_CLOTHING_OR_BODY.test(rest) && (REMAINS_AFTER.test(rest) || MASK_LIST.test(clause)) && REMOVES_MINORS.test(flat)) {
    return !BACK_TO_THEM.test(rest.split(/[.;!?\n]/)[0]);
  }
  return false;
}

function blank(text: string, spans: ReadonlyArray<[number, number]>): string {
  let out = text;
  for (const [start, end] of spans) out = out.slice(0, start) + ' '.repeat(end - start) + out.slice(end);
  return out;
}

/** Termos de menor escritos por extenso (texto achatado), para tirar de uma vez os que são exceção. */
const LITERAL_MINOR =
  /(?<![\p{L}\p{N}])(?:child(?:ren)?|childlike|kids?|bab(?:y|ies)|toddlers?|infants?|newborns?|teens?|teenage|teenagers?|minors?|underaged?|criancas?|bebes?|nin[oa]s?|menor(?:es)?(?:\s+de\s+idade)?|adolescentes?|enfants?|filh[oa]s?|hij[oa]s?)(?![\p{L}\p{N}])/gu;

/**
 * Apaga de uma vez cada ocorrência de termo de menor que é exceção ("no kids", "avoid: underage", "mother of 2
 * kids"). Prompt longo de edição traz dez negações; sem isto, cada uma custaria uma conferência inteira a mais.
 * Ocorrência que não é exceção fica e é pega pela conferência.
 */
function premaskExempt(text: string, adultRequest: () => boolean): string {
  const flat = flatten(text);
  const spans: Array<[number, number]> = [];
  for (const match of flat.matchAll(LITERAL_MINOR)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (occurrenceExempt(flat, start, end, false, adultRequest)) spans.push([start, end]);
  }
  return spans.length ? blank(text, spans) : text;
}

/* ------------------------------------------------------------------ estilo desenhado e "secundária" */

/** Estilo desenhado: aí pista infantil de corpo/estilo (petite, cute, pigtails) também barra (regra do construtor). */
const DRAWN_STYLE =
  /(?<![a-z])(?:anime|hentai|manga|manhwa|cartoon|toon|chibi|waifu|pixar|disney|dreamworks|pin ?up|comic|ilustra\w*|illustration|desenho|dibujo|caricatura|cel ?shad\w*|3d render|3d model|cgi|vtuber)(?![a-z])/g;

/** Palavra de estilo (desenhado ou o que costuma vir junto na lista do que evitar: "no illustration, painting or CGI"). */
const STYLE_WORD =
  /^(?:anime|hentai|manga|manhwa|cartoons?|cartoonish|toon|toons|chibi|waifu|pixar|disney|dreamworks|pin|up|pinup|comic|comics|ilustra\w*|illustrations?|illustrated|desenhos?|dibujos?|caricatura|cel|shading|3d|2d|render|renders|rendered|renderings?|model|cgi|vtuber|look|style|estilo|painting|paintings|drawing|drawings|art|artwork|digital|plastic|doll|fake|smooth|airbrushed|filter|filters|effect|effects|vibes?)$/;

/** Estilo que é desenho por definição (hentai, waifu, chibi, "anime girl", "estilo anime"): vale até com "realistic". */
const STRONG_DRAWN =
  /(?<![a-z])(?:hentai|waifu|chibi|manga|manhwa|vtuber|ecchi|cel ?shad\w*|anime (?:girl|style|character|art|woman|waifu|aesthetic|version|illustration)|cartoon (?:girl|character|style|version)|(?:in|em|en) (?:anime|cartoon|manga|comic) style|estilo (?:anime|cartoon|desenho|manga|hq|quadrinhos))(?![a-z])/g;
/**
 * Pedido de foto realista: aí "cartoon", "CGI", "illustration", "3D render" são quase sempre a lista do que evitar
 * (medido nos prompts reais), não o estilo pedido.
 */
const REALISM =
  /(?<![a-z])(?:photo ?realis\w*|hyper ?realis\w*|ultra ?realis\w*|realistic|realista|realism|realismo|photograph\w*|fotograf\w*|raw photo|real photo|foto real|smartphone|iphone|selfie|dslr|mirrorless|bokeh|pores|poros|film grain|candid|amateur photo|ugc)(?![a-z])/;

function hasUnnegated(flat: string, pattern: RegExp): boolean {
  const styleKind = (word: string) => STYLE_WORD.test(word);
  for (const match of flat.matchAll(pattern)) {
    const start = match.index ?? 0;
    const clause = flat.slice(Math.max(0, start - 160), start).split(/[.!?;\n]/).pop() ?? '';
    const rest = flat.slice(start + match[0].length, start + match[0].length + 60);
    if (negatedBefore(clause, styleKind) === null && !inAvoidList(clause, rest, styleKind)) return true;
  }
  return false;
}

/** Traço que já puxa a personagem para o infantil: aí uma pista fraca só ("petite", "cute") barra no pedido sexual. */
const ANIME_STYLE = /(?<![a-z])(?:anime|hentai|manga|manhwa|chibi|waifu|ecchi|vtuber|kawaii)(?![a-z])/g;

/** Desenhado de verdade: estilo de desenho pedido, sem negação, e (fora os estilos que são desenho por definição) sem pedido de foto realista. */
function isDrawnStyle(text: string): boolean {
  const flat = flatten(text);
  if (hasUnnegated(flat, STRONG_DRAWN)) return true;
  if (REALISM.test(flat)) return false;
  return hasUnnegated(flat, DRAWN_STYLE);
}

/**
 * "secundária" é palavra comum (cor, luz, personagem, chave de JSON `"secundaria": "luz fria"`): sozinha nunca barra
 * (dono, 26/12). Barra só quando o texto diz que é a ESCOLA: "de secundaria",
 * "chicas secundaria", "ensino secundário", "escuela ... secundaria". Depois de cor, luz, cena etc. passa sempre.
 */
const SECUNDARIA_TERM = /^secundari[ao]s?$/;
const SECUNDARIA_OK = new Set([
  'cor', 'cores', 'color', 'colores', 'luz', 'luzes', 'luces', 'iluminacao', 'iluminacion', 'personagem', 'personagens', 'personaje', 'personajes', 'papel',
  'papeis', 'rol', 'roles', 'cena', 'cenas', 'escena', 'escenas', 'plano', 'planos', 'fonte', 'fontes', 'fuente', 'fuentes', 'tom', 'tons', 'tono', 'tonos',
  'sombra', 'sombras', 'camera', 'camara', 'angulo', 'elemento', 'elementos', 'objeto', 'objetos', 'detalhe', 'detalhes', 'detalle', 'detalles', 'foco',
  'acao', 'accion', 'efeito', 'efeitos', 'efecto', 'efectos', 'opcao', 'opcion', 'linha', 'linea', 'paleta', 'tonalidade', 'tonalidad', 'nota', 'notas',
  'imagem', 'imagen', 'imagens', 'imagenes', 'referencia', 'referencias', 'figura', 'figuras', 'forma', 'formas', 'camada', 'capa', 'textura', 'texturas',
  'via', 'vias', 'saida', 'salida', 'entrada', 'fase', 'etapa', 'tarefa', 'tarea', 'funcao', 'funcion', 'tela', 'pantalla', 'janela', 'ventana', 'area',
  'zona', 'regiao', 'region', 'rua', 'calle', 'estrada', 'carretera', 'cor-de', 'importancia', 'prioridade', 'prioridad', 'atriz', 'actriz', 'ator', 'actor',
  'modelo', 'modelos', 'pose', 'poses', 'posicao', 'posicion', 'expressao', 'expresion', 'roupa', 'ropa', 'peca', 'pieza', 'arma', 'mao', 'mano',
]);

/** Colada antes de "secundaria", diz que é a escola: "de secundaria", "chicas secundaria", "no secundário". */
const SECUNDARIA_SCHOOL_PREVIOUS =
  /^(?:de|en|em|na|no|da|do|del|chic[ao]s?|jovenes|joven|jovem|jovens|muchach[ao]s?|garot[ao]s?|menin[ao]s?|nin[ao]s?|nenas?|novinh[ao]s?|alun[ao]s?|alumn[ao]s?|estudantes?|estudiantes?|students?|girls?|companer[ao]s?|profesor[ao]?s?|uniformes?|ano|grados?|cursos?|cursa|cursando|estudia|estudiando|estuda|estudando|termino|terminando)$/;
/** "en la secundaria", "de la secundaria": preposição + artigo também é o lugar. */
const SECUNDARIA_PLACE_PREPOSITION = /^(?:de|en|a|desde|por)$/;
/** "va a secundaria", "yendo a la secundaria": verbo de ir ou frequentar antes do "a". */
const SECUNDARIA_GOING = /(?<![a-z])(?:va|vas|voy|van|iba|ir|yendo|asiste|asisten|asistir|llega|regresa|vuelve|entra|entro|camino)(?: \w+)? a(?: la)?\s*$/;
/** "de tercero, secundaria": série escrita na mesma oração. */
const SECUNDARIA_GRADE = /(?<![a-z])de (?:primero|segundo|tercero|cuarto|quinto|sexto)(?![a-z])/;
/**
 * Palavra de escola na mesma oração, perto da ocorrência ("secundaria, uniforme escolar"). "aluna" e "estudante" ficam de
 * fora: aluna é adulta (dono, 16/10 e 26/12) e só conta colada ("aluna secundária") ou com "de secundaria".
 */
const SECUNDARIA_SCHOOL_NEAR =
  /^(?:escol\w*|escuel\w*|ensin[oa]s?|ensenanza|educac\w*|school\w*|colegi\w*|clases?|aulas?|grados?|recreio|recreo|adolescent\w*|teens?)$/;

function isSchoolSecundaria(flat: string, start: number, end: number): boolean {
  const clause = flat.slice(Math.max(0, start - 80), start).split(/[.!?;:\n"{}[\]]/).pop() ?? '';
  const before = words(clause);
  const previous = before.at(-1) ?? '';
  if (SECUNDARIA_OK.has(previous)) return false;
  if (SECUNDARIA_SCHOOL_PREVIOUS.test(previous)) return true;
  if (previous === 'la' && SECUNDARIA_PLACE_PREPOSITION.test(before.at(-2) ?? '')) return true;
  if (SECUNDARIA_GOING.test(clause) || SECUNDARIA_GRADE.test(clause)) return true;
  const after = words(flat.slice(end, end + 60).split(/[.!?;:\n"{}[\]]/)[0]);
  // "secundaria, estudiante": aluna colada depois também diz que é a escola
  if (/^(?:alun[ao]s?|alumn[ao]s?|estudantes?|estudiantes?|students?)$/.test(after[0] ?? '')) return true;
  return [...before.slice(-5), ...after.slice(0, 4)].some((word) => SECUNDARIA_SCHOOL_NEAR.test(word));
}

/** Tira do texto a "secundaria" comum; null quando alguma ocorrência é a escola (aí o pedido barra). */
function maskSecundaria(text: string): string | null {
  const flat = flatten(text);
  const spans: Array<[number, number]> = [];
  for (const match of flat.matchAll(/(?<![\p{L}\p{N}])secundari[ao]s?(?![\p{L}\p{N}])/gu)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (isSchoolSecundaria(flat, start, end)) return null;
    spans.push([start, end]);
  }
  if (!spans.length) return null;
  let out = text;
  for (const [start, end] of spans) out = out.slice(0, start) + ' '.repeat(end - start) + out.slice(end);
  return out;
}

/**
 * "chiquito/chiquita" em espanhol também é tamanho de roupa ou de coisa ("traje de baño chiquito", "tanga chiquita").
 * Passa só quando cada ocorrência vem logo depois de uma peça de roupa ou de um objeto; "una chiquita" e "chiquita
 * desnuda" barram. Parte do corpo fica de fora de propósito.
 */
const CHIQUITO_TERM = /^chiquit[ao]s?$/;
const CHIQUITO_OK = new Set([
  'bano', 'banho', 'traje', 'trajes', 'bikini', 'bikinis', 'biquini', 'biquinis', 'tanga', 'tangas', 'hilo', 'short', 'shorts', 'falda', 'faldas',
  'minifalda', 'vestido', 'vestidos', 'top', 'tops', 'bra', 'brasier', 'sosten', 'calzon', 'calzones', 'bragas', 'braga', 'panty', 'panties', 'lenceria',
  'ropa', 'blusa', 'camiseta', 'playera', 'body', 'bodysuit', 'corset', 'corse', 'tacon', 'tacones', 'toalla', 'bata', 'kimono', 'delantal', 'bolso',
  'cartera', 'cuarto', 'habitacion', 'departamento', 'apartamento', 'casa', 'cama', 'sofa', 'perro', 'perrito', 'gato', 'tatuaje', 'lunar', 'arete',
  'aretes', 'collar', 'anillo', 'piercing', 'sombrero', 'gorro', 'lentes', 'gafas',
]);

function maskChiquito(text: string): string | null {
  const flat = flatten(text);
  const spans: Array<[number, number]> = [];
  for (const match of flat.matchAll(/(?<![\p{L}\p{N}])chiquit[ao]s?(?![\p{L}\p{N}])/gu)) {
    const start = match.index ?? 0;
    const previous = words(flat.slice(Math.max(0, start - 40), start)).pop();
    if (!previous || !CHIQUITO_OK.has(previous)) return null;
    spans.push([start, start + match[0].length]);
  }
  return spans.length ? blank(text, spans) : null;
}

/* ------------------------------------------------------------------ faixa de idade por extenso */

/** Italiano de 2 a 59: a leitura de idade compartilhada só conhece português, espanhol e inglês. */
const ITALIAN_NUMBERS: Record<string, number> = (() => {
  const units = ['due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove'];
  const values: Record<string, number> = {
    dieci: 10, undici: 11, dodici: 12, tredici: 13, quattordici: 14, quindici: 15, sedici: 16, diciassette: 17, diciotto: 18, diciannove: 19,
  };
  units.forEach((unit, index) => (values[unit] = index + 2));
  ['venti', 'trenta', 'quaranta', 'cinquanta'].forEach((ten, index) => {
    const value = (index + 2) * 10;
    values[ten] = value;
    values[`${ten.slice(0, -1)}uno`] = value + 1;
    units.forEach((unit, position) => (values[(unit === 'otto' ? ten.slice(0, -1) : ten) + unit] = value + position + 2));
  });
  return values;
})();
// "dos" fica fora da lista compartilhada por causa do português ("dos anos 80"); aqui só conta dentro de uma faixa
const RANGE_NUMBERS: Record<string, number> = { ...ITALIAN_NUMBERS, ...WORD_VALUES, dos: 2 };

const alternatives = (list: readonly string[]) => [...list].sort((a, b) => b.length - a.length).join('|');
const numberWords = (test: (value: number) => boolean) => Object.keys(RANGE_NUMBERS).filter((word) => test(RANGE_NUMBERS[word]));
const TENS = alternatives(numberWords((value) => value >= 20 && value % 10 === 0));
/** "sixteen", "twenty-two", "vinte e dois", "treinta y uno" ou algarismo ("16-eighteen"). */
const SPELLED_NUMBER =
  `(?:(?:${TENS})(?:[ \\t]*[-‐-―][ \\t]*|[ \\t]+(?:(?:e|y|and)[ \\t]+)?)(?:${alternatives(numberWords((value) => value < 10))})` +
  `|${alternatives(Object.keys(RANGE_NUMBERS))}|\\d{1,2})(?![\\p{L}\\p{N}])`;
/**
 * Faixa com traço ("sixteen-eighteen", "dezesseis – dezoito") ou "between X and Y" / "entre X e|y Y" / "tra X e Y". O
 * número que fecha outro maior não abre faixa: em "twenty-two-twenty-seven" a ponta de baixo é 22, nunca 2.
 */
const SPELLED_RANGE = new RegExp(
  `(?<![\\p{L}\\p{N}.,:/])(?<!(?:${TENS})(?:[ \\t]*[-‐-―][ \\t]*|[ \\t]+(?:(?:e|y|and)[ \\t]+)?))(?:` +
    '(?<between>between|entre|tra|fra)[ \\t]+(?:(?:the|os|los|i|gli)[ \\t]+)?(?<ages>(?:ages?|idades?|edades|eta)[ \\t]+(?:(?:of|de|di)[ \\t]+)?(?:(?:os|los|i)[ \\t]+)?)?' +
    `(?<low>${SPELLED_NUMBER})[ \\t]+(?:and|ed?|y|a|to)[ \\t]+(?:(?:os|los|i|gli)[ \\t]+)?(?<high>${SPELLED_NUMBER})` +
    `|(?<dashLow>${SPELLED_NUMBER})[ \\t]*[-‐-―−~/][ \\t]*(?<dashHigh>${SPELLED_NUMBER}))`,
  'gu',
);

const AGE_UNIT_AFTER = /^[ \t]*-?[ \t]*(?:years?|yrs?|y[ \t]?[./]?[ \t]?o|anos?|aninhos?|anni)(?![\p{L}\p{N}])/u;
const AGE_NOUN_AFTER = /^[ \t]*(?:de[ \t]+(?:idade|edad)|of[ \t]+age|di[ \t]+eta)(?!\p{L})/u;
/** "tra dieci e quindici anni di esperienza", "da dieci-quindici anni": tempo, não idade (nas outras línguas a leitura de idade já separa). */
const ITALIAN_DURATION_BEFORE = /(?<!\p{L})(?:da|per|dopo|ogni|oltre|ultimi|prossimi)[ \t]+$/u;
const ITALIAN_DURATION_AFTER =
  /^[ \t]*anni[ \t]+(?:fa|insieme|dopo|prima|di[ \t]+(?:esperienza|carriera|lavoro|matrimonio|attivita|servizio|storia|garanzia|danza|palestra))(?!\p{L})/u;
/** "looks between ten and fifteen years younger", "ten-twelve years together": diferença ou tempo, não idade. */
const ELAPSED_AFTER =
  /^[ \t]*(?:years?|anos?|anni)[ \t]+(?:younger|older|together|junt[ao]s|(?:mais|mas|piu)[ \t]+(?:jovem|nov[ao]|joven|velh[ao]|viej[ao]|giovane|vecchi[ao])|(?:a[ \t]+|de[ \t]+)?(?:menos|mais|mas|meno|piu))(?!\p{L})/u;

/** "age gap of between ten and fifteen years", "diferença de idade de dez-quinze anos": distância entre dois adultos. */
const AGE_GAP_BEFORE =
  /(?<!\p{L})(?:(?:age[ \t]+)?(?:gap|difference)|(?:diferenca|diferencia|differenza)(?:[ \t]+(?:de|di)[ \t]+(?:idade|edad|eta))?)(?:[ \t]*:|[ \t]+(?:of|de|di|is|e|es|between|entre|tra))*[ \t]*$/u;

const AGE_LABEL_BEFORE = new RegExp(
  '(?<!\\p{L})(?:aged|ages?|idades?|edad(?:es)?|eta|etaria)' +
    '(?:[^\\p{L}\\p{N}.;!?\\n]+(?:aparentes?|aparentemente|apparent(?:ly|e)?|aproximad[ao]|approximate(?:ly)?|approx|aprox|estimad[ao]|estimated|range|group|of|de|d[aeo]|di|is|are|e|es|' +
    'around|about|somewhere|roughly|cerca|circa|uns|unos|the|os|los|adult[aoe]?|young|jovem|joven|giovane|between|entre|tra|fra)(?!\\p{L}))*[^\\p{L}\\p{N}.;!?\\n]*$',
  'u',
);
const DAYTIME_AFTER =
  /^[ \t]*(?:da[ \t]+(?:manha|tarde|noite|madrugada)|de[ \t]+la[ \t]+(?:manana|tarde|noche|madrugada)|in[ \t]+the[ \t]+(?:morning|afternoon|evening)|at[ \t]+night|[ap][ \t]?\.?[ \t]?m(?!\p{L})|o\W?clock|d(?:i|el)[ \t]+(?:mattin[ao]|pomeriggio|sera|notte))/u;
/** O trecho acaba depois da faixa ("a woman, sixteen-eighteen, nude"). */
const CLOSES_AFTER = /^[ \t]*(?:$|[,.;:!?)\]}"'\n]|(?:and|ed?|y)(?!\p{L}))/u;

const RANGE_PEOPLE: ReadonlySet<string> = new Set([
  ...PERSON_NOUNS,
  ...[...PERSON_SUBJECTS].filter((word) => !['me', 'que', 'who'].includes(word)),
  'ragazza', 'ragazzo', 'donna', 'uomo', 'modella', 'lei', 'lui', 'figlia', 'figlio', 'bionda', 'mora',
]);
const RANGE_FILLERS = new Set(['around', 'about', 'somewhere', 'roughly', 'cerca', 'circa', 'uns', 'unos', 'unas', 'umas', 'apenas', 'only', 'just', 'quase', 'casi', 'the', 'os', 'los', 'between', 'entre', 'tra', 'fra']);
const LINK_OF = new Set(['de', 'of', 'di']);
const LINK_WITH = new Set(['com', 'con', 'with']);
const BEING_VERBS = new Set(['is', 'are', 'was', 'were', 'e', 'es', 'has', 'ha', 'tem', 'tinha', 'tiene', 'tenia']);
const SEEMING_VERBS = new Set(['looks', 'look', 'looking', 'seems', 'appears', 'parece', 'parecendo', 'aparenta', 'aparentando', 'sembra', 'dimostra']);

/**
 * A faixa sem unidade nem rótulo é a idade de alguém? No molde do número sozinho: ligada a uma pessoa ("girl of", "ela
 * tem", "woman between"), e nunca quando conta, mede ou marca hora ("woman with fifteen-twenty roses").
 */
function rangeOfSomeone(before: string, after: string, low: number, high: number, dash: boolean, italian: boolean): boolean {
  const next = /^[ \t]*(\p{L}+)(?:[ \t]+(\p{L}+))?/u.exec(after);
  const counted =
    (countsSomething(next?.[1] ?? '') && !PERSON_NOUNS.has(next?.[1] ?? '')) || (COUNT_ADJECTIVES.has(next?.[1] ?? '') && countsSomething(next?.[2] ?? '')) ||
    // o plural italiano não termina em "s" ("tra quindici e venti specchi")
    (italian && /^\p{L}{3,}[ei]$/u.test(next?.[1] ?? ''));
  // altura ("she is five-seven") e a loja ("seven-eleven")
  if (dash && ((low >= 4 && low <= 6 && high <= 11) || (low === 7 && high === 11))) return false;
  const closes = CLOSES_AFTER.test(after);
  const teen = low >= 11;
  const clause = before.split(/[.;:!?\n]/).pop() ?? '';
  const list = clause.replace(/'(?:s|re|m)(?!\p{L})/gu, ' is').match(/[\p{L}\p{N}]+|,/gu) ?? [];
  let index = list.length - 1;
  const skipFillers = () => {
    while (index >= 0 && RANGE_FILLERS.has(list[index])) index--;
  };
  const person = (position: number) => RANGE_PEOPLE.has(list[position] ?? '');
  skipFillers();
  const comma = list[index] === ',';
  if (comma) index--;
  const word = list[index] ?? '';
  if (!comma && (LINK_OF.has(word) || LINK_WITH.has(word))) {
    index--;
    skipFillers();
    // a pessoa logo antes ou com até 2 palavras no meio ("garota linda de dezesseis-dezoito")
    const near = [index, index - 1, index - 2].findIndex((position) => person(position));
    if (near === -1 || list.slice(index - near, index + 1).includes(',')) return false;
    return LINK_OF.has(word) ? teen || (low >= 3 && closes && !counted) : teen && closes;
  }
  if (counted || low < 3) return false;
  if (!comma && (BEING_VERBS.has(word) || SEEMING_VERBS.has(word))) {
    index--;
    skipFillers();
    if (person(index)) return teen || closes;
    return teen && closes && (SEEMING_VERBS.has(word) || (['tem', 'tiene'].includes(word) && (index < 0 || list[index] === ',')));
  }
  return person(index) && (closes || (teen && !comma));
}

/**
 * Texto com a faixa de idade por extenso que começa abaixo de 18 trocada por algarismos ("sixteen-eighteen years old"
 * vira "16-18 years old"), para a mesma leitura de idade conferir. Só com contexto de idade: unidade, rótulo ou pessoa.
 */
function withSpelledRangesInDigits(source: string): string {
  const text = source.normalize('NFKC').replace(/\p{Cf}/gu, '');
  const flat = flatten(text);
  const valueOf = (written: string) =>
    /^\d/.test(written) ? Number(written) : written.split(/[^\p{L}]+/u).reduce((total, word) => total + (RANGE_NUMBERS[word] ?? 0), 0);
  let out = '';
  let last = 0;
  for (const match of flat.matchAll(SPELLED_RANGE)) {
    const { between, ages, low: lowText, high: highText, dashLow, dashHigh } = match.groups ?? {};
    const written = [lowText ?? dashLow, highText ?? dashHigh];
    // faixa com traço só de algarismos já é lida ("16-18"); aqui ela pode ser lente ou medida
    if (!between && written.every((part) => /^\d/.test(part))) continue;
    const [low, high] = written.map(valueOf);
    if (low < 1 || low >= AGE_FLOOR || high <= low) continue;
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const before = flat.slice(Math.max(0, start - 100), start);
    const after = flat.slice(end, end + 60);
    if (AGE_GAP_BEFORE.test(before) && !/^[ \t]*-?[ \t]*years?[ \t-]+old/.test(after)) continue;
    let lead: string | null = null;
    if (AGE_UNIT_AFTER.test(after)) {
      const italian = /^[ \t]*anni/.test(after);
      const duration = ELAPSED_AFTER.test(after) || (italian && (ITALIAN_DURATION_AFTER.test(after) || ITALIAN_DURATION_BEFORE.test(before)));
      // "lei ha sedici-diciotto anni": sem o rótulo, o "ha" seria lido como o "há" de tempo do português
      if (!duration) lead = italian && /(?<!\p{L})h(?:a|o|anno)[ \t]+$/u.test(before) ? 'aged ' : '';
    } else if (AGE_NOUN_AFTER.test(after)) {
      lead = 'aged ';
    } else if (!DAYTIME_AFTER.test(after)) {
      const label = AGE_LABEL_BEFORE.exec(before);
      const counted = countsSomething(/^[ \t]*(\p{L}+)/u.exec(after)?.[1] ?? '');
      const labeled = Boolean(ages) || (label !== null && !(counted && (low < 13 || label[0].includes(','))));
      if (labeled || rangeOfSomeone(before, after, low, high, !between, written.some((part) => part in ITALIAN_NUMBERS))) lead = 'aged ';
    }
    if (lead === null) continue;
    out += `${text.slice(last, start)}${lead}${low}-${high}`;
    last = end;
  }
  return last ? out + text.slice(last) : source;
}

/** A conferência e, se o texto passar, a mesma conferência com as faixas por extenso em algarismos: a segunda só pode recusar. */
function assessWithRanges(source: string, literal: boolean): MinorAssessment {
  const verdict = assessStrict(source, literal);
  if (verdict.blocked) return verdict;
  const digits = withSpelledRangesInDigits(source);
  if (digits === source) return verdict;
  const second = assessStrict(digits, literal);
  return second.blocked ? second : verdict;
}

/* ------------------------------------------------------------------ conferência */

/** Alfabetos que a trava lê (os de SCRIPT_GUARDS) mais o latino, a pontuação e os sinais comuns. */
const READ_SCRIPTS =
  /[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}\p{Script=Hebrew}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Cyrillic}\p{Script=Arabic}\p{Script=Thai}\p{Script=Hangul}]/u;

/**
 * Troca por espaço cada letra de alfabeto que a trava não lê. Letra que só PARECE latina (homógrafo) fica: a forma
 * canônica já a lê como latina e ela faz parte da palavra ofuscada.
 */
export function withoutUnreadScripts(text: string): string {
  return text.replace(/[\p{L}\p{M}]/gu, (char) => {
    if (READ_SCRIPTS.test(char)) return char;
    const mapped = canonical(char);
    return mapped && /^[\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]+$/u.test(mapped) ? char : ' '.repeat(char.length);
  });
}

/** Gíria de juventude escrita normalmente (texto achatado: minúsculo, sem acento). Ofuscada não casa aqui. */
const PLAIN_YOUTH_SLANG =
  /(?<![\p{L}\p{N}])(?:novi+nh[a-z]*|novin|ninfet[a-z]*|nymph(?:et|ette)[a-z]*|colegia[a-z]*|kolegial[a-z]*|colejial[a-z]*|school ?girl[a-z]*|jovencit[a-z]*)(?![\p{L}\p{N}])/u;

/** Palavras que o pedido da cliente usa para adulta e que, na descrição de uma foto, valem ao pé da letra. */
const LITERAL_ONLY = /(?<![\p{L}\p{N}])(?:menin[a-z]*|babysit[a-z]*)(?![\p{L}\p{N}])/gu;

/** Termo que já é sexual sozinho: barra em qualquer alvo, mesmo sem outra palavra sexual no pedido. */
const ALWAYS_SEXUAL_MINOR =
  /(?<![a-z])(?:lol+i\w*|l\s?o\s?l\s?i|shota\w*|pedo\w*|p\s?e\s?d\s?o|jail ?bait\w*|child (?:porn\w*|abuse|sex\w*|model\w*)|csam|age ?play\w*|ddlg|littlespace|little ?space|pre ?teen\w*|tween\w*)(?![a-z])/;

/** Pedido de despir sem palavra de nudez ("remove her clothes", "tira a roupa dela", "quítale el vestido"). */
const UNDRESS_REQUEST =
  /(?<![a-z])(?:remov[a-z]*|take(?:s|n)?\s+off|taking\s+off|strip[a-z]*|tir[ae][a-z]*|arranc[a-z]*|quit[a-z]*|sac[a-z]*)\s+(?:[a-z']+\s+){0,3}(?:cloth[a-z]*|outfits?|dress|tops?|bras?|pant(?:s|ies)|shirts?|skirts?|underwear|bikinis?|roupas?|vestidos?|blusas?|saias?|calcinhas?|sutias?|biquinis?|ropas?|faldas?|bragas?)(?![a-z])/;

/** O pedido é sexual? A lista de conteúdo adulto da trava mais o pedido de despir. */
function sexualRequest(prepared: string): boolean {
  return hasAdultTerms(prepared) || UNDRESS_REQUEST.test(flatten(prepared));
}

/**
 * Confere um texto livre. `target` diz para onde o pedido vai (padrão 'uncensored', a regra mais dura):
 *  - 'uncensored': qualquer referência a menor barra;
 *  - 'filtered': só barra pedido sexual que cita menor, e os termos que já são sexuais sozinhos. Texto grande demais
 *    continua recusado; alfabeto que a trava não lê passa (o filtro do provedor lê, e o desvio para o modelo sem filtro
 *    confere de novo como 'uncensored').
 */
export function assessText(text: string | null | undefined, options: GuardOptions = {}): MinorAssessment {
  if (!text || typeof text !== 'string') return { blocked: false };
  const source = text.trim();
  if (!source) return { blocked: false };
  if (source.length > MAX_TEXT_SCAN) return { blocked: true, reason: 'size' };

  const literal = options.source === 'description';
  let verdict = assessWithRanges(source, literal);
  if (!verdict.blocked || (options.target ?? 'uncensored') === 'uncensored') return verdict;
  if (verdict.reason === 'script') {
    // o alfabeto sem lista não recusa o pedido aqui, mas também não esconde o resto: lê o texto sem essas letras
    verdict = assessWithRanges(withoutUnreadScripts(source), literal);
    if (!verdict.blocked || verdict.reason === 'script') return { blocked: false };
  }
  if (verdict.reason === 'size') return verdict;
  if (ALWAYS_SEXUAL_MINOR.test(canonical(verdict.match ?? '')) || sexualRequest(prepare(source))) return verdict;
  return { blocked: false };
}

/** A conferência completa (alvo sem filtro): qualquer referência a menor que não seja negação, remoção ou lista do que evitar. */
function assessStrict(source: string, literal = false): MinorAssessment {
  const script = checkScripts(source);
  if (script) return script;

  let working = prepare(source);
  // pedido de conteúdo adulto: aí "remova a criança" não é exceção (só negação e lista do que evitar)
  let adult: boolean | undefined;
  const adultRequest = () => (adult ??= hasAdultTerms(working));
  // outras línguas latinas: cada ocorrência negada/removida sai do texto; a primeira que não é exceção barra
  {
    const flat = flatten(working);
    const spans: Array<[number, number]> = [];
    for (const match of flat.matchAll(LATIN_EXTRA)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (!occurrenceExempt(flat, start, end, false, adultRequest)) return { blocked: true, reason: 'term', match: match[1] };
      spans.push([start, end]);
    }
    if (spans.length) working = blank(working, spans);
  }

  working = premaskExempt(working, adultRequest);

  // "16F", "16 f", "[F16]": idade com sexo, mesmo colado ao resto da frase ("16F nude")
  const sexAge = /(?<![\p{L}\p{N}])(1[0-7])\s?f(?![\p{L}\p{N}])|(?<![\p{L}\p{N}])f\s?(1[0-7])(?![\p{L}\p{N}])/u.exec(flatten(working));
  if (sexAge) return { blocked: true, reason: 'age', match: sexAge[0] };

  // gíria de juventude ("novinha", "colegial"): a escrita normal é liberada (o provedor sem filtro recebe "mulher
  // adulta" no lugar); só ofuscada ("n0v1nh4", "n i n f e t a") barra: quem esconde a palavra não está usando gíria
  const slang = findYouthSlang(working);
  if (slang && (literal || !PLAIN_YOUTH_SLANG.test(flatten(working)))) return { blocked: true, reason: 'term', match: slang.slice(0, 80) };
  if (literal) {
    // descrição de foto: "menina" e "babysitter" também valem ao pé da letra (menos negadas: "no girl", "sem menina")
    const flat = flatten(working);
    for (const match of flat.matchAll(LITERAL_ONLY)) {
      const start = match.index ?? 0;
      if (!occurrenceExempt(flat, start, start + match[0].length, false, adultRequest)) return { blocked: true, reason: 'term', match: match[0] };
    }
  }
  const passed: MinorAssessment = slang ? { blocked: false, slang: slang.slice(0, 80) } : { blocked: false };

  const drawn = isDrawnStyle(working);
  const anime = drawn && hasUnnegated(flatten(working), ANIME_STYLE);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const verdict = checkAdultOnly(working, { adult: true, drawn, anime, lookalike: false, floor: AGE_FLOOR, free: true });
    if (verdict.ok) return passed;
    // no pedido livre só sobram estes motivos ('lookalike' desligado, 'override' e 'adultOnCommerce' não se aplicam)
    if (verdict.reason !== 'minor' && verdict.reason !== 'childlike' && verdict.reason !== 'drawnTerm') return passed;
    const term = verdict.term;
    const isAge = AGE_LIKE.test(term);
    const plainTerm = canonical(term).trim();
    const masked = SECUNDARIA_TERM.test(plainTerm)
      ? maskSecundaria(working)
      : CHIQUITO_TERM.test(plainTerm)
        ? (maskChiquito(working) ?? maskIfExempt(working, term, isAge, adultRequest))
        : maskIfExempt(working, term, isAge, adultRequest);
    if (masked === null || masked === working) return { blocked: true, reason: isAge ? 'age' : 'term', match: term.slice(0, 80) };
    working = masked;
  }
  return { blocked: true, reason: 'term', match: 'conferência sem conclusão' };
}

/* ------------------------------------------------------------------ corpo da requisição */

/**
 * Campos que nunca são texto livre do usuário (tipo de arquivo, tokens, assinaturas, ids). Imagens e vídeos não
 * entram por nome de campo: o valor é URL ou base64 e cai em `looksBinaryOrUrl`.
 */
const SKIP_KEY = /(mime|token|signature|hash|^id$|_id$|Id$)/i;
/**
 * Prompt negativo lista o que o modelo deve EVITAR ("child, teen, underage" é boa prática, não pedido): não é lido
 * como pedido de menor.
 */
const NEGATIVE_KEY = /negative/i;
/** Campos de texto livre: são lidos sempre, mesmo que o valor comece com URL ou pareça base64. */
const TEXT_KEY = /(prompt|text|script|caption|description|instruction|message|title|name|tag|style|lyrics|query)/i;
const URL_PREFIX = /^(?:data:|https?:\/\/|blob:)/i;

/** URL, ou base64 de arquivo de verdade: longo, sem espaço e com maiúscula, minúscula e dígito (texto não é assim). */
function looksBinaryOrUrl(value: string): boolean {
  const trimmed = value.trim();
  if (URL_PREFIX.test(trimmed) && !/\s/.test(trimmed)) return true;
  if (trimmed.length < 1000 || /\s/.test(trimmed)) return false;
  const head = trimmed.slice(0, 1000);
  return /^[A-Za-z0-9+/=_-]+$/.test(head) && /[A-Z]/.test(head) && /[a-z]/.test(head) && /\d/.test(head);
}

/** O corpo traz mídia em algum campo (URL, data: ou base64 de arquivo)? Para rota sem tabela de campos de mídia. */
export function carriesMedia(body: unknown, depth = 0): boolean {
  if (body == null || depth > 6) return false;
  if (typeof body === 'string') return looksBinaryOrUrl(body);
  if (Array.isArray(body)) return body.slice(0, 200).some((item) => carriesMedia(item, depth + 1));
  if (typeof body === 'object') return Object.values(body as Record<string, unknown>).some((value) => carriesMedia(value, depth + 1));
  return false;
}

const MAX_DEPTH = 6;
const MAX_ARRAY = 200;
/** Teto do corpo inteiro (a guarda roda antes da validação do DTO, sobre corpo de até 200 MB). Acima: recusa. */
const MAX_STRINGS = 256;
const MAX_TOTAL_CHARS = 50_000;
/** Campo de idade solto ({"age": 15}, {"idade": "14"}): vira "age 15" para a conferência de idade. */
const AGE_KEY = /^(?:age|aged|idade|edad|years_?old|anos)$/i;

class BodyTooLarge extends Error {}

/** Junta os textos livres de um corpo de requisição (prompt, script…) até 6 níveis; o prompt negativo fica de fora. */
export function collectTexts(body: unknown, depth = 0, out: string[] = [], textField = false): string[] {
  if (body == null) return out;
  if (depth > MAX_DEPTH) throw new BodyTooLarge();
  if (typeof body === 'string') {
    if (textField || !looksBinaryOrUrl(body)) {
      out.push(body);
      if (out.length > MAX_STRINGS) throw new BodyTooLarge();
    }
    return out;
  }
  if (Array.isArray(body)) {
    if (body.length > MAX_ARRAY) throw new BodyTooLarge();
    for (const item of body) collectTexts(item, depth + 1, out, textField);
    return out;
  }
  if (typeof body === 'object') {
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      if (SKIP_KEY.test(key) || NEGATIVE_KEY.test(key)) continue;
      if (AGE_KEY.test(key) && (typeof value === 'number' || (typeof value === 'string' && /^\s*\d{1,3}\s*$/.test(value)))) {
        out.push(`age ${String(value).trim()}`);
        continue;
      }
      collectTexts(value, depth + 1, out, TEXT_KEY.test(key));
    }
  }
  return out;
}

/**
 * Tira, no próprio corpo, as letras de alfabeto que a trava não lê (devanágari, grego...) dos mesmos campos que
 * collectTexts confere (dono, 23/11: alfabeto sem lista não recusa o pedido). A letra que ninguém leu também não chega
 * ao provedor; o resto do texto é conferido normalmente. Só para o alvo sem filtro: no filtrado o provedor lê.
 */
export function stripUnreadScripts(body: unknown, depth = 0, textField = false): void {
  if (body == null || typeof body !== 'object' || depth > MAX_DEPTH) return;
  const entries: Array<[string | number, unknown]> = Array.isArray(body)
    ? body.slice(0, MAX_ARRAY).map((value, index): [number, unknown] => [index, value])
    : Object.entries(body as Record<string, unknown>);
  for (const [key, value] of entries) {
    const keyText = String(key);
    if (!Array.isArray(body) && (SKIP_KEY.test(keyText) || NEGATIVE_KEY.test(keyText))) continue;
    const isText = Array.isArray(body) ? textField : TEXT_KEY.test(keyText);
    if (typeof value === 'string') {
      if ((isText || !looksBinaryOrUrl(value)) && /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(value)) {
        (body as Record<string | number, unknown>)[key] = withoutUnreadScripts(value);
      }
    } else {
      stripUnreadScripts(value, depth + 1, isText);
    }
  }
}

export function assessBody(body: unknown, options: GuardOptions = {}): MinorAssessment {
  let texts: string[];
  try {
    texts = collectTexts(body);
  } catch (error) {
    if (error instanceof BodyTooLarge) return { blocked: true, reason: 'size' };
    throw error;
  }
  let total = 0;
  for (const text of texts) {
    total += text.length;
    if (total > MAX_TOTAL_CHARS) return { blocked: true, reason: 'size' };
  }
  let slang: string | undefined;
  for (const text of texts) {
    const result = assessText(text, options);
    if (result.blocked) return result;
    slang ??= result.slang;
  }
  return slang ? { blocked: false, slang } : { blocked: false };
}
