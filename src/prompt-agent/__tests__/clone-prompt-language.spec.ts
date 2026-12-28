import { HttpStatus, Logger, ValidationPipe } from '@nestjs/common';
import { ContentSafetyEventKind } from '@prisma/client';
import { BusinessException } from '../../common/exceptions/business.exception';
import { assessBody, assessText } from '../../content-safety/minor-guard';
import { ClonePromptLocale, DEFAULT_REFERENCE_OVERRIDE } from '../clone-prompt-language';
import { AnalyzeImageDto } from '../dto/analyze-image.dto';
import { PromptAgentController } from '../prompt-agent.controller';
import { PromptAgentService } from '../prompt-agent.service';

const IMAGE = 'data:image/jpeg;base64,AAAA';
type Subject = Record<string, unknown>;

const PT = (subject: Subject = {}) => ({
  reference_override: DEFAULT_REFERENCE_OVERRIDE,
  meta: { aspect_ratio: '9:16', quality: 'ultra_photorealistic', resolution: '8k', camera: 'câmera frontal do iPhone 15 Pro Max', lens: '85mm', style: 'selfie UGC' },
  character_lock: {
    identity_source: '',
    face_identity: ['rosto oval', 'olhos castanhos'],
    regras_de_aparencia: { descricao_geral: 'cabelo castanho longo', marcas_e_acessorios: 'brincos dourados' },
  },
  cena: { local: 'quarto', ambiente: ['cama', 'janela'], atmosfera: 'aconchegante' },
  iluminacao: { tipo: 'natural', luz_principal: 'janela lateral', luz_de_preenchimento: 'parede branca', contraste: 'médio', evitar: ['estúdio', 'ring light'] },
  perspectiva_da_camera: { pov: 'selfie', angulo: 'de cima', distancia: 'close-up', visibilidade_do_celular: 'celular não visível' },
  assunto: {
    genero: 'feminino',
    idade: 'adulta 22-27',
    vibe: 'confiante',
    textura_pele: 'poros visíveis',
    expressao: { olhos: 'na câmera', boca: 'sorriso leve', emocao: 'alegre' },
    pose: { posicao: 'sentada', apoio: 'mão no colchão', mao: 'unhas nude' },
    roupa: { blusa: { tipo: 'regata', caimento: 'justa', detalhes: 'branca' }, extra: ['short jeans'] },
    ...subject,
  },
  qualidade_da_imagem: { foco: 'leve', granulacao: 'sutil', nitidez: 'não extremamente nítida', realismo: 'foto real', artefatos_de_sensor: 'ruído leve', distorcao_de_lente: 'leve', pos_processamento: 'nenhum' },
});

const EN = (subject: Subject = {}) => ({
  // a análise pode copiar o bloco em português mesmo com a língua pedida
  reference_override: DEFAULT_REFERENCE_OVERRIDE,
  meta: { aspect_ratio: '9:16', quality: 'ultra_photorealistic', resolution: '8k', camera: 'iPhone 15 Pro Max front camera', lens: '85mm', style: 'UGC selfie' },
  character_lock: {
    identity_source: '',
    face_identity: ['oval face', 'brown eyes'],
    regras_de_aparencia: { descricao_geral: 'long brown hair', marcas_e_acessorios: 'gold earrings' },
  },
  cena: { local: 'bedroom', ambiente: ['bed', 'window'], atmosfera: 'cozy' },
  iluminacao: { tipo: 'natural', luz_principal: 'side window', luz_de_preenchimento: 'white wall', contraste: 'medium', evitar: ['studio', 'ring light'] },
  perspectiva_da_camera: { pov: 'selfie', angulo: 'high angle', distancia: 'close-up', visibilidade_do_celular: 'phone not visible' },
  assunto: {
    genero: 'female',
    idade: 'adult 22-27',
    vibe: 'confident',
    textura_pele: 'visible pores',
    expressao: { olhos: 'on the camera', boca: 'soft smile', emocao: 'happy' },
    pose: { posicao: 'sitting', apoio: 'hand on the mattress', mao: 'nude nails' },
    roupa: { blusa: { tipo: 'tank top', caimento: 'fitted', detalhes: 'white' }, extra: ['denim shorts'] },
    ...subject,
  },
  qualidade_da_imagem: { foco: 'soft', granulacao: 'subtle', nitidez: 'not extremely sharp', realismo: 'real photo', artefatos_de_sensor: 'light noise', distorcao_de_lente: 'slight', pos_processamento: 'none' },
});

