import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { PendingGrantsService } from './pending-grants.service';
import { HublaWebhookController } from './hubla-webhook.controller';
import { HublaWebhookService } from './hubla-webhook.service';
import { HotmartWebhookController } from './hotmart-webhook.controller';
import { HotmartWebhookService } from './hotmart-webhook.service';
import { GreennWebhookController } from './greenn-webhook.controller';
import { GreennWebhookService } from './greenn-webhook.service';
import { CartpandaWebhookController } from './cartpanda-webhook.controller';
import { CartpandaWebhookService } from './cartpanda-webhook.service';
import { PerfectpayWebhookController } from './perfectpay-webhook.controller';
import { PerfectpayWebhookService } from './perfectpay-webhook.service';
import { CaktoWebhookController } from './cakto-webhook.controller';
import { CaktoWebhookService } from './cakto-webhook.service';
import { NoAccountPurchasesService } from './no-account-purchases.service';
import { NoAccountPurchasesClaimer } from './no-account-purchases.claimer';
import { WebhookLogsModule } from '../webhook-logs/webhook-logs.module';
import { EmailModule } from '../email/email.module';
import { PaymentsModule } from '../payments/payments.module';
import { CheckoutCodesModule } from '../checkout-codes/checkout-codes.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { DeclineFallbackService } from './decline-fallback.service';
import { MiaChatterModule } from '../mia-chatter/mia-chatter.module';
import { RenewalDeclineRecoveryService } from './renewal-decline-recovery.service';

@Module({
  imports: [PrismaModule, WebhookLogsModule, EmailModule, PaymentsModule, CheckoutCodesModule, NotificationsModule, MiaChatterModule],
  controllers: [
    HublaWebhookController,
    HotmartWebhookController,
    GreennWebhookController,
    CartpandaWebhookController,
    PerfectpayWebhookController,
    CaktoWebhookController,
  ],
  providers: [
    PendingGrantsService,
    HublaWebhookService,
    HotmartWebhookService,
    GreennWebhookService,
    CartpandaWebhookService,
    PerfectpayWebhookService,
    CaktoWebhookService,
    NoAccountPurchasesService,
    NoAccountPurchasesClaimer,
    DeclineFallbackService,
    // candy-retencao L04: régua D0/D3/D7 da renovação recusada (RECOVERY_PP_ENABLED=on liga)
    RenewalDeclineRecoveryService,
  ],
  exports: [PendingGrantsService, NoAccountPurchasesClaimer],
})
export class PendingGrantsModule {}
