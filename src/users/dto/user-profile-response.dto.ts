import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class PlanInfoDto {
  @ApiProperty() slug: string;
  @ApiProperty() name: string;
  @ApiProperty() priceCents: number;
  @ApiProperty() maxConcurrentGenerations: number;
  @ApiProperty() hasWatermark: boolean;
  @ApiProperty() hasApiAccess: boolean;
}

export class CreditInfoDto {
  @ApiProperty() planCreditsRemaining: number;
  @ApiProperty() bonusCreditsRemaining: number;
  @ApiProperty() planCreditsUsed: number;
  @ApiPropertyOptional() periodStart: Date | null;
  @ApiPropertyOptional() periodEnd: Date | null;
}

export class SubscriptionInfoDto {
  @ApiProperty() status: string;
  @ApiProperty() currentPeriodStart: Date;
  @ApiProperty() currentPeriodEnd: Date;
  @ApiProperty() cancelAtPeriodEnd: boolean;
  @ApiPropertyOptional({
    description:
      'Gateway da assinatura (perfectpay, cakto, stripe, asaas, admin). O site só oferece o upgrade direto pelo checkout quando a troca de plano cancela a recorrência antiga sozinha (perfectpay); nos outros, a cliente pagaria duas vezes.',
  })
  paymentProvider?: string | null;
}

export class FirstTouchDto {
  @ApiPropertyOptional({ nullable: true }) utmSource: string | null;
  @ApiPropertyOptional({ nullable: true }) utmMedium: string | null;
  @ApiPropertyOptional({ nullable: true }) utmCampaign: string | null;
  @ApiPropertyOptional({ nullable: true }) utmContent: string | null;
  @ApiPropertyOptional({ nullable: true }) utmTerm: string | null;
}

export class UserProfileResponseDto {
  @ApiProperty() id: string;
  @ApiProperty() email: string;
  @ApiProperty() name: string;
  @ApiPropertyOptional() avatarUrl: string | null;
  @ApiProperty() role: string;
  @ApiProperty() emailVerified: boolean;
  @ApiProperty() createdAt: Date;
  @ApiProperty() hasCompletedOnboarding: boolean;
  @ApiPropertyOptional({ description: "Quando o usuário aceitou o termo de uso do app. Null = ainda não aceitou." })
  termsAcceptedAt: Date | null;
  @ApiPropertyOptional({ description: "Versão do termo aceita (ex: 2026-09-03)." })
  termsVersion: string | null;
  @ApiPropertyOptional({
    nullable: true,
    description:
      'Quando a conta declarou a responsabilidade pelas imagens enviadas (uma vez só). Null = ainda não declarou.',
  })
  imageDeclarationAt: Date | null;
  @ApiPropertyOptional() country: string | null;
  @ApiProperty() locale: string;
  @ApiProperty() currency: string;
  @ApiPropertyOptional() timezone: string | null;
  @ApiPropertyOptional() plan: PlanInfoDto | null;
  @ApiPropertyOptional() credits: CreditInfoDto | null;
  @ApiPropertyOptional() subscription: SubscriptionInfoDto | null;
  @ApiProperty() feedbackSubmitted: boolean;
  @ApiProperty({ description: 'true se o usuário já cadastrou CPF/CNPJ em alguma compra PIX anterior' })
  hasTaxIdOnFile: boolean;
  @ApiPropertyOptional({
    description:
      'CPF/CNPJ salvo do usuário com mascara aplicada (ex: •••.•••.•••-12). Null se não tiver.',
  })
  taxIdMasked: string | null;
  @ApiPropertyOptional({
    type: () => FirstTouchDto,
    nullable: true,
    description:
      'Só com ME_FIRST_TOUCH=on: UTM gravada no cadastro (1º toque). Null = cadastro sem UTM. Ausente = flag desligada.',
  })
  firstTouch?: FirstTouchDto | null;
}