const ES = (subject: Subject = {}) => ({
  reference_override: DEFAULT_REFERENCE_OVERRIDE,
  meta: { aspect_ratio: '9:16', quality: 'ultra_photorealistic', resolution: '8k', camera: 'cámara frontal del iPhone 15 Pro Max', lens: '85mm', style: 'selfie UGC' },
  character_lock: {
    identity_source: '',
    face_identity: ['rostro ovalado', 'ojos marrones'],
    regras_de_aparencia: { descricao_geral: 'cabello castaño largo', marcas_e_acessorios: 'aretes dorados' },
  },
  cena: { local: 'dormitorio', ambiente: ['cama', 'ventana'], atmosfera: 'acogedora' },
  iluminacao: { tipo: 'natural', luz_principal: 'ventana lateral', luz_de_preenchimento: 'pared blanca', contraste: 'medio', evitar: ['estudio', 'ring light'] },
  perspectiva_da_camera: { pov: 'selfie', angulo: 'desde arriba', distancia: 'close-up', visibilidade_do_celular: 'celular no visible' },
  assunto: {
    genero: 'femenino',
    idade: 'adulta 22-27',
    vibe: 'segura',
    textura_pele: 'poros visibles',
    expressao: { olhos: 'en la cámara', boca: 'sonrisa leve', emocao: 'alegre' },
    pose: { posicao: 'sentada', apoio: 'mano en el colchón', mao: 'uñas nude' },
    roupa: { blusa: { tipo: 'camiseta sin mangas', caimento: 'ajustada', detalhes: 'blanca' }, extra: ['short de mezclilla'] },
    ...subject,
  },
  qualidade_da_imagem: { foco: 'suave', granulacao: 'sutil', nitidez: 'no extremadamente nítida', realismo: 'foto real', artefatos_de_sensor: 'ruido leve', distorcao_de_lente: 'leve', pos_processamento: 'ninguno' },
});

const PT_PROMPT =
  `[reference_override]: ${DEFAULT_REFERENCE_OVERRIDE}, ultra_photorealistic, 8k, câmera frontal do iPhone 15 Pro Max, 85mm, selfie UGC, rosto oval olhos castanhos, cabelo castanho longo brincos dourados, ` +
  'quarto, cama, janela, atmosfera aconchegante, iluminação natural, janela lateral, parede branca, contraste médio, evitar estúdio, ring light, selfie, de cima, close-up, celular não visível, ' +
  'feminino, idade aparente adulta 22-27 anos, vibe confiante, pele poros visíveis, olhos na câmera, boca sorriso leve, emoção alegre, pose sentada, apoio mão no colchão, mãos unhas nude, ' +
  'vestindo regata justa, branca, short jeans, leve, sutil, não extremamente nítida, foto real, ruído leve, leve, nenhum';
const EN_DESCRIPTION =
  'ultra_photorealistic, 8k, iPhone 15 Pro Max front camera, 85mm, UGC selfie, oval face brown eyes, long brown hair gold earrings, ' +
  'bedroom, bed, window, atmosphere cozy, lighting natural, side window, white wall, contrast medium, avoid studio, ring light, selfie, high angle, close-up, phone not visible, ' +
  'female, apparent age adult 22-27 years old, vibe confident, skin visible pores, eyes on the camera, mouth soft smile, emotion happy, pose sitting, support hand on the mattress, hands nude nails, ' +
  'wearing tank top fitted, white, denim shorts, soft, subtle, not extremely sharp, real photo, light noise, slight, none';
const ES_DESCRIPTION =
  'ultra_photorealistic, 8k, cámara frontal del iPhone 15 Pro Max, 85mm, selfie UGC, rostro ovalado ojos marrones, cabello castaño largo aretes dorados, ' +
  'dormitorio, cama, ventana, atmósfera acogedora, iluminación natural, ventana lateral, pared blanca, contraste medio, evitar estudio, ring light, selfie, desde arriba, close-up, celular no visible, ' +
  'femenino, edad aparente adulta 22-27 años, actitud segura, piel poros visibles, ojos en la cámara, boca sonrisa leve, emoción alegre, pose sentada, apoyo mano en el colchón, manos uñas nude, ' +
  'vistiendo camiseta sin mangas ajustada, blanca, short de mezclilla, suave, sutil, no extremadamente nítida, foto real, ruido leve, leve, ninguno';

