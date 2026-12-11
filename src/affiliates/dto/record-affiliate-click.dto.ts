import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

/**
 * Clique mandado pelo servidor dos funis (mesmas regras de código e rede do link /r/CODIGO/rede). O código aceita _ e -
 * porque o cadastro do admin aceita: sem isso, o clique desses afiliados sumiria.
 */
export class RecordAffiliateClickDto {
  @IsString()
  @Matches(/^[A-Z0-9_-]{2,24}$/)
  code: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-z0-9_-]{1,20}$/)
  net?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  lang?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  country?: string;
}
