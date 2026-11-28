import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/** Para onde a Fanvue devolve a cliente depois do OAuth: só caminho do próprio site (nunca outro domínio). */
export class ConnectMiaChatterDto {
  @ApiPropertyOptional({ example: '/x/models/abc?tab=ppv' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  @Matches(/^\/(?!\/)[A-Za-z0-9/_\-.~?=&%+]*$/)
  returnPath?: string;
}
