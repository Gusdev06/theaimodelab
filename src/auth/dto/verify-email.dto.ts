import { IsEmail, IsOptional, IsString, IsNotEmpty, Length, Matches } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { coded } from '../../common/i18n/coded-validation';

export class VerifyEmailDto {
  @ApiProperty({
    example: '123456',
    description: 'Código de 6 dígitos recebido por email',
  })
  @IsString(coded('CODE_REQUIRED'))
  @IsNotEmpty(coded('CODE_REQUIRED'))
  @Length(6, 6, coded('CODE_LENGTH'))
  @Matches(/^\d{6}$/, coded('CODE_DIGITS'))
  code: string;

  @ApiPropertyOptional({ description: 'Conta que está confirmando; com ele o código só vale para essa conta' })
  @IsOptional()
  @IsEmail({}, coded('EMAIL_INVALID'))
  email?: string;
}
