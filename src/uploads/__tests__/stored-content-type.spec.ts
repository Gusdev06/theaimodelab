import { storedContentType } from '../stored-content-type';

describe('storedContentType', () => {
  it.each([
    ['image/png', 'image/png'], ['image/JPEG', 'image/jpeg'], ['video/quicktime', 'video/quicktime'], ['audio/x-m4a', 'audio/x-m4a'],
    ['image/webp; charset=binary', 'image/webp'],
  ])('mantém mídia: %s', (declared, stored) => expect(storedContentType(declared)).toBe(stored));

  it.each(['text/html', 'image/svg+xml', 'IMAGE/SVG+XML', 'application/xhtml+xml', 'text/xml', 'application/javascript', 'image/', '', 'image/png\r\nx: y', 'text/html;image/png'])(
    'vira download: %s', (declared) => expect(storedContentType(declared)).toBe('application/octet-stream'),
  );
});
