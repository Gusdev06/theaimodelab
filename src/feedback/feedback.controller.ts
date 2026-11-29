import {
  Body,
  Controller,
  Get,
  Post,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { FeedbackService } from './feedback.service';
import { SubmitFeedbackDto } from './dto/submit-feedback.dto';
import { CurrentUser, JwtPayload } from '../common/decorators/current-user.decorator';

@ApiTags('feedback')
@ApiBearerAuth()
@Controller('api/v1/feedback')
export class FeedbackController {
  constructor(private readonly feedbackService: FeedbackService) {}

  @Get('reward')
  @ApiOperation({ summary: 'Créditos que o feedback paga (o texto do site lê daqui)' })
  reward() {
    return { credits: this.feedbackService.rewardCredits() };
  }

  @Post()
  @UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
  @ApiOperation({ summary: 'Envia o feedback do usuário e credita bônus' })
  async submit(@CurrentUser() user: JwtPayload, @Body() dto: SubmitFeedbackDto) {
    return this.feedbackService.submit(user.sub, dto);
  }
}
