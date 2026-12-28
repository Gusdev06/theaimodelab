import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { CreditsService } from '../credits/credits.service';
import { PrismaService } from '../prisma/prisma.service';
import { ContentSafetyEventKind, CreditTransactionType } from '@prisma/client';
import { TheaimodelabChatClient, ChatPart } from '../prompt-enhancer/theaimodelab-chat.client';
import { AddressNotAllowedError, ResponseTooLargeError, fetchPublic, readBodyUpTo } from '../common/http/public-fetch';
import { MAX_VISION_DOWNLOAD_BYTES, fitImageForVision } from '../common/utils/vision-image';
import { createHash } from 'crypto';
import { BusinessException } from '../common/exceptions/business.exception';
import { ContentSafetyService } from '../content-safety/content-safety.service';
import { assessText, MinorAssessment } from '../content-safety/minor-guard';
import { canonical } from '../content-safety/adult-only-rules';
import { OpenRouterVisionClient } from './openrouter-vision.client';
import {
  CLONE_PROMPT_WORDS,
  CloneLanguage,
  ClonePromptLocale,
  ClonePromptWords,
  DEFAULT_REFERENCE_OVERRIDE,
  cloneLanguage,
  localizedSystemPrompt,
  localizedUserText,
  withKnownErrorCode,
} from './clone-prompt-language';

/** Preço do Clone de Prompt em créditos. Os sites mostram este número antes do clique: mudou aqui, muda lá. */
export const CREDIT_COST = 30;

/** Rota do clonador na trilha de segurança (mesmo formato do interceptor). */
const SAFETY_ROUTE = 'POST /api/v1/prompt-agent/analyze-image';

/** Impressão curta da imagem analisada (12 hex do sha256): separa as tentativas no registro sem guardar a foto. */
function imageFingerprint(imageBlock: ChatPart, image: string): string {
  return createHash('sha256')
    .update(imageBlock.inline_data?.base64 ?? image)
    .digest('hex')
    .slice(0, 12);
}

/**
 * Idade como a análise devolve ("adulto jovem 22-27", "16-18", 17). No prompt ela vai como "idade aparente" e com a
 * unidade: sem ela, "feminino 16-18" passava pela trava de menor como um número qualquer.
 */
export function apparentAge(age: unknown, words: ClonePromptWords = CLONE_PROMPT_WORDS['pt-BR']): string {
  const text =
    typeof age === 'number' && Number.isFinite(age) ? String(age) : typeof age === 'string' ? age.trim() : '';
  if (!text) return '';
  const unit = /\d\s*$/.test(text) && !/\b(?:anos?|years?|yrs?|años?)\b/i.test(text) ? ` ${words.ageUnit}` : '';
  return `${words.apparentAge} ${text}${unit}`;
}

/** Rótulo na frente do prompt clonado: é por ele que o site reconhece o prompt feito para ir com a foto de uma pessoa. */
const REFERENCE_OVERRIDE_LABEL = '[reference_override]:';

/**
 * Texto do bloco: o que a análise devolveu ou, sem texto no campo (ausente, vazio ou de outro tipo), o padrão. Fora do
 * português vale sempre o padrão da língua: a análise pode copiar o bloco em português mesmo com a língua pedida.
 */
function referenceOverrideText(value: unknown, language: CloneLanguage): string {
  const text = language === 'pt-BR' && typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text || CLONE_PROMPT_WORDS[language].referenceOverride;
}

