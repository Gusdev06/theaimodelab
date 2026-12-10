import { validateSync } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { AdminUploadDto } from '../dto/admin-upload.dto';

const erros = (contentType: string) =>
  validateSync(plainToInstance(AdminUploadDto, { filename: 'a.x', folder: 'misc', contentType }));

describe('upload do admin: tipos permitidos (TKT-053)', () => {
  it.each(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif', 'video/mp4', 'video/webm', 'audio/mpeg', 'application/pdf'])(
    'aceita %s',
    (type) => expect(erros(type)).toHaveLength(0),
  );

  it.each(['text/html', 'image/svg+xml', 'application/javascript', 'application/octet-stream', 'image/png; text/html', ''])(
    'recusa "%s"',
    (type) => expect(erros(type)).toHaveLength(1),
  );
});
