import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { AdminService } from './admin.service';
import { CurrentUser } from '../common/decorators';
import { UploadsService } from '../uploads/uploads.service';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { PaginationDto } from '../common/dto/pagination.dto';
import { ListUsersQueryDto } from './dto/list-users-query.dto';
import { ListGenerationsQueryDto } from './dto/list-generations-query.dto';
import { ListUserTransactionsQueryDto } from './dto/list-user-transactions-query.dto';
import { ListUserPaymentsQueryDto } from './dto/list-user-payments-query.dto';
import { UpdateFxDto } from './dto/update-fx.dto';
import { ListPromptTemplatesQueryDto } from './dto/list-prompt-templates-query.dto';
import { AdjustCreditsDto } from './dto/adjust-credits.dto';
import { AdjustFreeGenerationsDto } from './dto/adjust-free-generations.dto';
import { ToggleUserStatusDto } from './dto/toggle-user-status.dto';
import { MarketingOptOutDto } from './dto/marketing-opt-out.dto';
import { ChangeUserPlanDto } from './dto/change-user-plan.dto';
import { AdminStatsResponseDto } from './dto/admin-stats-response.dto';
import { DateRangeDto } from './dto/date-range.dto';
import { AdminUploadDto } from './dto/admin-upload.dto';
import { CreatePromptSectionDto } from './dto/create-prompt-section.dto';
import { UpdatePromptSectionDto } from './dto/update-prompt-section.dto';
import { CreatePromptCategoryDto } from './dto/create-prompt-category.dto';
import { UpdatePromptCategoryDto } from './dto/update-prompt-category.dto';
import { CreatePromptTemplateDto } from './dto/create-prompt-template.dto';
import { UpdatePromptTemplateDto } from './dto/update-prompt-template.dto';
import { ToggleModelDto } from './dto/toggle-model.dto';
import { AdminThrottle } from '../common/decorators/admin-throttle.decorator';

