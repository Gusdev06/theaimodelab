import { Controller, Get, NotFoundException, Param, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiParam,
  ApiQuery,
} from '@nestjs/swagger';
import { PromptsService } from './prompts.service';
import {
  PromptSectionDto,
  PromptSectionsResponseDto,
  PromptTemplateDto,
} from './dto/prompt-response.dto';
import { Public } from '../common/decorators/public.decorator';
import {
  MaybeAuthenticatedRequest,
  OptionalAuthWhenFlag,
  viewerOf,
} from '../common/guards/optional-jwt-when-flag.guard';
import { applyPrivateCacheHeaders } from '../common/http/private-response';
import { isAdultSectionSlug, isWhiteCatalog } from '../common/white-catalog';
import {
  gateSearchForAnonymous,
  gateSectionForAnonymous,
  gateSectionsForAnonymous,
  PROMPTS_TEXT_GATE_ENV,
  PromptTextGateConfig,
  readPromptTextGate,
} from './prompt-text-gate';

/**
 * Gate do texto (PROMPTS_TEXT_GATE=on): anônimo recebe o texto inteiro só dos primeiros prompts de cada seção; conta
 * logada recebe tudo. Desligado, as respostas saem exatamente como antes. A máscara roda depois do serviço, sobre cópia.
 */
function anonymousGate(
  req: MaybeAuthenticatedRequest | undefined,
  res: Response | undefined,
): PromptTextGateConfig | null {
  const gate = readPromptTextGate();
  if (!gate.enabled) return null;
  applyPrivateCacheHeaders(res);
  return viewerOf(req).userId ? null : gate;
}

@ApiTags('prompts')
@Controller('api/v1/prompts')
export class PromptsController {
  constructor(private readonly promptsService: PromptsService) {}

  @Public()
  @OptionalAuthWhenFlag(PROMPTS_TEXT_GATE_ENV)
  @Get()
  @ApiOperation({ summary: 'Lista todas as secoes com categorias e prompts' })
  @ApiResponse({
    status: 200,
    description: 'Secoes retornadas com sucesso',
    type: PromptSectionsResponseDto,
  })
  async getAllSections(
    @Req() req?: MaybeAuthenticatedRequest,
    @Res({ passthrough: true }) res?: Response,
    @Query('catalog') catalog?: unknown,
  ): Promise<PromptSectionsResponseDto> {
    const all = await this.promptsService.getAllSections();
    const sections = isWhiteCatalog(catalog) ? all.filter((section) => !isAdultSectionSlug(section.slug)) : all;
    const gate = anonymousGate(req, res);
    if (!gate) return { sections };
    return {
      sections: gateSectionsForAnonymous<PromptTemplateDto, PromptSectionDto>(
        sections,
        gate.fullPerSection,
      ),
    };
  }

  @Public()
  @OptionalAuthWhenFlag(PROMPTS_TEXT_GATE_ENV)
  @Get('search')
  @ApiOperation({ summary: 'Busca prompts por titulo ou conteudo' })
  @ApiQuery({
    name: 'q',
    required: true,
    description: 'Termo de busca',
    example: 'moda',
  })
  @ApiResponse({
    status: 200,
    description: 'Resultados da busca',
    type: [PromptTemplateDto],
  })
  async searchPrompts(
    @Query('q') query: string,
    @Req() req?: MaybeAuthenticatedRequest,
    @Res({ passthrough: true }) res?: Response,
    @Query('catalog') catalog?: unknown,
  ): Promise<PromptTemplateDto[]> {
    const gate = anonymousGate(req, res);
    const results = await this.promptsService.searchPrompts(query || '', {
      titleOnly: gate !== null,
      ...(isWhiteCatalog(catalog) && { whiteOnly: true }),
    });
    if (!gate) return results;
    return gateSearchForAnonymous(results);
  }

  @Public()
  @OptionalAuthWhenFlag(PROMPTS_TEXT_GATE_ENV)
  @Get(':slug')
  @ApiOperation({ summary: 'Retorna uma secao pelo slug' })
  @ApiParam({
    name: 'slug',
    description: 'Slug unico da secao',
    example: 'moda-feminina',
  })
  @ApiResponse({
    status: 200,
    description: 'Secao retornada com sucesso',
    type: PromptSectionDto,
  })
  @ApiResponse({
    status: 404,
    description: 'Secao nao encontrada',
  })
  async getSectionBySlug(
    @Param('slug') slug: string,
    @Req() req?: MaybeAuthenticatedRequest,
    @Res({ passthrough: true }) res?: Response,
    @Query('catalog') catalog?: unknown,
  ): Promise<PromptSectionDto> {
    if (isWhiteCatalog(catalog) && isAdultSectionSlug(slug)) {
      // mesma mensagem da seção que não existe (PromptsService)
      throw new NotFoundException(`Secao com slug "${slug}" nao encontrada`);
    }
    const section = await this.promptsService.getSectionBySlug(slug);
    const gate = anonymousGate(req, res);
    if (!gate) return section;
    return gateSectionForAnonymous<PromptTemplateDto, PromptSectionDto>(
      section,
      gate.fullPerSection,
    );
  }
}
