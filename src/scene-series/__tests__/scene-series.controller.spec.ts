import { NotFoundException, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import { SceneSeriesController } from '../scene-series.controller';
import type { SceneSeriesService } from '../scene-series.service';

function fakeResponse() {
  const headers = new Map<string, string>();
  const res = {
    setHeader: jest.fn((name: string, value: string) => {
      headers.set(name.toLowerCase(), value);
    }),
  };
  return { res: res as unknown as Response, headers };
}

describe('SceneSeriesController · teaser e cache', () => {
  it('imagem pronta = cache público de 24 h', async () => {
    const service = {
      teaser: jest.fn().mockResolvedValue(Buffer.from([0xff, 0xd8, 0xff])),
    };
    const controller = new SceneSeriesController(
      service as unknown as SceneSeriesService,
    );
    const { res, headers } = fakeResponse();
    const file = await controller.teaser('vizinha', 3, res);
    expect(file).toBeInstanceOf(StreamableFile);
    expect(headers.get('cache-control')).toBe('public, max-age=86400');
  });

  it('404 (falha passageira, flag off) sai com no-store, nunca com o cache de 24 h', async () => {
    const service = {
      teaser: jest.fn().mockRejectedValue(new NotFoundException()),
    };
    const controller = new SceneSeriesController(
      service as unknown as SceneSeriesService,
    );
    const { res, headers } = fakeResponse();
    await expect(controller.teaser('vizinha', 3, res)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(headers.get('cache-control')).toBe('no-store');
  });
});