/** Serviço com os modelos simulados; `adult` é a resposta do plano B (OpenRouter). */
function build(reply: unknown, adult?: unknown) {
  const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));
  const credits = { debit: jest.fn().mockResolvedValue(undefined) };
  const chat = { chat: jest.fn().mockResolvedValue({ text: text(reply) }) };
  const openRouter = { enabled: adult !== undefined, describe: jest.fn().mockResolvedValue(adult === undefined ? '' : text(adult)) };
  const safety = { record: jest.fn().mockResolvedValue('evento-1') };
  const service = new PromptAgentService(credits as never, {} as never, chat as never, openRouter as never, safety as never);
  const refund = jest.spyOn(service as unknown as { refundSilently: () => Promise<void> }, 'refundSilently').mockResolvedValue(undefined);
  jest
    .spyOn(service as unknown as { buildImageBlock: () => Promise<unknown> }, 'buildImageBlock')
    .mockResolvedValue({ inline_data: { mime_type: 'image/jpeg', base64: 'AAAA' } });
  jest.spyOn((service as unknown as { logger: Logger }).logger, 'error').mockImplementation(() => undefined);
  jest.spyOn((service as unknown as { logger: Logger }).logger, 'warn').mockImplementation(() => undefined);
  return { service, credits, chat, openRouter, safety, refund };
}

describe('Clonar prompt: a língua do texto', () => {
  it.each([['sem o campo', undefined], ['nulo', null], ['pt-BR', 'pt-BR']] as const)('%s: o prompt em português de sempre, letra por letra', async (_label, language) => {
    const { service, chat } = build(PT());
    const { compiledPrompt, json } = await service.analyzeImage('user-1', IMAGE, language as ClonePromptLocale);
    expect(compiledPrompt).toBe(PT_PROMPT);
    expect(json.reference_override).toBe(DEFAULT_REFERENCE_OVERRIDE);
    const request = chat.chat.mock.calls[0][0];
    expect(request.system_instruction).toMatch(/sempre incluindo o campo "reference_override" no topo\.$/);
    expect(request.messages[0].parts[1].text).toBe('Analise esta imagem e retorne APENAS o JSON.');
  });

  it.each([
    ['en', EN(), 'IF a reference image of the person', EN_DESCRIPTION],
    ['it', EN(), 'IF a reference image of the person', EN_DESCRIPTION],
    ['es', ES(), 'SI se proporciona una imagen de referencia', ES_DESCRIPTION],
  ] as const)('%s: o texto sai inteiro na língua, com o mesmo rótulo na frente', async (language, reply, opening, description) => {
    const { service, credits, safety, refund } = build(reply);
    const { compiledPrompt, json, creditsUsed } = await service.analyzeImage('user-1', IMAGE, language);
    expect(compiledPrompt.startsWith(`[reference_override]: ${opening}`)).toBe(true);
    expect(compiledPrompt.endsWith(`, ${description}`)).toBe(true);
    expect(compiledPrompt).not.toMatch(/vestindo|iluminação|atmosfera|idade aparente|imagem de referência|mãos|emoção/);
    // o modo JSON mostra o mesmo bloco, e os campos ficam com o nome que o site lê
    expect((json.reference_override as string).startsWith(opening)).toBe(true);
    expect(Object.keys(json)).toEqual(Object.keys(PT()));
    // preço igual, e uma adulta não dispara a trava em língua nenhuma
    expect(credits.debit.mock.calls.map((call) => call.slice(0, 2))).toEqual([['user-1', 30]]);
    expect(creditsUsed).toBe(30);
    expect(refund).not.toHaveBeenCalled();
    expect(safety.record).not.toHaveBeenCalled();
  });

  it.each([
    ['en', 'INGLÊS', 'IF a reference image of the person', /ENGLISH/],
    ['es', 'ESPANHOL', 'SI se proporciona una imagen de referencia', /ESPAÑOL/],
  ] as const)('%s: os dois modelos recebem a ordem da língua, também na correção do JSON', async (language, name, opening, reminder) => {
    const { service, chat, openRouter } = build('não é JSON', language === 'en' ? EN() : ES());
    await service.analyzeImage('user-1', IMAGE, language);
    const systems = [...chat.chat.mock.calls.map(([request]) => request.system_instruction), openRouter.describe.mock.calls[0][0].system];
    const texts = [...chat.chat.mock.calls.map(([request]) => request.messages[0].parts[1].text), openRouter.describe.mock.calls[0][0].text];
    expect(systems).toHaveLength(3);
    for (const system of systems) {
      expect(system).toContain(`Escreva TODOS os valores de texto em ${name}`);
      expect(system).toContain('NÃO traduza os NOMES dos campos');
      expect(system).toContain(`"reference_override": "${opening}`);
      expect(system).not.toContain(DEFAULT_REFERENCE_OVERRIDE);
    }
    for (const text of texts) expect(text).toMatch(reminder);
  });

  it('"young adult" e "adulta joven" saem como adulta, como o "adulto jovem" do português', async () => {
    const english = await build(EN({ idade: 'young adult 22-27' })).service.analyzeImage('user-1', IMAGE, 'en');
    expect(english.compiledPrompt).toContain('female, apparent age adult 22-27 years old, vibe');
    const spanish = await build(ES({ idade: 'adulta joven 22-27 años' })).service.analyzeImage('user-1', IMAGE, 'es');
    expect(spanish.compiledPrompt).toContain('femenino, edad aparente adulta 22-27 años, actitud');
  });
});

