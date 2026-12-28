import { IsIn, IsOptional, IsString, IsNotEmpty, MaxLength } from 'class-validator';
import { CLONE_PROMPT_LOCALES, ClonePromptLocale } from '../clone-prompt-language';

export class AnalyzeImageDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(10_000_000)
  image!: string; // data URL (base64) ou http(s) URL

  /** Língua do prompt clonado. Sem o campo, em português. */
  @IsOptional()
  @IsIn(CLONE_PROMPT_LOCALES)
  language?: ClonePromptLocale;
}