@ApiTags('admin')
@ApiBearerAuth()
@AdminThrottle()
@Controller('api/v1/admin')
@UseGuards(RolesGuard)
@Roles('ADMIN')
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly uploadsService: UploadsService,
  ) {}

  @Get('stats')
  @ApiOperation({ summary: 'Dashboard de estatísticas do admin' })
  @ApiResponse({ status: 200, type: AdminStatsResponseDto })
  async getStats() {
    return this.adminService.getStats();
  }

  @Get('stats/financial')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Estatísticas financeiras (MRR, receita, margem)' })
  async getFinancialStats(@Query() dto: DateRangeDto) {
    return this.adminService.getFinancialStats(dto.days);
  }

  @Get('stats/users')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Estatísticas de usuários (novos, distribuição, churn)' })
  async getUserStats(@Query() dto: DateRangeDto) {
    return this.adminService.getUserStats(dto.days);
  }

  @Get('stats/usage')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Estatísticas de uso (gerações, processamento, erros)' })
  async getUsageStats(@Query() dto: DateRangeDto) {
    return this.adminService.getUsageStats(dto.days);
  }

  @Get('stats/credits')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Estatísticas de créditos (consumo, alocação, reembolsos)' })
  async getCreditStats(@Query() dto: DateRangeDto) {
    return this.adminService.getCreditStats(dto.days);
  }

  @Get('stats/health')
  @ApiOperation({ summary: 'Saúde do sistema (filas, erros, alertas)' })
  async getHealthStats() {
    return this.adminService.getHealthStats();
  }

  @Get('stats/business-health')
  @ApiOperation({ summary: 'Saúde do negócio: receita, vendas, renovações, cadastros e uso por dia/semana/mês' })
  async getBusinessHealth() {
    return this.adminService.getBusinessHealth();
  }

  @Get('attribution')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Atribuição de cadastros por campanha/criativo (UTMs do cadastro)' })
  async getAttributionStats(@Query() dto: DateRangeDto) {
    return this.adminService.getAttributionStats(dto.days);
  }

  @Get('users')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Lista todos os usuários (paginado, busca)' })
  async getUsers(@Query() query: ListUsersQueryDto) {
    return this.adminService.getUsers(query);
  }

  @Get('users/:id')
  @ApiOperation({ summary: 'Detalhes de um usuário' })
  async getUserById(@Param('id') id: string) {
    return this.adminService.getUserById(id);
  }

  @Patch('users/:id/status')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Ativar ou desativar um usuário' })
  async toggleUserStatus(
    @Param('id') id: string,
    @Body() dto: ToggleUserStatusDto,
  ) {
    await this.adminService.toggleUserStatus(id, dto.isActive);
    const status = dto.isActive ? 'ativado' : 'desativado';
    return { success: true, message: `Usuário ${status} com sucesso` };
  }

  @Post('users/marketing-opt-out')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Descadastro de marketing por e-mail (pedido da pessoa no suporte)' })
  async setMarketingOptOut(@Body() dto: MarketingOptOutDto) {
    const { count } = await this.adminService.setMarketingOptOut(dto.email, dto.optOut ?? true);
    return { success: true, count };
  }

  @Delete('users/:id')
  @ApiOperation({ summary: 'Excluir um usuário permanentemente' })
  @ApiResponse({
    status: 409,
    description:
      'ACCOUNT_LEGAL_HOLD: conta sob guarda legal (denúncia ou bloqueio por menor de idade). A exclusão definitiva ' +
      'apagaria a evidência; use "Excluir dados (LGPD)" (POST users/:id/erase)',
  })
  async deleteUser(@Param('id') id: string) {
    await this.adminService.deleteUser(id);
    return { success: true, message: 'Usuário excluído com sucesso' };
  }

  @Patch('users/:id/credits')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Ajuste manual de créditos de um usuário' })
  async adjustCredits(
    @Param('id') id: string,
    @Body() dto: AdjustCreditsDto,
    @CurrentUser('sub') adminId: string,
  ) {
    await this.adminService.adjustCredits(id, dto.amount, dto.description, adminId);
    return { success: true, message: 'Créditos ajustados com sucesso' };
  }

  @Patch('users/:id/free-generations')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Ajustar gerações gratuitas de um tipo específico para um usuário' })
  async adjustFreeGenerations(
    @Param('id') id: string,
    @Body() dto: AdjustFreeGenerationsDto,
  ) {
    // C3: aceita sale_code e saleCode (a verificação pediu o camelCase; sale_code tem preferência)
    const claim = await this.adminService.adjustFreeGenerations(
      id,
      dto.type,
      dto.amount,
      dto.sale_code ?? dto.saleCode,
      dto.product_code ?? dto.productCode,
    );
    if (claim !== 'apply') {
      // C3: venda já entregue (ou guardada) pelo webhook: nada gravado, sem erro para o reforço não repetir
      return { success: true, skipped: claim, message: `Gerações gratuitas (${dto.type}) não alteradas: ${claim}` };
    }
    return { success: true, message: `Gerações gratuitas (${dto.type}) ajustadas com sucesso` };
  }

  @Patch('users/:id/plan')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Alterar plano de um usuário' })
  async changeUserPlan(
    @Param('id') id: string,
    @Body() dto: ChangeUserPlanDto,
  ) {
    await this.adminService.changeUserPlan(id, dto.planSlug);
    return { success: true, message: `Plano alterado para "${dto.planSlug}" com sucesso` };
  }

  @Get('users/:id/generations')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Lista gerações de um usuário específico' })
  async getUserGenerations(
    @Param('id') id: string,
    @Query() pagination: PaginationDto,
  ) {
    return this.adminService.getUserGenerations(id, pagination);
  }

  @Get('users/:id/transactions')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Extrato de créditos de um usuário (paginado, filtro de tipo e período, com resumo)' })
  @ApiResponse({ status: 200, description: '{ data, meta, summary: { spent, received, net } }' })
  @ApiResponse({ status: 404, description: 'Usuário não encontrado' })
  async getUserTransactions(
    @Param('id') id: string,
    @Query() query: ListUserTransactionsQueryDto,
  ) {
    return this.adminService.getUserTransactions(id, query);
  }

  @Get('users/:id/payments')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Pagamentos de um usuário (paginado, filtro de status)' })
  @ApiResponse({ status: 200, description: '{ data, meta }' })
  @ApiResponse({ status: 404, description: 'Usuário não encontrado' })
  async getUserPayments(
    @Param('id') id: string,
    @Query() query: ListUserPaymentsQueryDto,
  ) {
    return this.adminService.getUserPayments(id, query);
  }

  @Get('settings/fx')
  @ApiOperation({ summary: 'Câmbio USD→BRL usado nas estatísticas consolidadas' })
  async getFxSetting() {
    return this.adminService.getFxSetting();
  }

  @Patch('settings/fx')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Atualiza o câmbio USD→BRL (app_settings.fx_usd_brl)' })
  @ApiResponse({ status: 400, description: 'Câmbio fora de (0, 100)' })
  async updateFxSetting(@Body() dto: UpdateFxDto) {
    return this.adminService.updateFxSetting(dto.fxUsdBrl);
  }

  @Get('generations/providers')
  @ApiOperation({ summary: 'Contagem de gerações por provider (theaimodelab vs nano-banana)' })
  async getProviderStats() {
    return this.adminService.getProviderStats();
  }

  @Get('generations/models')
  @ApiOperation({ summary: 'Lista os modelos distintos usados em gerações (filtros)' })
  async getGenerationModels() {
    return this.adminService.getGenerationModels();
  }

  @Get('generations')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Lista todas as gerações (monitoramento)' })
  async getGenerations(@Query() query: ListGenerationsQueryDto) {
    return this.adminService.getGenerations(query);
  }

  @Post('upload')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Gera URL pré-assinada para upload de assets do admin (landing page, galeria, etc.)' })
  async generateAdminUploadUrl(@Body() dto: AdminUploadDto) {
    const sanitizedFilename = dto.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
    const { uploadUrl, fileKey } = await this.uploadsService.generatePresignedUrl({
      filename: sanitizedFilename,
      contentType: dto.contentType as any,
      purpose: `admin_assets/${dto.folder}` as any,
    });
    const publicUrl = this.uploadsService.getPublicUrl(fileKey);
    return { uploadUrl, fileKey, publicUrl };
  }

  // ===== PROMPT MANAGEMENT =====

  @Get('prompts')
  @ApiOperation({ summary: 'Lista todas as seções de prompts (admin)' })
  async getPromptSections() {
    return this.adminService.getPromptSections();
  }

  @Get('prompts/sections-light')
  @ApiOperation({ summary: 'Seções + categorias com contagem de prompts (leve)' })
  async getPromptSectionsLight() {
    return this.adminService.getPromptSectionsLight();
  }

  @Get('prompts/templates')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Lista paginada de prompt templates com filtros' })
  async getPromptTemplates(@Query() query: ListPromptTemplatesQueryDto) {
    return this.adminService.getPromptTemplates(query);
  }

  @Post('prompts/sections')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Cria nova seção de prompts' })
  async createPromptSection(@Body() dto: CreatePromptSectionDto) {
    return this.adminService.createPromptSection(dto);
  }

  @Patch('prompts/sections/:id')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Atualiza seção de prompts' })
  async updatePromptSection(@Param('id') id: string, @Body() dto: UpdatePromptSectionDto) {
    return this.adminService.updatePromptSection(id, dto);
  }

  @Delete('prompts/sections/:id')
  @ApiOperation({ summary: 'Remove seção de prompts' })
  async deletePromptSection(@Param('id') id: string) {
    return this.adminService.deletePromptSection(id);
  }

  @Post('prompts/categories')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Cria nova categoria dentro de uma seção' })
  async createPromptCategory(@Body() dto: CreatePromptCategoryDto) {
    return this.adminService.createPromptCategory(dto);
  }

  @Patch('prompts/categories/:id')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Atualiza categoria de prompts' })
  async updatePromptCategory(@Param('id') id: string, @Body() dto: UpdatePromptCategoryDto) {
    return this.adminService.updatePromptCategory(id, dto);
  }

  @Delete('prompts/categories/:id')
  @ApiOperation({ summary: 'Remove categoria de prompts' })
  async deletePromptCategory(@Param('id') id: string) {
    return this.adminService.deletePromptCategory(id);
  }

  @Post('prompts/templates')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Cria novo prompt template' })
  async createPromptTemplate(@Body() dto: CreatePromptTemplateDto) {
    return this.adminService.createPromptTemplate(dto);
  }

  @Patch('prompts/templates/:id')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Atualiza prompt template' })
  async updatePromptTemplate(@Param('id') id: string, @Body() dto: UpdatePromptTemplateDto) {
    return this.adminService.updatePromptTemplate(id, dto);
  }

  @Delete('prompts/templates/:id')
  @ApiOperation({ summary: 'Remove prompt template' })
  async deletePromptTemplate(@Param('id') id: string) {
    return this.adminService.deletePromptTemplate(id);
  }

  // ===== AI MODELS =====

  @Get('models')
  @ApiOperation({ summary: 'Lista todos os modelos de IA (admin)' })
  async listModels() {
    return this.adminService.listAllModels();
  }

  @Patch('models/:id/toggle')
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Ativa ou desativa um modelo de IA' })
  async toggleModel(
    @Param('id') id: string,
    @Body() dto: ToggleModelDto,
  ) {
    await this.adminService.toggleModelStatus(id, dto.isActive, dto.statusMessage);
    const status = dto.isActive ? 'ativado' : 'desativado';
    return { success: true, message: `Modelo ${status} com sucesso` };
  }

}
