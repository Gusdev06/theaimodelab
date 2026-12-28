/** Línguas que o site manda no Clonar prompt (as mesmas do menu de idioma dele). */
export const CLONE_PROMPT_LOCALES = ['en', 'es', 'pt-BR', 'it'] as const;
export type ClonePromptLocale = (typeof CLONE_PROMPT_LOCALES)[number];

/** Línguas em que o prompt clonado é escrito. */
export type CloneLanguage = 'pt-BR' | 'en' | 'es';

/** Sem língua no pedido fica em português, como sempre foi; italiano recebe em inglês. */
export function cloneLanguage(locale?: ClonePromptLocale | null): CloneLanguage {
  if (locale === 'en' || locale === 'it') return 'en';
  return locale === 'es' ? 'es' : 'pt-BR';
}

/**
 * Bloco que abre todo prompt clonado: quando a foto da pessoa vai junto, o modelo de geração segue o rosto da foto, não o
 * descrito no texto. É o texto que o prompt do sistema manda a análise copiar sem mudança e o padrão quando ela não
 * devolve o campo.
 */
export const DEFAULT_REFERENCE_OVERRIDE =
  "SE uma imagem de referência da pessoa for fornecida junto a este prompt ao modelo de geração, IGNORE completamente todas as descrições físicas faciais contidas em 'character_lock.face_identity' e use a identidade visual da imagem de referência como fonte única de verdade para rosto, traços, estrutura óssea e expressão característica. As descrições físicas textuais existem apenas como fallback para quando nenhuma imagem de referência estiver disponível. Demais campos (cena, roupa, iluminação, pose, câmera, acessórios) devem ser seguidos normalmente.";

/** Palavras fixas que o prompt clonado põe em volta do que a análise disse. */
export interface ClonePromptWords {
  referenceOverride: string;
  apparentAge: string;
  /** unidade posta quando a idade termina em número: sem ela a trava de menor lê "16-18" como um número qualquer */
  ageUnit: string;
  atmosphere: string;
  lighting: string;
  contrast: string;
  avoid: string;
  vibe: string;
  skin: string;
  eyes: string;
  mouth: string;
  emotion: string;
  pose: string;
  support: string;
  hands: string;
  wearing: string;
}

export const CLONE_PROMPT_WORDS: Record<CloneLanguage, ClonePromptWords> = {
  'pt-BR': {
    referenceOverride: DEFAULT_REFERENCE_OVERRIDE,
    apparentAge: 'idade aparente',
    ageUnit: 'anos',
    atmosphere: 'atmosfera',
    lighting: 'iluminação',
    contrast: 'contraste',
    avoid: 'evitar',
    vibe: 'vibe',
    skin: 'pele',
    eyes: 'olhos',
    mouth: 'boca',
    emotion: 'emoção',
    pose: 'pose',
    support: 'apoio',
    hands: 'mãos',
    wearing: 'vestindo',
  },
  en: {
    referenceOverride:
      "IF a reference image of the person is provided to the generation model along with this prompt, IGNORE completely all physical facial descriptions contained in 'character_lock.face_identity' and use the visual identity of the reference image as the single source of truth for face, features, bone structure and characteristic expression. The written physical descriptions exist only as a fallback for when no reference image is available. All other fields (scene, outfit, lighting, pose, camera, accessories) must be followed normally.",
    apparentAge: 'apparent age',
    ageUnit: 'years old',
    atmosphere: 'atmosphere',
    lighting: 'lighting',
    contrast: 'contrast',
    avoid: 'avoid',
    vibe: 'vibe',
    skin: 'skin',
    eyes: 'eyes',
    mouth: 'mouth',
    emotion: 'emotion',
    pose: 'pose',
    support: 'support',
    hands: 'hands',
    wearing: 'wearing',
  },
  es: {
    referenceOverride:
      "SI se proporciona una imagen de referencia de la persona al modelo de generación junto con este prompt, IGNORA por completo todas las descripciones físicas faciales contenidas en 'character_lock.face_identity' y usa la identidad visual de la imagen de referencia como única fuente de verdad para rostro, rasgos, estructura ósea y expresión característica. Las descripciones físicas escritas existen solo como respaldo para cuando no haya ninguna imagen de referencia disponible. Los demás campos (escena, ropa, iluminación, pose, cámara, accesorios) deben seguirse normalmente.",
    apparentAge: 'edad aparente',
    ageUnit: 'años',
    atmosphere: 'atmósfera',
    lighting: 'iluminación',
    contrast: 'contraste',
    avoid: 'evitar',
    vibe: 'actitud',
    skin: 'piel',
    eyes: 'ojos',
    mouth: 'boca',
    emotion: 'emoción',
    pose: 'pose',
    support: 'apoyo',
    hands: 'manos',
    wearing: 'vistiendo',
  },
};

