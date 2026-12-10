import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR, DiscoveryModule } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { BullModule } from '@nestjs/bullmq';
import {
  AcceptLanguageResolver,
  HeaderResolver,
  I18nModule,
  QueryResolver,
} from 'nestjs-i18n';
import * as path from 'path';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { PlansModule } from './plans/plans.module';
import { CheckoutCodesModule } from './checkout-codes/checkout-codes.module';
import { UsersModule } from './users/users.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { CustomThrottlerGuard } from './common/guards/throttle.guard';
import { UploadsModule } from './uploads/uploads.module';
import { WebhookLogsModule } from './webhook-logs/webhook-logs.module';
import { CreditsModule } from './credits/credits.module';
import { SubscriptionsModule } from './subscriptions/subscriptions.module';
import { AdminModule } from './admin/admin.module';
import { AdminAuditInterceptor } from './admin/admin-audit.interceptor';
import { CronModule } from './cron/cron.module';
import { PaymentsModule } from './payments/payments.module';
import { GenerationsModule } from './generations/generations.module';
import { GalleryModule } from './gallery/gallery.module';
import { FoldersModule } from './folders/folders.module';
import { VideoEditorModule } from './video-editor/video-editor.module';
import { PromptEnhancerModule } from './prompt-enhancer/prompt-enhancer.module';
import { PromptAgentModule } from './prompt-agent/prompt-agent.module';
import { AgentModule } from './agent/agent.module';
import { AffiliatesModule } from './affiliates/affiliates.module';
import { ReferralsModule } from './referrals/referrals.module';
import { PromptsModule } from './prompts/prompts.module';
import { PromptPostsModule } from './prompt-posts/prompt-posts.module';
import { ModelsModule } from './models/models.module';
import { PendingGrantsModule } from './pending-grants/pending-grants.module';
import { FeedbackModule } from './feedback/feedback.module';
import { RewardsModule } from './rewards/rewards.module';
import { AnnouncementsModule } from './announcements/announcements.module';
import { VoicesModule } from './voices/voices.module';
import { InworldVoicesModule } from './inworld-voices/inworld-voices.module';
import { AdminEmailsModule } from './admin-emails/admin-emails.module';
import { ResendWebhooksModule } from './resend-webhooks/resend-webhooks.module';
import { EmailPreferencesModule } from './email-preferences/email-preferences.module';
import { AvatarsModule } from './avatars/avatars.module';
import { UnlimitedModule } from './unlimited/unlimited.module';
import { WorkspacesModule } from './workspaces/workspaces.module';
import { CommunityModule } from './community/community.module';
import { NotificationsModule } from './notifications/notifications.module';
// candy-retencao (24/11): modelo esperando (L10), lembrete antes de renovar (L17), cartão de fidelidade (L27)
import { RetencaoModule } from './retencao/retencao.module';
import { parseRedisConfig } from './common/redis-config';
import { MetaModule } from './meta/meta.module';
import { MarketingLeadsModule } from './marketing-leads/marketing-leads.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { ContentSafetyModule } from './content-safety/content-safety.module';
import { ReportsModule } from './reports/reports.module';
import { InflightRunsModule } from './shutdown/inflight-runs.module';
// candy-series: séries com cadeado nos Reels (SCENE_SERIES_ENABLED, padrão desligado)
import { SceneSeriesModule } from './scene-series/scene-series.module';
import { MiaChatterModule } from './mia-chatter/mia-chatter.module';
import { GracefulShutdownService } from './shutdown/graceful-shutdown.service';
// candy-superficies (24/11): prova social real (L14), paywall de curiosidade (L02) e Web Push (L16), tudo desligado por env
import { PublicStatsModule } from './public-stats/public-stats.module';
import { CuriosityLockModule } from './curiosity-lock/curiosity-lock.module';
import { WebPushModule } from './web-push/web-push.module';


@Module({
  imports: [
    ContentSafetyModule,
    ReportsModule,
    ConfigModule.forRoot({
      isGlobal: true,
    }),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const { host, port, password, username, db } = parseRedisConfig(
          config.getOrThrow<string>('REDIS_URL'),
          config.get<string>('REDIS_DB'),
        );
        return {
          connection: { host, port, password, username, db },
        };
      },
    }),
    ThrottlerModule.forRoot({
      throttlers: [
        {
          name: 'default',
          ttl: 60000,
          limit: 30,
        },
      ],
    }),
    I18nModule.forRoot({
      fallbackLanguage: 'pt-BR',
      fallbacks: {
        'en-*': 'en',
        'pt-*': 'pt-BR',
        'es-*': 'es',
      },
      loaderOptions: {
        path: path.join(__dirname, '/i18n/'),
        watch: process.env.NODE_ENV !== 'production',
      },
      resolvers: [
        new QueryResolver(['lang', 'locale']),
        new HeaderResolver(['x-lang']),
        AcceptLanguageResolver,
      ],
      typesOutputPath: path.join(process.cwd(), 'src/generated/i18n.generated.ts'),
    }),
    PrismaModule,
    AuthModule,
    PlansModule,
    CheckoutCodesModule,
    UsersModule,
    UploadsModule,
    WebhookLogsModule,
    CreditsModule,
    SubscriptionsModule,
    AdminModule,
    CronModule,
    PaymentsModule,
    GenerationsModule,
    GalleryModule,
    PromptsModule,
    PromptPostsModule,
    FoldersModule,
    VideoEditorModule,
    PromptEnhancerModule,
    PromptAgentModule,
    AgentModule,
    AffiliatesModule,
    ReferralsModule,
    ModelsModule,
    PendingGrantsModule,
    FeedbackModule,
    RewardsModule,
    AnnouncementsModule,
    VoicesModule,
    InworldVoicesModule,
    WorkspacesModule,
    CommunityModule,
    NotificationsModule,
    RetencaoModule,
    AdminEmailsModule,
    ResendWebhooksModule,
    EmailPreferencesModule,
    AvatarsModule,
    UnlimitedModule,
    MetaModule,
    MarketingLeadsModule,
    AnalyticsModule,
    DiscoveryModule,
    InflightRunsModule,
    SceneSeriesModule,
    // candy-chatter (L20): Mia Chatter na Fanvue; MIA_CHATTER_ENABLED off = rotas 404 e cron parado
    MiaChatterModule,
    PublicStatsModule,
    CuriosityLockModule,
    WebPushModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // No módulo raiz de propósito: o onModuleDestroy dele roda antes dos outros (TKT-306).
    GracefulShutdownService,
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: CustomThrottlerGuard,
    },
    {
      provide: APP_INTERCEPTOR,
      useClass: AdminAuditInterceptor,
    },
  ],
})
export class AppModule { }
