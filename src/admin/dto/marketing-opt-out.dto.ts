import { IsBoolean, IsEmail, IsOptional } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class MarketingOptOutDto {
  @ApiProperty({ description: 'E-mail da pessoa (qualquer caixa; comparado sem diferenciar maiúsculas)', example: 'cliente@exemplo.com' })
  @IsEmail()
  email: string;

  @ApiPropertyOptional({ description: 'true = para de receber marketing (padrão); false = volta a receber', example: true })
  @IsOptional()
  @IsBoolean()
  optOut?: boolean;
}
