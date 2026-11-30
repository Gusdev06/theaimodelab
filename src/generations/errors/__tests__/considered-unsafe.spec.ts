import { ContentSafetyError } from '../content-safety.error';
import { classifyGenerationFailure, GenerationFailureCode } from '../failure-reason';
import { isMinorRefusal } from '../minor-refusal';

describe('"prompt is considered unsafe" do Nano Banana (kie)', () => {
  const failMsg =
    'The provided prompt is considered unsafe and it cannot be used to generate content.';
  const wrapped = `Nano Banana generation failed: ${failMsg}`;
  const previous = process.env.PROVIDER_UNSAFE_PROMPT_RESCUE;

  afterEach(() => {
    if (previous === undefined) delete process.env.PROVIDER_UNSAFE_PROMPT_RESCUE;
    else process.env.PROVIDER_UNSAFE_PROMPT_RESCUE = previous;
  });

  it('chave ligada (padrão): vira bloqueio de conteúdo e aciona o desvio do Unlocked', () => {
    delete process.env.PROVIDER_UNSAFE_PROMPT_RESCUE;
    expect(ContentSafetyError.fromErrorMessage(failMsg)).toBeInstanceOf(ContentSafetyError);
    expect(ContentSafetyError.fromErrorMessage(wrapped)).toBeInstanceOf(ContentSafetyError);
    // o processador classifica com isSafetyRelatedError = true (handleFailure): o usuário vê bloqueio de conteúdo
    expect(classifyGenerationFailure(wrapped, true)).toBe(GenerationFailureCode.CONTENT_SAFETY_BLOCKED);
  });

  it('não é recusa por menor (o desvio segue a guarda de sempre)', () => {
    delete process.env.PROVIDER_UNSAFE_PROMPT_RESCUE;
    expect(isMinorRefusal(new ContentSafetyError(failMsg))).toBe(false);
  });

  it('PROVIDER_UNSAFE_PROMPT_RESCUE=off: comportamento antigo (falha genérica, sem desvio)', () => {
    process.env.PROVIDER_UNSAFE_PROMPT_RESCUE = 'off';
    expect(ContentSafetyError.fromErrorMessage(wrapped)).toBeNull();
    expect(classifyGenerationFailure(wrapped)).toBe(GenerationFailureCode.GENERATION_FAILED);
  });

  it('padrões antigos não dependem da chave', () => {
    process.env.PROVIDER_UNSAFE_PROMPT_RESCUE = 'off';
    expect(
      ContentSafetyError.fromErrorMessage('Nano Banana generation failed: Google declined to generate an image'),
    ).toBeInstanceOf(ContentSafetyError);
  });
});
