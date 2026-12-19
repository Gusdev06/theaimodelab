const MEDIA_TYPE = /^(?:image|video|audio)\/[a-z0-9][a-z0-9.+-]*$/;

/**
 * Tipo gravado no arquivo público. O que o navegador abre como página (html, svg, xml…) vira download: o endereço de mídia é
 * da marca e não pode servir página feita por outra pessoa.
 */
export function storedContentType(declared: string): string {
  const type = declared.split(';')[0].trim().toLowerCase();
  return MEDIA_TYPE.test(type) && !/svg|xml/.test(type) ? type : 'application/octet-stream';
}