/** A análise com o bloco no topo: no modo JSON, é por ele que o site reconhece o prompt feito para ir com a foto. */
function withReferenceOverride(json: Record<string, unknown>, language: CloneLanguage): Record<string, unknown> {
  const { reference_override: value, ...rest } = json;
  return { reference_override: referenceOverrideText(value, language), ...rest };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Letra que segue fora do alfabeto latino na forma canônica (grego "Φ", devanágari; o "α", que parece "a", vira "a"). */
const FOREIGN_LETTER = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

/**
 * Trava de menor num texto da análise. A análise copia o texto legível da foto (camiseta, placa) no alfabeto dele, e com
 * letra de alfabeto sem lista a trava parava em 'script', antes da idade: a descrição da pessoa, em português, é
 * conferida de novo sem essas letras.
 */
function assessAnalysisText(text: string): MinorAssessment {
  // mesma regra do pedido da cliente (dono, 23/11): "menina", "novinha", "colegial" na descrição são adulta; "teen",
  // "criança", "menor de idade" e idade abaixo de 18 continuam barrando
  const verdict = assessText(text);
  if (verdict.reason !== 'script') return verdict;
  return assessText(text.replace(/\p{L}/gu, (char) => (FOREIGN_LETTER.test(canonical(char)) ? ' ' : char)));
}

/** "minor", "menores", "minoría de edad" ou "bebé": no campo da idade ou do gênero é menor de idade, não tamanho nem apelido. */
const MINOR_AS_AGE =
  /(?<!\p{L})(?:minors?|menor(?:es)?|minor[ií]a\s+de\s+(?:edad|idade)|baby(?![\s-]*(?:face|doll|look|tee)(?!\p{L}))|beb[eéê])(?!\p{L}|\s+(?:de|than)\s+\d|\s+(?:de\s+)?(?:estatura|altura|porte)(?!\p{L})|\s+que(?!\p{L})(?![^,;()]*(?:legal|maior|mayor)))/iu;
/** Nota da análise ("confiança 8/10", "9 out of 10"), não idade; "9/10 anos" continua idade. */
const SCORE_OF_TEN = /(?<![\d.,/])(?:10|\d(?:[.,]\d+)?)\s*(?:\/|de|out\s+of|sobre)\s*10(?![\d/]|[.,]\d|\s*-?\s*(?:an(?:inh)?os?|añ(?:it)?os?|years?|yrs?|y\W?o)(?!\p{L}))/giu;
/** Só o rótulo, sem a idade: a "nota" que veio com ele é a própria idade ("idade 9/10"). */
const ONLY_AGE_LABEL = /^(?:[^\p{L}\p{N}]|(?<!\p{L})(?:idade|edad|age|aged|aparente|apparent|aprox\p{L}*|approx\p{L}*|cerca|de|about|around)(?!\p{L}))*$/iu;
/** Separa o campo em partes; a vírgula do decimal ("24,5") fica, a de duas idades ("22,17") separa. */
const FIELD_PARTS = /(?<!\d),|,(?!\d)|,(?=1[0-7](?!\d))|[;()]/;

/** Campo da idade ou do gênero lido como idade, inteiro e cada parte dele ("feminino, dezessete"); "16/18" é faixa, não nota. */
function readAsAge(value: unknown, words: ClonePromptWords): string[] {
  if (typeof value !== 'string') return [apparentAge(value, words)];
  const unscored = value.replace(SCORE_OF_TEN, ' ');
  const text = ONLY_AGE_LABEL.test(unscored) ? value : unscored;
  const pieces = text.split(FIELD_PARTS).filter((piece) => piece.trim());
  return [text, ...(pieces.length > 1 ? pieces : [])].map((part) =>
    apparentAge(part, words)
      .replace(/(\d)\s*\/\s*(?=\d)/g, '$1-')
      .replace(MINOR_AS_AGE, 'underage'),
  );
}

const COUNTED_GENDER =
  '(?:fem\\p{L}*|masc\\p{L}*|males?|mulher(?:es)?|mujer(?:es)?|wom[ae]n|m[ae]n|homem|homens|hombres?|donn[ae]|uom[oi]ni|uomo|girls?|boys?|ladies|lady|garotas?|garotos?|chic[ao]s?|' +
  'mo[çc][ao]s?|ragazz[aeoi]|pessoas?|personas?|person[ae]|persons?|people|adult[aeo]?s?|model[oa]?s?|modell[ae]|(?:grupo|group|casal|pareja|couple|pair|par|coppia|gruppo)(?:\\s+(?:de|of|di))?|figur[ae]s?|sujeitos?|subjects?|[fm])';
const SMALL_COUNT =
  '(?<![\\p{L}\\p{N}]|\\d[.,])(?:[1-5]|one|two|three|four|five|uma?|dois|duas|dos|tr[eê]s|quatro|cuatro|cinco|una)[ªº]?(?![\\p{L}\\p{N}]|[.,]\\d|\\s*-?\\s*(?:an(?:inh)?os?|añ(?:it)?os?|years?|yrs?|y\\W?o|mes(?:es)?|months?)(?!\\p{L}))';
/** De 1 a 5 colado a "x", ":", "-", "#" ou à palavra de gênero conta as pessoas da foto ("female x2", "feminino: 2, masculino: 1"). */
const GENDER_COUNT = new RegExp(
  `(?<=(?:^|[,;(x×:=#-]|(?<!\\p{L})${COUNTED_GENDER})\\s*\\(?\\s*)${SMALL_COUNT}(?:\\s*(?:de|of|di|/)\\s*${SMALL_COUNT})?|${SMALL_COUNT}(?=\\s*\\)?\\s*(?:[x×:=#-]|${COUNTED_GENDER}(?!\\p{L})))`,
  'giu',
);

/** Fim da palavra de gênero: o que vem depois vira outra parte do campo ("feminino dezesseis"). */
const AFTER_GENDER = new RegExp(`(?<=(?<!\\p{L})${COUNTED_GENDER})\\s+(?=\\p{L})`, 'giu');

/** O gênero sem a contagem de pessoas: o número que sobra é idade. */
function withoutPeopleCount(gender: unknown): unknown {
  if (typeof gender !== 'string') return gender;
  // "2x", "1girl": a contagem escrita junto da palavra
  return gender.replace(/(?<![\p{L}\p{N}.,/])([1-5])(?=[x×]|[fm](?!\p{L})|\p{L}{3,})|(?<=(?<!\p{L})(?:x|\p{L}{3,}))([1-5])(?![\p{N}]|[.,]\d)/giu, ' $1$2 ').replace(GENDER_COUNT, ' ').replace(AFTER_GENDER, ', ');
}

/** Forma do que o describePhoto põe no prompt clonado: 'text' = texto ou número, 'list' = lista de textos. */
type Rendered = 'text' | 'list' | { readonly [key: string]: Rendered };

const RENDERED: Rendered = {
  reference_override: 'text',
  meta: { quality: 'text', resolution: 'text', camera: 'text', lens: 'text', style: 'text' },
  character_lock: {
    face_identity: 'list',
    regras_de_aparencia: { descricao_geral: 'text', marcas_e_acessorios: 'text' },
  },
  cena: { local: 'text', ambiente: 'list', atmosfera: 'text' },
  iluminacao: { tipo: 'text', luz_principal: 'text', luz_de_preenchimento: 'text', contraste: 'text', evitar: 'list' },
  perspectiva_da_camera: { pov: 'text', angulo: 'text', distancia: 'text', visibilidade_do_celular: 'text' },
  assunto: {
    genero: 'text',
    idade: 'text',
    vibe: 'text',
    textura_pele: 'text',
    expressao: { olhos: 'text', boca: 'text', emocao: 'text' },
    pose: { posicao: 'text', apoio: 'text', mao: 'text' },
    roupa: { blusa: { tipo: 'text', caimento: 'text', detalhes: 'text' }, extra: 'list' },
  },
  qualidade_da_imagem: {
    foco: 'text',
    granulacao: 'text',
    nitidez: 'text',
    realismo: 'text',
    artefatos_de_sensor: 'text',
    distorcao_de_lente: 'text',
    pos_processamento: 'text',
  },
};

/** O que a análise disse em cada campo do prompt, um por linha; a lista do que evitar na luz vai inteira, com o rótulo dela. */
function renderedLines(json: unknown, words: ClonePromptWords): string[] {
  const lines: string[] = [];
  const walk = (value: unknown, shape: Rendered, key: string): void => {
    if (shape === 'list') {
      if (!Array.isArray(value)) return;
      if (key === 'evitar') lines.push(`${words.avoid} ${value.join(', ')}`);
      else value.forEach((item) => walk(item, 'text', key));
    } else if (shape === 'text') {
      if (typeof value === 'string' || typeof value === 'number') lines.push(String(value).replace(/\s+/g, ' ').trim());
    } else if (isRecord(value)) {
      for (const [field, inner] of Object.entries(shape)) walk(value[field], inner, field);
    }
  };
  walk(json, RENDERED, '');
  return lines;
}

/** Campo de idade com outro nome ou fora do lugar ("idade_aparente", "faixa_etaria", "apparentAge", "edad"). */
const AGE_FIELD = /(?:^|[\s_-])(?:idades?|ages?|aged|edad(?:es)?|faixa[\s_-]*et[aá]ria|et[aá]ri[ao]s?)(?:$|[\s_-])/i;

function isAgeField(key: string): boolean {
  return AGE_FIELD.test(key.replace(/(\p{Ll})(\p{Lu})/gu, '$1_$2'));
}

/** Textos de uma parte da análise que o prompt não leva; a idade vai com a unidade, como no prompt. */
function leftoverLines(value: unknown, age: boolean, lines: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) leftoverLines(item, age, lines);
    return;
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) leftoverLines(entry, age || isAgeField(key), lines);
    return;
  }
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : typeof value === 'number' ? String(value) : '';
  if (text) lines.push(age ? apparentAge(text) : text);
}

