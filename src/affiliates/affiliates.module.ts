import { Module } from '@nestjs/common';
import { AffiliatesController } from './affiliates.controller';
import { AffiliateMeController } from './affiliate-me.controller';
import { AffiliatePortalController } from './affiliate-portal.controller';
import { AffiliatePortalService } from './affiliate-portal.service';
import { AffiliateClicksController } from './affiliate-clicks.controller';
import { AffiliateClicksService } from './affiliate-clicks.service';
import { AffiliatesService } from './affiliates.service';
import { PrismaModule } from '../prisma/prisma.module';
import { PaymentsModule } from '../payments/payments.module';
import { EmailModule } from '../email/email.module';

@Module({
  imports: [PrismaModule, PaymentsModule, EmailModule],
  controllers: [AffiliatesController, AffiliateMeController, AffiliatePortalController, AffiliateClicksController],
  providers: [AffiliatesService, AffiliatePortalService, AffiliateClicksService],
  exports: [AffiliatesService],
})
export class AffiliatesModule {}