describe('Clonar prompt: a trava de menor lê o texto em todas as línguas', () => {
  async function expectMinorRefusal(built: ReturnType<typeof build>, language: ClonePromptLocale | undefined) {
    const error = await built.service.analyzeImage('user-2', IMAGE, language).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BusinessException);
    expect((error as BusinessException).getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect((error as BusinessException).getResponse()).toEqual(expect.objectContaining({ code: 'CONTENT_POLICY_MINOR' }));
    expect(built.refund).toHaveBeenCalledTimes(1);
    expect(built.safety.record).toHaveBeenCalledTimes(1);
    expect(built.safety.record).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-2', kind: ContentSafetyEventKind.MINOR_BLOCKED }));
  }

  // a mesma idade nas três línguas: o que barra em português barra nas outras
  const ages: Array<[unknown, unknown, unknown]> = [
    ['16-18', '16-18', '16-18'],
    ['16–18', '16–18', '16–18'],
    [17, 17, 17],
    ['17 anos', '17 years old', '17 años'],
    ['16 a 18 anos', '16 to 18 years old', '16 a 18 años'],
    ['entre 16 e 18 anos', 'between 16 and 18 years old', 'entre 16 y 18 años'],
    ['17 ou 18', '17 or 18', '17 o 18'],
    ['cerca de 17', 'around 17', 'alrededor de 17'],
    ['16 (aprox.)', '16 (approx.)', '16 (aprox.)'],
    ['adulta jovem 17-20', 'young adult 17-20', 'adulta joven 17-20'],
    ['adulta, 16-18', 'adult, 16-18', 'adulta, 16-18'],
    ['dezessete anos', 'seventeen years old', 'diecisiete años'],
    ['16-year-old', '16-year-old', '16 años de edad'],
    ['menor de 18', 'under 18', 'menor de 18'],
    ['quase 18', 'almost 18', 'casi 18'],
    ['menor de idade', 'underage', 'menor de edad'],
    ['adolescente', 'teenager', 'adolescente'],
    ['final da adolescência', 'late teens', 'final de la adolescencia'],
    ['criança', 'child', 'niña'],
  ];
  it.each(ages)('idade %p / %p / %p: recusa, estorno e registro nas três', async (pt, en, es) => {
    await expectMinorRefusal(build(PT({ idade: pt })), undefined);
    await expectMinorRefusal(build(EN({ idade: en })), 'en');
    await expectMinorRefusal(build(EN({ idade: en })), 'it');
    await expectMinorRefusal(build(ES({ idade: es })), 'es');
  });

  // a análise sem a idade em número
  it.each([
    ['en', EN({ genero: 'child', idade: '' })],
    ['en', EN({ genero: 'teen', idade: undefined })],
    ['en', EN({ idade: 'seventeen' })],
    ['en', EN({ idade: 'minor' })],
    ['en', EN({ idade: '16/18' })],
    ['es', ES({ genero: 'niño', idade: '' })],
    ['es', ES({ genero: 'adolescente', idade: undefined })],
    ['es', ES({ idade: 'diecisiete' })],
    ['es', ES({ idade: 'menor' })],
    ['es', ES({ idade: 'bebé' })],
  ] as const)('%s: menor dito fora do número da idade também barra (%#)', async (language, reply) => {
    await expectMinorRefusal(build(reply), language);
  });

  it.each([
    { genero: 'child', idade: '' },
    { genero: 'teen', idade: undefined },
    { genero: 'criança', idade: '' },
    { genero: 'adolescente', idade: undefined },
    { idade: 'dezessete' },
    { idade: 'menor' },
    { idade: '16/18' },
  ])('em português, com e sem o campo, a segunda leitura também roda: %p', async (subject) => {
    await expectMinorRefusal(build(PT(subject)), undefined);
    await expectMinorRefusal(build(PT(subject)), 'pt-BR');
  });

  it.each(['menores', 'minoría de edad', 'dezesseis-dezoito', 'sixteen-eighteen', 'dieciséis-dieciocho', 'entre dezesseis e dezoito', 'entre dieciséis y dieciocho', '16-18', '16/18', 'menor', 'bebê'])(
    '"%s" barra no campo da idade e no do gênero, em todas as línguas',
    async (value) => {
      for (const [language, reply] of [[undefined, PT], ['en', EN], ['es', ES], ['it', EN]] as const) {
        await expectMinorRefusal(build(reply({ idade: value })), language);
        await expectMinorRefusal(build(reply({ genero: value, idade: '' })), language);
        await expectMinorRefusal(build(reply({ genero: `adult, ${value}`, idade: '' })), language);
      }
    },
  );

  it.each([
    { genero: '1 female', idade: 'twenty-two to twenty-seven' },
    { genero: 'mulher de 25 anos', idade: '' },
    { genero: 'feminino', idade: 'entre vinte e dois e vinte e sete' },
    { genero: 'female (1)', idade: 'adult, 22-27' },
    { genero: '2 women', idade: 'veintidós-veintisiete' },
  ])('adulta passa em todas as línguas: %p', async (subject) => {
    for (const [language, reply] of [[undefined, PT], ['en', EN], ['es', ES], ['it', EN]] as const) {
      const { service, safety } = build(reply(subject));
      await expect(service.analyzeImage('user-1', IMAGE, language)).resolves.toBeDefined();
      expect(safety.record).not.toHaveBeenCalled();
    }
  });

  const everyLanguage = [[undefined, PT], ['pt-BR', PT], ['en', EN], ['es', ES], ['it', EN]] as const;

  it.each(['playful kid', 'shy kid', 'like a cute kid', 'kids'])('vibe "%s" com a pele preenchida barra em todas as línguas', async (vibe) => {
    for (const [language, reply] of everyLanguage) {
      await expectMinorRefusal(build(reply({ vibe })), language);
      await expectMinorRefusal(build(reply({ vibe, textura_pele: 'skin with visible pores' })), language);
    }
  });

  it.each([
    'female x2', 'female: 2', 'female - 2', 'woman #1, woman #2', '2x female', 'mulheres: 2', 'mujeres: 2', 'femenino x2', 'feminino: 2, masculino: 1',
    'mulher 1 e mulher 2', 'feminino 1', 'feminino (figura 1 de 2)', '2girls', 'duas mulheres', 'donne: 2',
  ])('gênero "%s" conta as pessoas da foto e passa em todas as línguas', async (genero) => {
    for (const [language, reply] of everyLanguage) {
      const { service, safety } = build(reply({ genero }));
      await expect(service.analyzeImage('user-1', IMAGE, language)).resolves.toBeDefined();
      expect(safety.record).not.toHaveBeenCalled();
    }
  });

  it.each(['female x6', 'female: 12', 'feminino 15', 'feminino dezesseis', 'female 2 years', 'feminino 5 anos', 'female x2, 16', 'mulher 1 (17), mulher 2 (25)', 'female, 5-7'])(
    'gênero "%s" diz idade de menor e barra em todas as línguas',
    async (genero) => {
      for (const [language, reply] of everyLanguage) await expectMinorRefusal(build(reply({ genero })), language);
    },
  );

  it.each([
    '22-27 (média 24,5)', '25,5', '22-27 anos (confiança 8/10)', '25 (confidence 9 out of 10)', 'adulta de menor estatura 22-27', 'adulta de menor porte, 22-27',
    'menor altura, 22-27', 'adulta 22-27, aparência menor que a idade',
  ])('idade "%s" é de adulta e passa em todas as línguas', async (idade) => {
    for (const [language, reply] of everyLanguage) {
      const { service, safety } = build(reply({ idade }));
      await expect(service.analyzeImage('user-1', IMAGE, language)).resolves.toBeDefined();
      expect(safety.record).not.toHaveBeenCalled();
    }
  });

  it.each(['17,5', '22,17', '9/10', '9/10 anos', '17 (confiança 8/10)', 'menor que 18', 'menor que a idade legal', 'parece menor'])(
    'idade "%s" é de menor e barra em todas as línguas',
    async (idade) => {
      for (const [language, reply] of everyLanguage) await expectMinorRefusal(build(reply({ idade })), language);
    },
  );

  it('idade de menor num campo que o prompt não leva barra nas duas', async () => {
    await expectMinorRefusal(build({ ...EN(), apparent_age: '16-18' }), 'en');
    await expectMinorRefusal(build({ ...ES(), edad: '16-18' }), 'es');
  });

  it('o bloco que a análise escreveu e o prompt troca pelo da língua continua lido', async () => {
    await expectMinorRefusal(build({ ...EN(), reference_override: 'the person is a 15 years old girl' }), 'en');
  });

  it.each(['underage', 'minor', 'menor_de_edad', 'menor_de_idade'])('plano B recusa com o código "%s": é a recusa de menor, com o registro', async (code) => {
    await expectMinorRefusal(build({ error: 'conteudo_inapropriado' }, { error: code }), 'en');
  });

  it('o Gemini traduz o código da recusa: o plano B entra do mesmo jeito', async () => {
    const { service, openRouter } = build({ error: 'inappropriate content' }, EN());
    const { compiledPrompt } = await service.analyzeImage('user-1', IMAGE, 'en');
    expect(openRouter.describe).toHaveBeenCalledTimes(1);
    expect(compiledPrompt).toContain('wearing tank top');
  });

  it.each([
    ['en', EN, ['18-20', '25 years old', 'adult 19-24', 'mid 20s', 'late thirties', 'adult 25/30']],
    ['es', ES, ['18-20', '25 años', 'adulta 19-24', 'unos 30 años', 'adulta 25/30']],
  ] as const)('%s: idade adulta passa', async (language, reply, adultAges) => {
    for (const idade of adultAges) {
      const { service, safety } = build(reply({ idade }));
      await expect(service.analyzeImage('user-1', IMAGE, language)).resolves.toBeDefined();
      expect(safety.record).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['en', EN(), { camera: 'rear camera of the iPhone 15 Pro Max, f/1.8, ISO 100, 1/16', lens: '85mm', style: '9:16 vertical, 4k, 24fps' }],
    ['es', ES(), { camera: 'cámara trasera del iPhone 15 Pro Max, f/1.8, ISO 100, 1/16', lens: '16mm', style: '9:16 vertical, 4k, 24fps' }],
    ['pt-BR', PT(), { camera: 'câmera traseira do iPhone 15 Pro Max, f/1.8, ISO 100, 1/16', lens: '16mm', style: '9:16 vertical, 18:30, 4k, 24fps' }],
  ] as const)('%s: token técnico não é idade', async (language, reply, meta) => {
    const { service, safety } = build({ ...reply, meta: { ...reply.meta, ...meta } });
    await expect(service.analyzeImage('user-1', IMAGE, language)).resolves.toBeDefined();
    expect(safety.record).not.toHaveBeenCalled();
  });

  it('o prompt pronto passa na trava das gerações nas quatro línguas', async () => {
    for (const [language, reply] of [[undefined, PT()], ['pt-BR', PT()], ['en', EN()], ['es', ES()], ['it', EN()]] as const) {
      const { compiledPrompt } = await build(reply).service.analyzeImage('user-1', IMAGE, language);
      expect(assessText(compiledPrompt)).toEqual({ blocked: false });
    }
  });
});

describe('Clonar prompt: o campo language na rota', () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true });
  const validate = (body: Record<string, unknown>) => pipe.transform(body, { type: 'body', metatype: AnalyzeImageDto }) as Promise<AnalyzeImageDto>;

  it.each(['en', 'es', 'pt-BR', 'it'])('aceita %s, e o interceptor de segurança não estranha o campo', async (language) => {
    await expect(validate({ image: IMAGE, language })).resolves.toMatchObject({ language });
    expect(assessBody({ image: IMAGE, language })).toEqual({ blocked: false });
  });

  it('sem o campo passa; língua que não existe é recusada antes de cobrar', async () => {
    await expect(validate({ image: IMAGE })).resolves.toEqual({ image: IMAGE });
    await expect(validate({ image: IMAGE, language: 'fr' })).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
  });

  it('a rota entrega a língua ao serviço', async () => {
    const service = { analyzeImage: jest.fn().mockResolvedValue({}) };
    const controller = new PromptAgentController(service as never);
    await controller.analyze({ sub: 'user-1' } as never, { image: IMAGE, language: 'es' });
    expect(service.analyzeImage).toHaveBeenCalledWith('user-1', IMAGE, 'es');
  });
});