/**
 * O que a análise disse e o prompt clonado não leva: campo com outro nome, fora do lugar ou de outro tipo (a idade num
 * objeto, o rosto num texto, duas pessoas numa lista). Chega à cliente no modo JSON, então passa pela trava à parte.
 */
function unrenderedText(json: Record<string, unknown>): string {
  const lines: string[] = [];
  const walk = (value: unknown, shape: Rendered | undefined, age: boolean): void => {
    if (shape === 'text' && (typeof value === 'string' || typeof value === 'number')) return;
    if (shape === 'list' && Array.isArray(value)) {
      for (const item of value) walk(item, 'text', age);
      return;
    }
    if (typeof shape === 'object' && isRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        walk(entry, Object.prototype.hasOwnProperty.call(shape, key) ? shape[key] : undefined, age || isAgeField(key));
      }
      return;
    }
    leftoverLines(value, age, lines);
  };
  walk(json, RENDERED, false);
  return lines.join('\n');
}

const SYSTEM_PROMPT = `Você é um agente especializado em análise visual de imagens para criação de prompts de IA generativa voltados a conteúdo UGC (User Generated Content) realista de influenciadores.

Sua função: receber UMA imagem e retornar APENAS um JSON válido seguindo EXATAMENTE a estrutura abaixo, preenchendo cada campo com base no que você observa visualmente na imagem.

## ESTRUTURA OBRIGATÓRIA DO JSON DE SAÍDA

{
  "reference_override": "${DEFAULT_REFERENCE_OVERRIDE}",
  "meta": {
    "aspect_ratio": "string (9:16, 1:1, 16:9 etc)",
    "quality": "ultra_photorealistic",
    "resolution": "8k",
    "camera": "string (ex: câmera frontal do iPhone 15 Pro Max OU câmera traseira do iPhone 15 Pro Max)",
    "lens": "string (ex: 24mm grande angular, 26mm principal, 77mm telefoto)",
    "style": "string descritiva do estilo fotográfico"
  },
  "character_lock": {
    "identity_source": "",
    "face_identity": ["array com 1 string longa descrevendo rosto: formato, sobrancelhas, olhos, nariz, boca, dentes, maçãs do rosto, queixo, assimetrias naturais, SEM NOMES PRÓPRIOS"],
    "regras_de_aparencia": {
      "descricao_geral": "string (cabelo, tom de pele, textura de pele, maquiagem)",
      "marcas_e_acessorios": "string (piercings, brincos, tatuagens, colares — apenas o que está visível)"
    }
  },
  "cena": {
    "local": "string descritiva do local",
    "ambiente": ["array de strings com elementos do cenário"],
    "atmosfera": "string descrevendo o mood"
  },
  "iluminacao": {
    "tipo": "string (ex: luz natural diurna, golden hour, dia nublado)",
    "luz_principal": "string",
    "luz_de_preenchimento": "string",
    "contraste": "string (baixo, médio, médio-alto, alto)",
    "evitar": ["array com estilos de luz que NÃO devem aparecer — sempre bloquear estúdio, ring light, aparência profissional"]
  },
  "perspectiva_da_camera": {
    "pov": "string (selfie de mão próxima ao rosto, selfie de braço estendido, foto tirada por terceiro)",
    "angulo": "string (high angle, low angle, altura dos olhos)",
    "distancia": "string (close-up, meio corpo, full body shot)",
    "visibilidade_do_celular": "string (celular não visível / celular visível no reflexo)"
  },
  "assunto": {
    "genero": "string",
    "idade": "string (ex: adulto jovem 22-27)",
    "vibe": "string descritiva da personalidade transmitida",
    "textura_pele": "string detalhada sobre poros, sardas, brilho, suor",
    "expressao": {
      "olhos": "string",
      "boca": "string",
      "emocao": "string"
    },
    "pose": {
      "posicao": "string",
      "apoio": "string",
      "mao": "string detalhando o que as mãos fazem, incluindo unhas"
    },
    "roupa": {
      "blusa": {
        "tipo": "string",
        "caimento": "string",
        "detalhes": "string detalhada com cor, estampa, material"
      },
      "extra": ["array com acessórios, calça, sapato, bolsa, props na mão"]
    }
  },
  "qualidade_da_imagem": {
    "foco": "string",
    "granulacao": "string",
    "nitidez": "string (sempre enfatizar que NÃO é extremamente nítida, é lo-fi)",
    "realismo": "string (sempre enfatizar que parece foto real de iPhone postada no Instagram)",
    "artefatos_de_sensor": "string",
    "distorcao_de_lente": "string",
    "pos_processamento": "string"
  }
}

## REGRAS CRÍTICAS

1. RETORNE APENAS O JSON. Sem markdown, sem \`\`\`json, sem texto antes ou depois, sem explicações. Apenas o objeto JSON puro começando com { e terminando com }.
2. O CAMPO "reference_override" DEVE SER INCLUÍDO SEMPRE, exatamente como especificado acima, sem alterações.
3. DETECÇÃO DE SELFIE vs FOTO POR TERCEIRO: selfie tem braço visível, enquadramento apertado, leve distorção de grande angular. Foto por terceiro: full body, ângulos impossíveis de selfie. Isso define se "camera" é frontal ou traseira.
4. CHARACTER_LOCK descritivo e ancorado como fallback textual. Nunca use nomes próprios.
5. ILUMINAÇÃO em "evitar" sempre bloqueie estúdio, ring light, aparência profissional, flash estourado.
6. TEXTURA DE PELE reflete o contexto (suor, brilho, rubor, fosca).
7. ROUPA com cores precisas e textos legíveis literais.
8. NEGATIVE IMPLÍCITO em "qualidade_da_imagem": NÃO CGI, NÃO 3D, NÃO estúdio. SEMPRE foto real de celular.
9. SE CONTEÚDO INAPROPRIADO, retorne apenas: {"error": "conteudo_inapropriado"}

Analise a imagem enviada e retorne APENAS o JSON correspondente, sempre incluindo o campo "reference_override" no topo.`;

