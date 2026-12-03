import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import { EventPhoto } from '../events/entities/event-photo.entity';
import { HousingListing } from '../housing-listings/entities/housing-listing.entity';
import { IdentitiesModule } from '../identities/identities.module';
import { ConversationParticipant } from '../messaging/entities/conversation-participant.entity';
import { Conversation } from '../messaging/entities/conversation.entity';
import { Message } from '../messaging/entities/message.entity';
import { ModAuditLog } from '../moderation/entities/mod-audit-log.entity';
import { StorageModule } from '../storage/storage.module';
import { Report } from './entities/report.entity';
import { ReportFilingThrottlerGuard } from './report-filing-throttler.guard';
import { ReportMessageAttachmentController } from './report-message-attachment.controller';
import { ReportPhotoEvidenceController } from './report-photo-evidence.controller';
import reportsConfig from './reports.config';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';
import { ReportsFiledExportContributor } from './reports-export-contributors';

@Module({
  imports: [
    // The anonymous flood-cap pepper is registered as a feature namespace
    // rather than added to the root `load` array, so this module stays
    // self-contained — the same shape `BanEvasionModule` uses for its own
    // pepper. `ConfigModule` is global, so `ConfigService` injects into
    // `ReportsService` without anything else being imported.
    ConfigModule.forFeature(reportsConfig),
    TypeOrmModule.forFeature([
      Report,
      // Read-only: backs the message self-report guard in `ReportsService`.
      // Registered here directly (not via `MessagingModule`) to avoid a
      // module cycle — `MessagingModule` imports `SocialModule`, which
      // imports `ReportsModule`. TypeORM allows the same entity's repository
      // to be registered in more than one module (see `AccountModule`).
      Message,
      // Read-only: backs the housing-listing evidence snapshot in
      // `ReportsService` (P0.9). Same cross-module `forFeature` reuse.
      HousingListing,
      // Read-only: backs the gathering-photo evidence snapshot in
      // `ReportsService`. Same cross-module `forFeature` reuse again, rather
      // than importing `EventsModule` for one `findOne`.
      EventPhoto,
      // Read-only: backs the group-conversation membership check and evidence
      // snapshot in `ReportsService` (PRD-356). Same cross-module
      // `forFeature` reuse again, rather than importing `MessagingModule`.
      Conversation,
      ConversationParticipant,
      // Read-only: backs the evidence-expiry refusal in `ReportsService`, which
      // mirrors the DTO's `canReport` and therefore has to see a moderator
      // takedown the same way `toMessageResponses` does. Same cross-module
      // `forFeature` reuse as the entities above.
      ContentModeration,
      // Written by `ReportMessageAttachmentController`, which records one audit
      // row per staff view of a reported file. The row is written through this
      // repository rather than `ModAuditService` because `ModerationModule`
      // imports `ReportsModule`, so importing it back would close a module
      // cycle; `MessagesService`'s staff-delete row is written the same way.
      ModAuditLog,
    ]),
    // `StorageService` for `ReportPhotoEvidenceController`, which presigns the
    // reported photo for the reviewing moderator. `StorageModule` imports only
    // `forFeature` registrations plus `MediaCropsModule`/`MediaReferencesModule`,
    // so nothing on that side reaches back here and no cycle is created.
    StorageModule,
    // `IdentitiesService` for the `identity` subject's filing gate and
    // snapshot in `ReportsService` (which identity, who staffs it, its display
    // name). `IdentitiesModule` imports only `TypeOrmModule.forFeature`, so
    // nothing on that side reaches back here and no cycle is created.
    IdentitiesModule,
  ],
  // PRD-361: `ReportMessageAttachmentController` serves a reported message's
  // held attachment to staff, the same shape as the photo route beside it, and
  // needs nothing this module does not already register (`Message`,
  // `StorageModule`).
  controllers: [
    ReportsController,
    ReportPhotoEvidenceController,
    ReportMessageAttachmentController,
  ],
  // `ReportFilingThrottlerGuard` is bound with `@UseGuards` on `POST /reports`
  // and listed here as a provider, the same way `StorageModule` registers
  // `UserPresignThrottlerGuard` and `LinkPreviewModule` its own: the guard
  // extends `ThrottlerGuard`, whose `onModuleInit` is what resolves the
  // configured throttlers, so it has to be instantiated by this module's
  // injector.
  providers: [
    ReportsService,
    ReportFilingThrottlerGuard,
    ReportsFiledExportContributor,
  ],
  // `ModerationModule` imports `ReportsModule` (not its own
  // `TypeOrmModule.forFeature([Report])`) to get `Repository<Report>` for
  // its queue/detail/status-update/audit endpoints — mirrors
  // `UsersModule`'s `exports: [TypeOrmModule, UsersService]` precedent for
  // cross-module entity access.
  exports: [TypeOrmModule, ReportsService],
})
export class ReportsModule {}
