import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Controller, Get, INestApplication, Post, UseInterceptors } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { FreeGenerationType, Resolution } from '@prisma/client';
import { GenerationsService } from '../generations.service';
import type { GenerateWavespeedImageToVideoDto } from '../dto/videos/generate-wavespeed-image-to-video.dto';
import {
  VOS_SCOPE_STAMP_KEY,
  VosScope,
  currentVosScope,
  permittedScopeOf,
  resolveVosScope,
  runWithVosScope,
  vosScopeStampEnabled,
  withVosScope,
  withVosScopeData,
} from './vos-scope';
import { VosScopeInterceptor } from './vos-scope.interceptor';

/**
 * R49 · OBS-01: carimbo de marca e escopo na geração (`VOS_SCOPE_STAMP`). Desligado, a criação sai idêntica à de hoje.
 */

const FM_URL = 'https://www.funvmake.test';
const fmEnv = (key: string): string | undefined => ({ FUNVMAKE_FRONTEND_URL: FM_URL })[key as 'FUNVMAKE_FRONTEND_URL'];
const noFmEnv = (): string | undefined => undefined;

const WHITE: VosScope = { brand: 'funvmake', permitted_scope: 'commercial_white' };
const TAML: VosScope = { brand: 'taml', permitted_scope: 'taml' };

describe('R49 · OBS-01 · resolveVosScope (marca pelo brand.ts)', () => {
  it.each<[string, Record<string, unknown>, VosScope]>([
    ['Origin da Funvmake', { origin: FM_URL }, WHITE],
    ['Origin da Funvmake sem www', { origin: 'https://funvmake.test' }, WHITE],
    ['Referer da Funvmake', { referer: `${FM_URL}/app/editor` }, WHITE],
    ['x-brand: funvmake (servidor a servidor)', { 'x-brand': 'funvmake' }, WHITE],
    ['Origin da TAML', { origin: 'https://www.theaimodelab.com' }, TAML],
    ['sem Origin nem x-brand', {}, TAML],
    ['x-brand desconhecido', { 'x-brand': 'outra' }, TAML],
  ])('%s', (_name, headers, expected) => {
    expect(resolveVosScope(headers, fmEnv)).toEqual(expected);
  });

  it('sem FUNVMAKE_FRONTEND_URL a Funvmake não existe para a API: tudo é TAML', () => {
    expect(resolveVosScope({ origin: FM_URL, 'x-brand': 'funvmake' }, noFmEnv)).toEqual(TAML);
  });
});

describe('R49 · OBS-01 · chave VOS_SCOPE_STAMP', () => {
  const reader = (value?: string) => ({
    get: (key: string, fallback: string) => (key === VOS_SCOPE_STAMP_KEY && value !== undefined ? value : fallback),
  });

  it('só "on" liga; ausente, off e outras grafias ficam desligadas', () => {
    expect(vosScopeStampEnabled(reader('on'))).toBe(true);
    for (const value of [undefined, 'off', 'true', 'ON', ' on', '1']) {
      expect(vosScopeStampEnabled(reader(value))).toBe(false);
    }
  });
});

describe('R49 · OBS-01 · withVosScope', () => {
  it('fora de um pedido carimbado devolve o MESMO valor (nem cópia)', () => {
    const parameters = { provider: 'kie', seed: 7 };
    expect(currentVosScope()).toBeUndefined();
    expect(withVosScope(parameters)).toBe(parameters);
    expect(withVosScope(undefined)).toBeUndefined();
    const data = { parameters: { unlimited: true } };
    expect(withVosScopeData(data)).toBe(data);
    const empty = {};
    expect(withVosScopeData(empty)).toBe(empty);
  });

  it('dentro do pedido mescla sem perder nada e sem mexer no objeto original', () => {
    const parameters = { provider: 'kie', clothedOnly: true };
    const stamped = runWithVosScope(WHITE, () => withVosScope(parameters));
    expect(stamped).toEqual({ provider: 'kie', clothedOnly: true, vos_scope: WHITE });
    expect(parameters).toEqual({ provider: 'kie', clothedOnly: true });
  });

  it('o carimbo é do servidor: um vos_scope que viesse nos parâmetros é sobrescrito', () => {
    const forged = { vos_scope: { brand: 'taml', permitted_scope: 'taml' } };
    expect(runWithVosScope(WHITE, () => withVosScope(forged))).toEqual({ vos_scope: WHITE });
  });

  it('criação que só grava parameters em alguns casos também leva o carimbo', () => {
    expect(runWithVosScope(TAML, () => withVosScopeData({}))).toEqual({ parameters: { vos_scope: TAML } });
    expect(runWithVosScope(WHITE, () => withVosScopeData({ parameters: { unlimited: true } }))).toEqual({
      parameters: { unlimited: true, vos_scope: WHITE },
    });
  });

  it('o escopo atravessa await (contexto assíncrono do pedido)', async () => {
    const stamped = await runWithVosScope(WHITE, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await Promise.resolve();
      return withVosScope({ a: 1 });
    });
    expect(stamped).toEqual({ a: 1, vos_scope: WHITE });
    expect(currentVosScope()).toBeUndefined();
  });

  it('permittedScopeOf lê sem confiar no formato', () => {
    expect(permittedScopeOf({ vos_scope: WHITE })).toBe('commercial_white');
    for (const value of [null, undefined, 'x', [], {}, { vos_scope: 'commercial_white' }, { vos_scope: { permitted_scope: 1 } }]) {
      expect(permittedScopeOf(value)).toBeNull();
    }
  });
});