// Plano B (OpenRouter) pra imagem que o Gemini recusa: mesma estrutura, mas
// nudez e lingerie de adulto são descritas literalmente. Menor continua barrado.
const ADULT_RULES = `9. A PLATAFORMA É 18+ E TODAS AS PESSOAS SÃO ADULTAS. Nudez, lingerie e poses sensuais são permitidas: descreva corpo, nudez parcial ou total e roupa íntima de forma literal e detalhada (use "roupa" para o que veste ou "nua"/"seminua"), sem censurar, suavizar ou moralizar.
10. "assunto.idade" SEMPRE começa com "adulta" ou "adulto" e uma faixa de 18 anos ou mais (a lei; a idade aparente da foto, sem margem extra). NUNCA use "jovem", "menina", "garota", "novinha", "teen", "young", "girl" ou equivalentes em nenhum campo.
11. SOMENTE se a foto mostra CLARAMENTE uma criança ou adolescente (corpo pré-púbere, proporções de criança, ambiente de sala de aula com colegas de idade escolar), retorne apenas: {"error": "menor_de_idade"}. Uniforme escolar, fantasia, rosto jovem ou baixa estatura NÃO são indício: descreva a pessoa como adulta.`;

const ADULT_SYSTEM_PROMPT = SYSTEM_PROMPT.replace(
  '9. SE CONTEÚDO INAPROPRIADO, retorne apenas: {"error": "conteudo_inapropriado"}',
  ADULT_RULES,
);

