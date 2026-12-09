import { liteSafePrompt, MAX_LITE_PROMPT_BYTES } from '../providers/seedream-lite.provider';

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

describe('Prompt do Seedream 5 Lite cabe no teto da kie em bytes (09/12)', () => {
  it('prompt em português com acento de 3.817 caracteres sai com até 2.900 bytes e é o começo do original', () => {
    const paragraph = 'Realize uma edição fotográfica utilizando as duas imagens fornecidas, mantendo a iluminação, a pele e a expressão. ';
    const prompt = `  ${paragraph.repeat(40).slice(0, 3817)}  `;
    const cut = liteSafePrompt(prompt);
    expect(bytes(cut)).toBeLessThanOrEqual(MAX_LITE_PROMPT_BYTES);
    expect(bytes(cut)).toBeGreaterThan(MAX_LITE_PROMPT_BYTES - 4);
    expect(prompt.trim().startsWith(cut)).toBe(true);
  });

  it('prompt curto só perde os espaços das pontas', () => {
    expect(liteSafePrompt('  mulher de 30 anos na praia, luz de fim de tarde  ')).toBe('mulher de 30 anos na praia, luz de fim de tarde');
  });

  it('não parte emoji nem acento no meio do corte', () => {
    const cut = liteSafePrompt('😀'.repeat(1000));
    expect(bytes(cut)).toBeLessThanOrEqual(MAX_LITE_PROMPT_BYTES);
    expect(cut).toBe('😀'.repeat(Math.floor(MAX_LITE_PROMPT_BYTES / 4)));
    const accents = liteSafePrompt('ã'.repeat(2000));
    expect(accents).toBe('ã'.repeat(MAX_LITE_PROMPT_BYTES / 2));
  });
});
