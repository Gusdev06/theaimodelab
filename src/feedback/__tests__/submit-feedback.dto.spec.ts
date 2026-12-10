import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { SubmitFeedbackDto } from '../dto/submit-feedback.dto';

const erros = (goal: string) =>
  validateSync(
    plainToInstance(SubmitFeedbackDto, {
      nps: 10,
      rating: 5,
      goal,
      goalOther: goal === 'outro' ? 'qualquer coisa' : undefined,
      features: ['imagens'],
      highlight: 'texto com mais de dez letras',
      improve: 'texto com mais de dez letras',
      wishlist: 'texto com mais de dez letras',
    }),
  );

describe('objetivos da pesquisa de feedback', () => {
  it.each(['tiktok-shop', 'canal', 'ads', 'agencia', 'outro', 'conteudo-18', 'foto-sem-censura', 'video-sem-censura'])(
    'aceita %s',
    (goal) => expect(erros(goal)).toHaveLength(0),
  );

  it('objetivo desconhecido continua recusado', () => {
    expect(erros('inventado')).toHaveLength(1);
  });
});