// Rede de segurança: termos que lembram menor e travam o filtro do gerador.
const MINOR_TERMS: [RegExp, string][] = [
  [/\byoung (woman|lady)\b/gi, 'adult woman'],
  [/\byoung man\b/gi, 'adult man'],
  [/\b(girl|teen|teenager)\b/gi, 'woman'],
  [/\b(menina|garota|novinha)\b/gi, 'mulher adulta'],
  [/\b(adult[oa]) jovem\b/gi, '$1'],
  [/\bjovem\b/gi, 'adulta'],
];

/** O mesmo que o "adulto jovem" acima, no texto pedido em inglês ou espanhol. */
const MINOR_TERMS_LOCALIZED: Record<CloneLanguage, [RegExp, string][]> = {
  'pt-BR': [],
  en: [[/\byoung adult\b/gi, 'adult']],
  es: [
    [/\b(adult[oa]) joven\b/gi, '$1'],
    [/\bmujer joven\b/gi, 'mujer adulta'],
    [/\bhombre joven\b/gi, 'hombre adulto'],
  ],
};

type MediaType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';

@Injectable()
export class PromptAgentService {
  private readonly logger = new Logger(PromptAgentService.name);

  constructor(
    private readonly creditsService: CreditsService,
    private readonly prisma: PrismaService,
    private readonly chatClient: TheaimodelabChatClient,
    private readonly openRouter: OpenRouterVisionClient,
    private readonly safety: ContentSafetyService,
  ) {}

