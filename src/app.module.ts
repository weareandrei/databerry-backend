import { AdminModule } from './admin/admin.module'
import { PolarRevenueModule } from './polar-revenue/polar-revenue.module'
import { Module } from '@nestjs/common'
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, APP_PIPE } from '@nestjs/core'
import { ScheduleModule } from '@nestjs/schedule'
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler'
import { SentryGlobalFilter, SentryModule as ErrorTrackingModule } from '@sentry/nestjs/setup'
import { LoggerModule } from 'nestjs-pino'
import { loggerConfig } from './common/logging/logger.config'
import { QueryParamsPipe } from './common/validation/query-params.pipe'
import { HealthModule } from './health/health.module'
import { SupabaseModule } from './supabase/supabase.module'
import { DbModule } from './db/db.module'
import { JobsModule } from './jobs/jobs.module'
import { ProjectsModule } from './projects/projects.module'
import { FoldersModule } from './folders/folders.module'
import { ConnectionsModule } from './connections/connections.module'
import { AccountsModule } from './accounts/accounts.module'
import { ViewsModule } from './views/views.module'
import { WebhooksModule } from './webhooks/webhooks.module'
import { StripeModule } from './stripe/stripe.module'
import { CalendlyModule } from './calendly/calendly.module'
import { GoogleAnalyticsModule } from './google-analytics/google-analytics.module'
// Foxpanel's Sentry *integration* (OAuth + views).
import { SentryModule } from './sentry/sentry.module'
import { VercelModule } from './vercel/vercel.module'
import { SchedulerModule } from './scheduler/scheduler.module'
import { UserSettingsModule } from './user-settings/user-settings.module'
import { ProjectSettingsModule } from './project-settings/project-settings.module'
import { ProjectOverviewModule } from './project-overview/project-overview.module'
import { DecisionsModule } from './decisions/decisions.module'
import { ChatModule } from './chat/chat.module'
import { ContactModule } from './contact/contact.module'
import { FeedbackModule } from './feedback/feedback.module'
import { SuggestionsModule } from './suggestions/suggestions.module'
import { PeopleModule } from './people/people.module'
import { ProjectHealthModule } from './project-health/project-health.module'
import { BillingModule } from './billing/billing.module'
import { DataAccessModule } from './billing/data-access.module'
import { FoundersJoinedModule } from './founders-joined/founders-joined.module'
import { PushModule } from './push/push.module'
import { AiInsightsModule } from './ai-insights/ai-insights.module'
import { ConnectionsRepositoriesModule } from './connections/connections-repositories.module'
import { ConnectionHealthInterceptor } from './connections/connection-health.interceptor'

@Module({
  imports: [
    PolarRevenueModule,
    AdminModule,
    // Error tracking (no-op without SENTRY_DSN — see instrument.ts).
    ErrorTrackingModule.forRoot(),
    LoggerModule.forRoot(loggerConfig()),
    // Per-IP request budget. A generous default against floods/scrapers;
    // routes that cost money or reach a human (public forms, AI chat,
    // emails) set tighter limits with @Throttle. In-memory: limits are
    // per server instance.
    ThrottlerModule.forRoot({
      throttlers: [{ name: 'default', ttl: 60_000, limit: 600 }],
      errorMessage: 'Too many requests — please slow down and try again shortly.',
    }),
    ScheduleModule.forRoot(),
    HealthModule,
    SupabaseModule,
    DbModule,
    DataAccessModule,
    JobsModule,
    ProjectsModule,
    FoldersModule,
    ConnectionsModule,
    AccountsModule,
    ViewsModule,
    WebhooksModule,
    StripeModule,
    CalendlyModule,
    GoogleAnalyticsModule,
    SentryModule,
    VercelModule,
    SchedulerModule,
    UserSettingsModule,
    ProjectSettingsModule,
    ProjectOverviewModule,
    DecisionsModule,
    ChatModule,
    ContactModule,
    FeedbackModule,
    SuggestionsModule,
    PeopleModule,
    ProjectHealthModule,
    BillingModule,
    FoundersJoinedModule,
    PushModule,
    AiInsightsModule,
    ConnectionsRepositoriesModule,
  ],
  // Records integration failures on the connection's health — see the interceptor.
  providers: [
    // Reports unexpected (non-HTTP) errors to Sentry, then answers as Nest would.
    { provide: APP_FILTER, useClass: SentryGlobalFilter },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    // 400 for malformed shared query params (ids, dates, tz, limit).
    { provide: APP_PIPE, useClass: QueryParamsPipe },
    { provide: APP_INTERCEPTOR, useClass: ConnectionHealthInterceptor },
  ],
})
export class AppModule {}
