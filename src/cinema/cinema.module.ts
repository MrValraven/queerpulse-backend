import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ModerationModule } from '../moderation/moderation.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { StorageModule } from '../storage/storage.module';
import { SubprofilesModule } from '../subprofiles/subprofiles.module';
import { Profile } from '../users/entities/profile.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { User } from '../users/entities/user.entity';
import { AdminCinemaAccessRequestsController } from './admin-cinema-access-requests.controller';
import { AdminCinemaAccessController } from './admin-cinema-access.controller';
import { AdminCinemaCaptionTracksService } from './admin-cinema-caption-tracks.service';
import { AdminCinemaCollectionsController } from './admin-cinema-collections.controller';
import { AdminCinemaCollectionsService } from './admin-cinema-collections.service';
import { AdminCinemaConsoleController } from './admin-cinema-console.controller';
import { AdminCinemaConsoleService } from './admin-cinema-console.service';
import { AdminCinemaCreditsService } from './admin-cinema-credits.service';
import { AdminCinemaOpenCallsController } from './admin-cinema-open-calls.controller';
import { AdminCinemaOpenCallsService } from './admin-cinema-open-calls.service';
import { AdminCinemaProgrammeController } from './admin-cinema-programme.controller';
import { AdminCinemaProgrammeService } from './admin-cinema-programme.service';
import { AdminCinemaSubmissionsController } from './admin-cinema-submissions.controller';
import { AdminCinemaSubmissionsService } from './admin-cinema-submissions.service';
import { AdminCinemaTakedownService } from './admin-cinema-takedown.service';
import { AdminCinemaTitlePartsController } from './admin-cinema-title-parts.controller';
import { AdminCinemaTitleReader } from './admin-cinema-title-reader.service';
import { AdminCinemaTitlesController } from './admin-cinema-titles.controller';
import { AdminCinemaTitlesService } from './admin-cinema-titles.service';
import { CinemaAccessAlertsListener } from './cinema-access-alerts.listener';
import { CinemaAccessGuard } from './cinema-access.guard';
import { CinemaAccessRequestsController } from './cinema-access-requests.controller';
import { CinemaAccessRequestsService } from './cinema-access-requests.service';
import { CinemaAccessService } from './cinema-access.service';
import { CinemaBrowseService } from './cinema-browse.service';
import { CinemaCaptionAttachService } from './cinema-caption-attach.service';
import { CinemaCardLoader } from './cinema-card-loader.service';
import { CinemaCollectionsReadService } from './cinema-collections-read.service';
import { CinemaCreditAlertsListener } from './cinema-credit-alerts.listener';
import { CinemaCreditsController } from './cinema-credits.controller';
import { CinemaCreditsService } from './cinema-credits.service';
import { CinemaHomeService } from './cinema-home.service';
import { CinemaMeController } from './cinema-me.controller';
import { CinemaFeedSourceService } from './cinema-feed-source.service';
import { CinemaPeopleService } from './cinema-people.service';
import { CinemaPersonaFilmsController } from './cinema-persona-films.controller';
import { CinemaPersonaFilmsService } from './cinema-persona-films.service';
import { CinemaPlaybackService } from './cinema-playback.service';
import { CinemaReadsController } from './cinema-reads.controller';
import { CinemaReconciliationService } from './cinema-reconciliation.service';
import { CinemaSearchService } from './cinema-search.service';
import { CinemaSubmissionVideoService } from './cinema-submission-video.service';
import { CinemaSubmissionAlertsListener } from './cinema-submission-alerts.listener';
import { CinemaSubmissionsController } from './cinema-submissions.controller';
import { CinemaSubmissionsService } from './cinema-submissions.service';
import { CinemaTitleDetailService } from './cinema-title-detail.service';
import { CinemaTitlesController } from './cinema-titles.controller';
import { CinemaService } from './cinema.service';
import { CinemaAccessGrant } from './entities/cinema-access-grant.entity';
import { CinemaAccessRequest } from './entities/cinema-access-request.entity';
import { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import { CinemaCollectionCurator } from './entities/cinema-collection-curator.entity';
import { CinemaCollectionTitle } from './entities/cinema-collection-title.entity';
import { CinemaCollection } from './entities/cinema-collection.entity';
import { CinemaContentNote } from './entities/cinema-content-note.entity';
import { CinemaOpenCall } from './entities/cinema-open-call.entity';
import { CinemaProgrammePick } from './entities/cinema-programme-pick.entity';
import { CinemaSubmission } from './entities/cinema-submission.entity';
import { CinemaTitleCredit } from './entities/cinema-title-credit.entity';
import { CinemaTitle } from './entities/cinema-title.entity';
import { WatchProgress } from './entities/watch-progress.entity';
import { MuxService } from './mux.service';
import { CinemaWebhooksController } from './webhooks.controller';
import {
  CinemaAccessRequestExportContributor,
  CinemaCreditsExportContributor,
  CinemaSubmissionsExportContributor,
  WatchHistoryExportContributor,
} from './cinema-export-contributors';

/**
 * Cinema v1. Member routes first (the access routes, the credit owner routes,
 * then the Granted reads and submissions), staff routes under
 * `/admin/cinema/*`, then the Mux webhook. The wiring spec pins this order.
 *
 * Imports stay acyclic: `ModerationModule`, `NotificationsModule`,
 * `StorageModule` and `SubprofilesModule` never import `CinemaModule`, so no
 * `forwardRef` is needed. `SubprofilesModule` supplies
 * `SubprofilePublicReadService` (the persona read rule) and imports nothing
 * Cinema-side. `AppModule`, `SearchModule` and `FeedModule` import this module:
 * `SearchModule` and `FeedModule` take the two exported services, and this
 * module imports neither of them. `ScheduleModule` (the reconciliation sweep)
 * and `EventEmitterModule` (the three listeners) are registered globally in
 * `AppModule`, and `ConfigService` is global.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      // Read-only, and only for `RolesOrStaffGuard` on this module's admin
      // controllers: it resolves the caller's additive staff grants when their
      // account tier alone does not satisfy `@Roles(...)`. Same registration
      // precedent as `HousingListingsModule` for `HousingModerationGuard`.
      // `CinemaMeController` reads it too, for `canManage`.
      UserStaffRole,
      // `CinemaAccessService` (the grant's member check) and
      // `CinemaAccessRequestsService` (the Waiting refs).
      User,
      Profile,
      CinemaTitle,
      WatchProgress,
      CinemaAccessGrant,
      CinemaAccessRequest,
      CinemaTitleCredit,
      CinemaContentNote,
      CinemaCaptionTrack,
      CinemaCollection,
      CinemaCollectionCurator,
      CinemaCollectionTitle,
      CinemaProgrammePick,
      CinemaOpenCall,
      CinemaSubmission,
    ]),
    // `ModAuditService` for every staff write, `CinemaTakedownReportService`
    // for the takedown's report resolution.
    ModerationModule,
    // `NotificationsService` for the access, credit and submission listeners.
    NotificationsModule,
    // `StorageService`: caption signed GETs, prefix reads, poster copies and
    // object deletes.
    StorageModule,
    // `SubprofilePublicReadService` for the persona films read.
    SubprofilesModule,
  ],
  controllers: [
    CinemaMeController,
    CinemaAccessRequestsController,
    CinemaCreditsController,
    CinemaTitlesController,
    CinemaReadsController,
    CinemaPersonaFilmsController,
    CinemaSubmissionsController,
    AdminCinemaAccessController,
    AdminCinemaAccessRequestsController,
    AdminCinemaConsoleController,
    AdminCinemaTitlesController,
    AdminCinemaTitlePartsController,
    AdminCinemaCollectionsController,
    AdminCinemaProgrammeController,
    AdminCinemaOpenCallsController,
    AdminCinemaSubmissionsController,
    CinemaWebhooksController,
  ],
  providers: [
    // Ingest, Mux and caption tracks.
    CinemaService,
    MuxService,
    CinemaReconciliationService,
    CinemaCaptionAttachService,
    CinemaSubmissionVideoService,
    // Access.
    CinemaAccessService,
    CinemaAccessGuard,
    CinemaAccessRequestsService,
    CinemaAccessAlertsListener,
    // Shared read and write helpers.
    CinemaCardLoader,
    AdminCinemaTitleReader,
    // Member reads.
    CinemaBrowseService,
    CinemaTitleDetailService,
    CinemaPlaybackService,
    CinemaHomeService,
    CinemaCollectionsReadService,
    CinemaPeopleService,
    CinemaPersonaFilmsService,
    // Read by other modules (exported below).
    CinemaSearchService,
    CinemaFeedSourceService,
    // Staff writes.
    AdminCinemaTitlesService,
    AdminCinemaTakedownService,
    AdminCinemaCreditsService,
    AdminCinemaCaptionTracksService,
    AdminCinemaCollectionsService,
    AdminCinemaProgrammeService,
    AdminCinemaOpenCallsService,
    // Submissions and credits.
    CinemaSubmissionsService,
    AdminCinemaSubmissionsService,
    CinemaCreditsService,
    CinemaCreditAlertsListener,
    CinemaSubmissionAlertsListener,
    // Staff console.
    AdminCinemaConsoleService,
    CinemaAccessRequestExportContributor,
    CinemaSubmissionsExportContributor,
    CinemaCreditsExportContributor,
    WatchHistoryExportContributor,
  ],
  // Read by `SearchModule` (title and people search) and `FeedModule` (the
  // Cinema feed source).
  exports: [CinemaSearchService, CinemaFeedSourceService],
})
export class CinemaModule {}