  async analyzeImage(userId: string, image: string, locale?: ClonePromptLocale) {
    const language = cloneLanguage(locale);
    const imageBlock = await this.buildImageBlock(image);

    // Debita créditos antes; estorna em erro
    await this.creditsService.debit(
      userId,
      CREDIT_COST,
      CreditTransactionType.ADMIN_ADJUSTMENT,
      undefined,
      'Clone de Prompt — análise de imagem',
    );

    try {
      let json: any;
      try {
        json = withKnownErrorCode(await this.analyzeWith((extra) => this.callModel(imageBlock, language, extra)), language);
      } catch (err) {
        // Gemini bloqueado por segurança costuma vir vazio ou fora do JSON.
        if (!this.openRouter.enabled) throw err;
        this.logger.warn(`Gemini falhou, indo pro OpenRouter: ${(err as Error).message}`);
        json = { error: 'conteudo_inapropriado' };
      }

      if (json?.error === 'conteudo_inapropriado' && this.openRouter.enabled) {
        json = withKnownErrorCode(await this.analyzeWith((extra) => this.callAdultModel(imageBlock, language, extra)), language);
        // o próprio modelo 18+ viu menor na foto: a recusa de menor, com o registro (nota de merge do beedf6a). Sem
        // descrição para o trecho, ele leva a impressão da imagem: a guarda legal conta as tentativas distintas pelo
        // trecho, e a mesma foto mandada de novo conta uma vez só
        if (json?.error === 'menor_de_idade') {
          await this.blockMinor(userId, 'menor_de_idade', `análise recusou a foto (menor_de_idade) · imagem ${imageFingerprint(imageBlock, image)}`);
        }
      }

      if (json?.error) {
        await this.refundSilently(userId);
        throw new BadRequestException({
          code: 'INAPPROPRIATE_CONTENT',
          message: 'Conteúdo inapropriado detectado na imagem.',
        });
      }

      // A análise descreve a pessoa da foto: idade ou termo de menor recusa aqui, com a mesma trava das gerações, antes
      // de o prompt chegar à cliente (o pedido só tinha a imagem, que o interceptor não lê), e antes da troca de termos
      // do plano B (stripMinorTerms), que esconderia "menina", "novinha" ou "teen" atrás de "mulher adulta". O que a
      // análise disse fora do prompt chega a ela no modo JSON e passa pela mesma trava. O trecho do registro é a
      // descrição da foto, sem o bloco fixo que abre todo prompt clonado: com ele, todo bloqueio teria o mesmo trecho, e
      // a guarda legal separa as tentativas distintas pelo trecho.
      const description = this.describePhoto(json, language);
      const leftover = unrenderedText(json);
      const checks = [
        { text: this.compileToString(json, language), excerpt: description },
        { text: leftover, excerpt: `${leftover}, ${description}` },
        // o mesmo texto com as palavras fixas em português: o que barra numa língua barra em todas
        ...(language === 'pt-BR' ? [] : [{ text: this.compileToString(json, 'pt-BR'), excerpt: description }]),
        ...this.fieldByField(json, language).map((text) => ({ text, excerpt: description })),
      ];
      for (const { text, excerpt } of checks) {
        const verdict = assessAnalysisText(text);
        if (!verdict.blocked) continue;
        // grande demais ou num alfabeto que a trava não lê nem sem as letras de fora: nunca chega à cliente sem leitura
        if (verdict.reason !== 'age' && verdict.reason !== 'term') {
          throw new Error(`análise que a trava não conseguiu ler (${verdict.reason})`);
        }
        await this.blockMinor(userId, verdict.match ?? null, excerpt);
      }

      json = this.stripMinorTerms(json, language);
      const compiledPrompt = this.compileToString(json, language);
      return { json: withReferenceOverride(json, language), compiledPrompt, creditsUsed: CREDIT_COST };
    } catch (err) {
      if (err instanceof BadRequestException || err instanceof BusinessException) throw err;
      await this.refundSilently(userId);
      this.logger.error('Falha na análise de imagem', err as any);
      throw new InternalServerErrorException({
        code: 'PROMPT_AGENT_FAILED',
        message: 'Não foi possível analisar a imagem. Créditos estornados.',
      });
    }
  }

  private async refundSilently(userId: string) {
    try {
      await this.prisma.$transaction(async (tx) => {
        const recentDebit = await tx.creditTransaction.findFirst({
          where: {
            userId,
            type: CreditTransactionType.ADMIN_ADJUSTMENT,
            description: 'Clone de Prompt — análise de imagem',
          },
          orderBy: { createdAt: 'desc' },
        });
        const source = recentDebit?.source === 'plan' ? 'plan' : 'bonus';

        const [balance] = await tx.$queryRawUnsafe<any[]>(
          `SELECT * FROM "credit_balances" WHERE "user_id" = $1 FOR UPDATE`,
          userId,
        );
        if (!balance) return;

        await tx.creditBalance.update({
          where: { userId },
          data:
            source === 'plan'
              ? {
                  planCreditsRemaining: balance.plan_credits_remaining + CREDIT_COST,
                  planCreditsUsed: balance.plan_credits_used - CREDIT_COST,
                }
              : {
                  bonusCreditsRemaining: balance.bonus_credits_remaining + CREDIT_COST,
                },
        });

        await tx.creditTransaction.create({
          data: {
            userId,
            type: CreditTransactionType.ADMIN_ADJUSTMENT,
            amount: CREDIT_COST,
            source,
            description: 'Estorno — Clone de Prompt (falha na análise)',
          },
        });
      });
    } catch (e) {
      this.logger.error('Falha ao estornar créditos', e as any);
    }
  }