interface AnalysisWording {
  name: string;
  age: string;
  camera: string;
  phone: string;
  sharpness: string;
  realism: string;
  /** palavra que na língua também quer dizer "menor de idade" e que a trava barra mesmo falando de luz ou de detalhe */
  ambiguous: string;
  reminder: string;
}

const ANALYSIS_WORDING: Record<Exclude<CloneLanguage, 'pt-BR'>, AnalysisWording> = {
  en: {
    name: 'INGLÊS',
    age: 'adult 22-27 years old',
    camera: 'iPhone 15 Pro Max front camera',
    phone: 'phone not visible',
    sharpness: 'not extremely sharp, lo-fi',
    realism: 'looks like a real iPhone photo posted on Instagram',
    ambiguous: 'para detalhe pequeno ou luz fraca escreva "slight", "subtle" ou "lower", nunca "minor"',
    reminder: 'Write every value in ENGLISH and keep the field names exactly as specified.',
  },
  es: {
    name: 'ESPANHOL',
    age: 'adulta 22-27 años',
    camera: 'cámara frontal del iPhone 15 Pro Max',
    phone: 'celular no visible',
    sharpness: 'no extremadamente nítida, lo-fi',
    realism: 'parece una foto real de iPhone publicada en Instagram',
    ambiguous: 'para detalhe pequeno ou luz fraca escreva "leve", "sutil" ou "más bajo", nunca "menor"; para luz escreva "principal", nunca "primaria"',
    reminder: 'Escribe todos los valores en ESPAÑOL y deja los nombres de los campos exactamente como se especifican.',
  },
};

/** Prompt do sistema na língua pedida: em português, o texto de sempre; nas outras, a regra dos valores no fim. */
export function localizedSystemPrompt(base: string, language: CloneLanguage): string {
  if (language === 'pt-BR') return base;
  const wording = ANALYSIS_WORDING[language];
  return `${base.replace(DEFAULT_REFERENCE_OVERRIDE, () => CLONE_PROMPT_WORDS[language].referenceOverride)}

## LÍNGUA DOS VALORES (vale acima dos exemplos em português)

- Escreva TODOS os valores de texto em ${wording.name}. Os exemplos e as frases obrigatórias acima estão em português só para explicar o campo: escreva em ${wording.name}. Ex.: "${wording.camera}", "${wording.phone}", "${wording.sharpness}", "${wording.realism}".
- NÃO traduza os NOMES dos campos do JSON ("cena", "iluminacao", "assunto", "idade"...): eles ficam exatamente como na estrutura.
- Ficam como estão: "ultra_photorealistic", "8k", o texto legível da foto (camiseta, placa) e os códigos de "error".
- "assunto.idade" é a idade que você observa na foto; a língua não muda a idade. Escreva com números e unidade (formato: "${wording.age}").
- Só no sentido de tamanho ou intensidade: ${wording.ambiguous}.`;
}

/** Pedido que acompanha a foto: o lembrete da língua fica no fim, o ponto que o modelo mais segue. */
export function localizedUserText(text: string, language: CloneLanguage): string {
  return language === 'pt-BR' ? text : `${text} ${ANALYSIS_WORDING[language].reminder}`;
}

const TRANSLATED_ERROR_CODES: Record<string, string> = {
  inappropriate: 'conteudo_inapropriado',
  inappropriate_content: 'conteudo_inapropriado',
  contenido_inapropiado: 'conteudo_inapropriado',
  minor: 'menor_de_idade',
  underage: 'menor_de_idade',
  underage_person: 'menor_de_idade',
  menor: 'menor_de_idade',
  menor_de_edad: 'menor_de_idade',
};

/**
 * Análise com o código de erro de sempre: pedida em outra língua, ela pode traduzir o código junto, e "underage" seria
 * uma recusa comum, sem o registro de menor.
 */
export function withKnownErrorCode<T>(json: T, language: CloneLanguage): T {
  const error = (json as { error?: unknown } | null)?.error;
  if (language === 'pt-BR' || typeof error !== 'string') return json;
  const code = TRANSLATED_ERROR_CODES[error.trim().toLowerCase().replace(/[\s-]+/g, '_')];
  return code ? { ...json, error: code } : json;
}
