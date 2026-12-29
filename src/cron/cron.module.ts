import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { SubscriptionRenewalService } from './subscription-renewal.service';
import { GalleryCleanupService } from './gallery-cleanup.service';
import { StuckGenerationsService } from './stuck-generations.service';
import { PaymentRecoveryCampaignService } from './payment-recovery-campaign.service';
import { PixAutoBillingService } from './pix-auto-billing.service';
import { PerfectpaySubscriptionExpiryService } from './perfectpay-subscription-expiry.service';
import { OnboardingSequenceService } from './onboarding-sequence.service';
import { LifecycleEmailsService } from './lifecycle-emails.service';
import { FirstGenerationEmailsService } from './first-generation-emails.service';
import { AnnualCreditsRefillService } from './annual-credits-refill.service';
import { CronLoggerService } from './cron-logger.service';
import { ReferralRewardsService } from './referral-rewards.service';
import { PrepaidExpiryNoticesService } from './prepaid-expiry-notices.service';
import { UploadsModule } from '../uploads/uploads.module';
import { EmailModule } from '../email/email.module';
import { PaymentsModule } from '../payments/payments.module';
import { PrismaModule } from '../prisma/prisma.module';
import { SettingsModule } from '../settings/settings.module';
import { ReferralsModule } from '../referrals/referrals.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { CreditsModule } from '../credits/credits.module';

@Module({
  imports: [ScheduleModule.forRoot(), UploadsModule, EmailModule, PaymentsModule, PrismaModule, SettingsModule, ReferralsModule, NotificationsModule, CreditsModule],
  providers: [
    CronLoggerService,
    SubscriptionRenewalService,
    GalleryCleanupService,
    StuckGenerationsService,
    PaymentRecoveryCampaignService,
    PixAutoBillingService,
    PerfectpaySubscriptionExpiryService,
    OnboardingSequenceService,
    LifecycleEmailsService,
    FirstGenerationEmailsService,
    AnnualCreditsRefillService,
    ReferralRewardsService,
    PrepaidExpiryNoticesService,
  ],
  exports: [CronLoggerService],
})
export class CronModule {}
