import { ApiProperty } from '@nestjs/swagger';

export class RescueHintResponseDto {
  @ApiProperty({
    description:
      'Abrir o gerador já no Unlocked 2K: o usuário teve 2 ou mais gerações refeitas pelo resgate (sem-censura-fallback) nos últimos 7 dias. false com RESCUE_TO_UNLOCKED=off.',
  })
  suggestUnlocked!: boolean;

  @ApiProperty({
    description: 'Resgates concluídos nos últimos 7 dias (0 com RESCUE_TO_UNLOCKED=off, que não consulta o banco).',
  })
  count!: number;
}