@Controller('vos-test')
@UseInterceptors(VosScopeInterceptor)
class ScopeProbeController {
  @Post('create')
  async create(): Promise<unknown> {
    // como o service: vários await antes da criação
    await new Promise((resolve) => setTimeout(resolve, 2));
    await Promise.resolve();
    return { parameters: withVosScope({ provider: 'kie' }) };
  }

  @Get('read')
  read(): unknown {
    return { parameters: withVosScope({ provider: 'kie' }) };
  }
}

describe('R49 · OBS-01 · VosScopeInterceptor (pedido HTTP de verdade no Nest)', () => {
  let app: INestApplication;
  const config: Record<string, string> = {};
  const previousFm = process.env.FUNVMAKE_FRONTEND_URL;

  beforeAll(async () => {
    process.env.FUNVMAKE_FRONTEND_URL = FM_URL;
    const moduleRef = await Test.createTestingModule({
      controllers: [ScopeProbeController],
      providers: [
        VosScopeInterceptor,
        { provide: ConfigService, useValue: { get: (key: string, fallback?: string) => config[key] ?? fallback } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    if (previousFm === undefined) delete process.env.FUNVMAKE_FRONTEND_URL;
    else process.env.FUNVMAKE_FRONTEND_URL = previousFm;
  });

  afterEach(() => {
    delete config[VOS_SCOPE_STAMP_KEY];
  });

  it('chave desligada (padrão): nada é gravado, mesmo vindo da Funvmake', async () => {
    const res = await request(app.getHttpServer()).post('/vos-test/create').set('Origin', FM_URL);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ parameters: { provider: 'kie' } });
  });

  it('chave on, pedido da Funvmake: commercial_white', async () => {
    config[VOS_SCOPE_STAMP_KEY] = 'on';
    const res = await request(app.getHttpServer()).post('/vos-test/create').set('Origin', FM_URL);
    expect(res.body).toEqual({ parameters: { provider: 'kie', vos_scope: WHITE } });
  });

  it('chave on, pedido da TAML ou sem origem: marca TAML', async () => {
    config[VOS_SCOPE_STAMP_KEY] = 'on';
    const taml = await request(app.getHttpServer()).post('/vos-test/create').set('Origin', 'https://www.theaimodelab.com');
    expect(taml.body).toEqual({ parameters: { provider: 'kie', vos_scope: TAML } });
    const bare = await request(app.getHttpServer()).post('/vos-test/create');
    expect(bare.body).toEqual({ parameters: { provider: 'kie', vos_scope: TAML } });
  });

  it('chave on: pedidos seguidos não vazam escopo um para o outro', async () => {
    config[VOS_SCOPE_STAMP_KEY] = 'on';
    const [fm, taml] = await Promise.all([
      request(app.getHttpServer()).post('/vos-test/create').set('Origin', FM_URL),
      request(app.getHttpServer()).post('/vos-test/create').set('Origin', 'https://www.theaimodelab.com'),
    ]);
    expect(fm.body.parameters.vos_scope).toEqual(WHITE);
    expect(taml.body.parameters.vos_scope).toEqual(TAML);
  });

  it('chave on: GET não é carimbado (só a criação por POST)', async () => {
    config[VOS_SCOPE_STAMP_KEY] = 'on';
    const res = await request(app.getHttpServer()).get('/vos-test/read').set('Origin', FM_URL);
    expect(res.body).toEqual({ parameters: { provider: 'kie' } });
  });
});

describe('R49 · OBS-01 · GenerationsService grava o carimbo na criação', () => {
  // mesmo harness da wan-free-on-ltx.spec.ts (generateImageToVideoWavespeed)
  function harness() {
    const prisma = {
      generation: { create: jest.fn(async (args: any) => ({ id: 'gen-ltx', ...args.data })) },
      generationInputImage: { createMany: jest.fn(async () => ({ count: 1 })) },
    };
    const creditsService = {
      getBalance: jest.fn(async () => ({ totalCreditsAvailable: 5_000 })),
      hasFreeGeneration: jest.fn(async (_u: string, _t: FreeGenerationType) => false),
    };
    const service = Object.assign(Object.create(GenerationsService.prototype), {
      prisma,
      creditsService,
      plansService: { calculateGenerationCost: jest.fn(async () => 675) },
      modelsService: { assertActiveBySlug: jest.fn(async () => undefined) },
      generationQueue: { add: jest.fn(async () => undefined) },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
      uploadBase64ImagePublic: jest.fn(async () => 'https://cdn/first.jpg'),
      consumeFreeGenerationOrRollback: jest.fn(async () => undefined),
      debitCredits: jest.fn(async () => undefined),
    }) as GenerationsService;
    return { service, prisma };
  }

  const dto = {
    prompt: 'garrafa girando sobre fundo branco',
    first_frame: 'data:image/jpeg;base64,AAAA',
    resolution: Resolution.RES_720P,
    duration_seconds: 5,
  } as GenerateWavespeedImageToVideoDto;

  it('fora de pedido carimbado (chave off, fila, cron): parâmetros idênticos aos de hoje', async () => {
    const h = harness();
    await h.service.generateImageToVideoWavespeed('u-1', dto);
    expect(h.prisma.generation.create.mock.calls[0][0].data.parameters).toEqual({ provider: 'wavespeed', preset: 'tuned' });
  });

  it.each<[string, VosScope]>([
    ['Funvmake', WHITE],
    ['TAML', TAML],
  ])('pedido carimbado (%s): parameters.vos_scope entra junto com o resto', async (_name, scope) => {
    const h = harness();
    await runWithVosScope(scope, () => h.service.generateImageToVideoWavespeed('u-1', dto));
    expect(h.prisma.generation.create.mock.calls[0][0].data.parameters).toEqual({
      provider: 'wavespeed',
      preset: 'tuned',
      vos_scope: scope,
    });
  });

  it('toda criação de geração do service passa pelo carimbo (nenhuma fica de fora)', () => {
    const source = readFileSync(join(__dirname, '..', 'generations.service.ts'), 'utf8');
    const creates = source.split('this.prisma.generation.create({').slice(1);
    expect(creates.length).toBeGreaterThan(0);
    const unstamped = creates
      .map((body, index) => ({ index, body: body.slice(0, body.indexOf('\n    });')) }))
      .filter(({ body }) => !/withVosScope(Data)?\(/.test(body))
      .map(({ index }) => index);
    expect(unstamped).toEqual([]);
  });

  // Revisão E02-R2: a clonagem de voz criava com o carimbo e logo depois reescrevia `parameters` do zero no update,
  // apagando o vos_scope. Todo update do service que grava `parameters` mescla pelo withVosScope.
  it('nenhum update do service reescreve parameters sem o carimbo (o vos_scope da criação não se perde)', () => {
    const source = readFileSync(join(__dirname, '..', 'generations.service.ts'), 'utf8');
    const marker = 'this.prisma.generation.update(';
    const bodies: string[] = [];
    for (let at = source.indexOf(marker); at !== -1; at = source.indexOf(marker, at + 1)) {
      let depth = 0;
      let end = at + marker.length - 1;
      for (; end < source.length; end++) {
        if (source[end] === '(') depth++;
        else if (source[end] === ')' && --depth === 0) break;
      }
      bodies.push(source.slice(at, end + 1));
    }
    expect(bodies.length).toBeGreaterThan(0);
    const unstamped = bodies
      .filter((body) => /\bparameters\s*:/.test(body) && !/withVosScope(Data)?\(/.test(body))
      .map((body) => body.replace(/\s+/g, ' ').slice(0, 160));
    expect(unstamped).toEqual([]);
  });
});