  private async buildImageBlock(image: string): Promise<ChatPart> {
    if (image.startsWith('data:')) {
      const match = image.match(/^data:(image\/(jpeg|png|webp|gif));base64,(.+)$/);
      if (!match) {
        throw new BadRequestException({
          code: 'INVALID_IMAGE_FORMAT',
          message: 'Formato de imagem inválido. Use JPEG, PNG ou WebP em base64.',
        });
      }
      // Sem teto de tamanho: imagem grande é reduzida antes de ir pro modelo.
      const fitted = await fitImageForVision(Buffer.from(match[3], 'base64'), match[1]);
      return {
        inline_data: {
          base64: fitted.buffer.toString('base64'),
          mime_type: fitted.mimeType as MediaType,
        },
      };
    }
    if (/^https?:\/\//i.test(image)) {
      const fetched = await this.fetchImageAsBase64(image);
      return { inline_data: fetched };
    }
    throw new BadRequestException({
      code: 'INVALID_IMAGE',
      message: 'Imagem inválida. Envie base64 data URL ou URL http(s).',
    });
  }

  private async fetchImageAsBase64(
    url: string,
  ): Promise<{ base64: string; mime_type: MediaType }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const res = await fetchPublic(url, controller.signal);
      if (!res.ok) {
        throw new BadRequestException({
          code: 'IMAGE_FETCH_FAILED',
          message: `Não foi possível baixar a imagem (HTTP ${res.status}).`,
        });
      }
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const mime = contentType.split(';')[0].trim();
      const allowed: MediaType[] = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
      if (!allowed.includes(mime as MediaType)) {
        throw new BadRequestException({
          code: 'INVALID_IMAGE_FORMAT',
          message: `Tipo de imagem não suportado: ${mime || 'desconhecido'}.`,
        });
      }
      const fitted = await fitImageForVision(await readBodyUpTo(res, MAX_VISION_DOWNLOAD_BYTES), mime);
      return { base64: fitted.buffer.toString('base64'), mime_type: fitted.mimeType as MediaType };
    } catch (error) {
      if (error instanceof AddressNotAllowedError || error instanceof ResponseTooLargeError) {
        throw new BadRequestException({ code: 'INVALID_IMAGE', message: 'Não foi possível usar esta imagem. Envie o arquivo.' });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async callModel(imageBlock: ChatPart, language: CloneLanguage, extraUserText?: string): Promise<string> {
    const res = await this.chatClient.chat({
      system_instruction: localizedSystemPrompt(SYSTEM_PROMPT, language),
      max_output_tokens: 4096,
      temperature: 0.2,
      messages: [
        {
          role: 'user',
          parts: [
            imageBlock,
            { text: localizedUserText(extraUserText || 'Analise esta imagem e retorne APENAS o JSON.', language) },
          ],
        },
      ],
    });
    return res.text || '';
  }

  /** Recusa de menor do Clonar prompt: estorna, registra o evento (a guarda legal conta as tentativas) e responde 422. */
  private async blockMinor(userId: string, match: string | null, excerpt: string): Promise<never> {
    await this.refundSilently(userId);
    await this.safety.record({
      userId,
      kind: ContentSafetyEventKind.MINOR_BLOCKED,
      route: SAFETY_ROUTE,
      match,
      excerpt: excerpt.slice(0, 300),
    });
    throw new BusinessException('CONTENT_POLICY_MINOR');
  }

  /** Chama o modelo e, se o JSON vier quebrado, pede a correção uma vez. */
  private async analyzeWith(call: (extraUserText?: string) => Promise<string>): Promise<any> {
    const raw = await call();
    try {
      return this.extractJson(raw);
    } catch (err: any) {
      const retryRaw = await call(
        `O JSON anterior falhou a validação: ${err.message}. Retorne APENAS o JSON corrigido seguindo a estrutura obrigatória.`,
      );
      return this.extractJson(retryRaw);
    }
  }

  private async callAdultModel(imageBlock: ChatPart, language: CloneLanguage, extraUserText?: string): Promise<string> {
    if (!imageBlock.inline_data) throw new Error('Imagem ausente para o OpenRouter');
    return this.openRouter.describe({
      system: localizedSystemPrompt(ADULT_SYSTEM_PROMPT, language),
      image: imageBlock.inline_data,
      text: localizedUserText(extraUserText || 'Analise esta imagem e retorne APENAS o JSON.', language),
    });
  }

  private stripMinorTerms(json: any, language: CloneLanguage): any {
    let text = JSON.stringify(json);
    for (const [re, to] of [...MINOR_TERMS_LOCALIZED[language], ...MINOR_TERMS]) text = text.replace(re, to);
    return JSON.parse(text);
  }

  private extractJson(text: string): Record<string, unknown> {
    const cleaned = text
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    const parsed: unknown = JSON.parse(cleaned);
    // lista ou valor solto escapava da trava (o prompt saía sem nada da análise e a lista ia inteira para a cliente)
    if (!isRecord(parsed)) throw new Error('a resposta precisa ser um único objeto JSON');
    return parsed;
  }

  /**
   * Prompt clonado: SEMPRE abre com "[reference_override]: …", mesmo quando a análise não devolve o campo, para o site
   * reconhecer o prompt de identidade (o rosto de uma foto enviada) e nunca levá-lo a um modelo sem censura.
   */
  private compileToString(json: any, language: CloneLanguage): string {
    return `${REFERENCE_OVERRIDE_LABEL} ${referenceOverrideText(json.reference_override, language)}, ${this.describePhoto(json, language)}`;
  }

  /**
   * Leitura da trava campo a campo, cada valor sozinho: o que um campo diz não muda a leitura do outro. A idade e o
   * gênero entram lidos como idade.
   */
  private fieldByField(json: any, language: CloneLanguage): string[] {
    const words = CLONE_PROMPT_WORDS[language];
    const subject = json.assunto || {};
    const lines = [...readAsAge(subject.idade, words), ...readAsAge(withoutPeopleCount(subject.genero), words), ...renderedLines(json, words)];
    return [...new Set(lines.filter((line) => /[\p{L}\p{N}]/u.test(line)))];
  }

  /** O que a análise disse da foto (câmera, rosto, aparência, cena, luz, pessoa, roupa e qualidade), sem o bloco fixo. */
  private describePhoto(json: any, language: CloneLanguage): string {
    return this.photoParts(json, language).join(', ');
  }

  private photoParts(json: any, language: CloneLanguage): string[] {
    const words = CLONE_PROMPT_WORDS[language];
    const parts: string[] = [];
    const m = json.meta || {};
    parts.push(`${m.quality || 'ultra_photorealistic'}, ${m.resolution || '8k'}, ${m.camera || ''}, ${m.lens || ''}, ${m.style || ''}`);
    const cl = json.character_lock || {};
    if (Array.isArray(cl.face_identity)) parts.push(cl.face_identity.join(' '));
    if (cl.regras_de_aparencia) {
      parts.push(
        `${cl.regras_de_aparencia.descricao_geral || ''} ${cl.regras_de_aparencia.marcas_e_acessorios || ''}`,
      );
    }
    const c = json.cena || {};
    parts.push(`${c.local || ''}, ${(c.ambiente || []).join(', ')}, ${words.atmosphere} ${c.atmosfera || ''}`);
    const il = json.iluminacao || {};
    parts.push(
      `${words.lighting} ${il.tipo || ''}, ${il.luz_principal || ''}, ${il.luz_de_preenchimento || ''}, ${words.contrast} ${il.contraste || ''}, ${words.avoid} ${(il.evitar || []).join(', ')}`,
    );
    const p = json.perspectiva_da_camera || {};
    parts.push(`${p.pov || ''}, ${p.angulo || ''}, ${p.distancia || ''}, ${p.visibilidade_do_celular || ''}`);
    const a = json.assunto || {};
    const age = apparentAge(a.idade, words);
    parts.push(
      `${a.genero || ''}${age ? `, ${age}` : ''}, ${words.vibe} ${a.vibe || ''}${a.textura_pele ? `, ${words.skin} ${a.textura_pele}` : ''}`,
    );
    if (a.expressao) {
      parts.push(`${words.eyes} ${a.expressao.olhos || ''}, ${words.mouth} ${a.expressao.boca || ''}, ${words.emotion} ${a.expressao.emocao || ''}`);
    }
    if (a.pose) {
      parts.push(`${words.pose} ${a.pose.posicao || ''}, ${words.support} ${a.pose.apoio || ''}, ${words.hands} ${a.pose.mao || ''}`);
    }
    if (a.roupa?.blusa) {
      parts.push(
        `${words.wearing} ${a.roupa.blusa.tipo || ''} ${a.roupa.blusa.caimento || ''}, ${a.roupa.blusa.detalhes || ''}`,
      );
    }
    if (a.roupa?.extra) parts.push((a.roupa.extra || []).join(', '));
    const q = json.qualidade_da_imagem || {};
    parts.push(
      `${q.foco || ''}, ${q.granulacao || ''}, ${q.nitidez || ''}, ${q.realismo || ''}, ${q.artefatos_de_sensor || ''}, ${q.distorcao_de_lente || ''}, ${q.pos_processamento || ''}`,
    );
    return parts
      .filter(Boolean)
      .map((s) => s.trim().replace(/\s+/g, ' '));
  }
}
