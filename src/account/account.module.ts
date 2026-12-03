import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { AdminQueueNotificationsModule } from '../admin-queue-notifications/admin-queue-notifications.module';
import { CommunitiesModule } from '../communities/communities.module';
import { Community } from '../communities/entities/community.entity';
import { Connection } from '../connections/entities/connection.entity';
import { EventCohost } from '../events/entities/event-cohost.entity';
import { EventInvite } from '../events/entities/event-invite.entity';
import { EventRsvp } from '../events/entities/event-rsvp.entity';
import { EventSeries } from '../events/entities/event-series.entity';
import { Event } from '../events/entities/event.entity';
import { ForumPost } from '../forum/entities/forum-post.entity';
import { ForumThread } from '../forum/entities/forum-thread.entity';
import { HousingListing } from '../housing-listings/entities/housing-listing.entity';
import { IdentitiesModule } from '../identities/identities.module';
import { Job } from '../jobs/entities/job.entity';
import { Listing } from '../listings/entities/listing.entity';
import { MediaReferencesModule } from '../media-references/media-references.module';
import { Message } from '../messaging/entities/message.entity';
import { NotificationsModule } from '../notifications/notifications.module';
import { Activity } from '../profiles/entities/activity.entity';
import { StorageModule } from '../storage/storage.module';
import { PublicCopiesModule } from '../public-copies/public-copies.module';
import { SubprofilesModule } from '../subprofiles/subprofiles.module';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';
import { UsersModule } from '../users/users.module';
import { VolunteerOpportunity } from '../volunteering/entities/volunteer-opportunity.entity';
import { Vouch } from '../vouch/entities/vouch.entity';
import { LandingFeature } from '../landing/entities/landing-feature.entity';
import { AccountDeletionProcessorService } from './account-deletion-processor.service';
import { ErasedSenderMessageReleaseService } from './erased-sender-message-release.service';
import { AccountExportService } from './account-export.service';
import { AccountRetentionService } from './account-retention.service';
import { AccountController } from './account.controller';
import { AccountService } from './account.service';
import { AccountDependenciesService } from './account-dependencies.service';
import { ContentOwnerErasureService } from './content-owner-erasure.service';
import {
  AccountRequestsExportContributor,
  MediaExportContributor,
} from './account-export-contributors';
import { DATA_EXPORT_CONTRIBUTORS } from './data-export-contributor';
import { ExportContributorRegistry } from './export-contributor-registry';
import { AccountDeactivation } from './entities/account-deactivation.entity';
import { EmailSuppression } from './entities/email-suppression.entity';
import { AccountReauthToken } from './entities/account-reauth-token.entity';
import { DataExportJob } from './entities/data-export-job.entity';
import { DeletionRequest } from './entities/deletion-request.entity';
import { DsarRequest } from './entities/dsar-request.entity';
import { MuxService } from '../cinema/mux.service';

@Module({
  imports: [
    // The account-erasure sweep uses StorageService to delete an erased member's
    // uploaded objects from bucket storage (see AccountDeletionProcessorService).
    StorageModule,
    // `PublicCopiesService.keysOfUser`: the erasure sweep reads the public
    // copies of the member's own images before the user row cascades their
    // registry rows, then deletes the objects after commit. Imports only
    // `StorageModule`, so no cycle.
    PublicCopiesModule,
    // `CommunityOwnerOrphanService.handleOwnerErasure` — called from
    // `AccountDeletionProcessorService.eraseAccount` right before the `User`
    // row is hard-deleted, so an erased owner's communities get a new owner
    // (or get flagged for review) while `communities.owner_id` still points
    // at them. Plain import, no `forwardRef`: `CommunitiesModule` does not
    // import `AccountModule`, directly or transitively.
    CommunitiesModule,
    // `UsersModule` exports `UsersService`, injected for the shared
    // `countOtherActiveAdmins` last-admin guard `deactivate`/`requestDeletion`
    // use (`assertNotSoleAdmin`), the same helper
    // `AdminMembersService.updateRole` uses against role-demotion.
    UsersModule,
    // `DiscoveryService`: `ExportContributorRegistry` finds the export
    // contributors every domain module provides (`@ExportContributor`), so
    // this module imports no domain module for the archive and no domain
    // module imports this one.
    DiscoveryModule,
    // `NotificationsService`: `ContentOwnerErasureService` fans an existing
    // `EventCancelled` notification out to everyone holding an RSVP when an
    // erased member's gathering has no co-host to inherit it. Plain import, no
    // `forwardRef`: `NotificationsModule` does not import `AccountModule`,
    // directly or transitively.
    NotificationsModule,
    // `MediaReferenceResolver`: the erasure sweep's storage step asks it
    // whether anything still points at each of the erased member's uploaded
    // objects, and deletes only the ones nothing does. Without that check the
    // sweep deleted by key prefix alone, which destroyed media that surviving
    // rows still referenced (a gathering photo, whose `uploader_id` is
    // `ON DELETE SET NULL`, being the case that surfaced it). Plain import, no
    // `forwardRef`: `MediaReferencesModule` does not import `AccountModule`,
    // directly or transitively.
    MediaReferencesModule,
    // `IdentitiesService`: Task 13f's export fix renders a business mailbox
    // thread's counterpart and sender as the business itself. Plain import,
    // no `forwardRef`: `IdentitiesModule` registers only its own entities and
    // imports no other module, so it cannot cycle back to `AccountModule`.
    IdentitiesModule,
    // `SubprofileMembershipService.handOverCreatedPersonasFor`: called from
    // `AccountDeletionProcessorService.eraseAccount` before the `User` row is
    // hard-deleted, so every shared persona the erased member created passes
    // to its longest-standing remaining co-owner instead of cascading away
    // with `subprofiles.user_id`. Plain import, no `forwardRef`: only
    // `AppModule` imports `AccountModule`, so `SubprofilesModule` cannot reach
    // it, directly or transitively.
    SubprofilesModule,
    AdminQueueNotificationsModule,
    TypeOrmModule.forFeature([
      DeletionRequest,
      DsarRequest,
      DataExportJob,
      AccountReauthToken,
      AccountDeactivation,
      // Reuses the existing refresh-token store (owned by `src/auth`) for
      // session listing/revocation — registered here (not exported by
      // `AuthModule`) rather than re-implemented. See the module's own
      // `TypeOrmModule.forFeature` registration in `src/auth/auth.module.ts`;
      // TypeORM permits the same entity's repository being registered in
      // more than one module.
      RefreshToken,
      // The suppression list survives account erasure and has no FK to
      // `users` — see the entity for why.
      EmailSuppression,
      // Read-only sources for the Art. 20 archive (`AccountExportService`) and,
      // for `User`, the row the erasure sweep deletes. Registered the same way
      // `RefreshToken` is above: the owning module keeps its own
      // `forFeature`, and TypeORM allows the same entity in more than one.
      User,
      Profile,
      Message,
      ForumThread,
      ForumPost,
      Event,
      EventRsvp,
      // Write-side sources for `ContentOwnerErasureService`: the erased
      // member's future gatherings are handed to a co-host (`EventCohost`) or
      // cancelled, and a series they were running follows its occurrences
      // (`EventSeries`). Same cross-module registration pattern as the
      // entities above.
      EventCohost,
      EventSeries,
      // Pending invitations to a cancelled gathering. A standing invite is a
      // decision the platform asked somebody to make, so its withdrawal is
      // owed to them exactly as much as it is to somebody who already said
      // yes — see `ContentOwnerErasureService.notifyAttendeesCancelled`.
      EventInvite,
      // Open postings the erased member left behind, closed by
      // `ContentOwnerErasureService` so nobody applies into a void.
      Job,
      VolunteerOpportunity,
      Connection,
      Vouch,
      Activity,
      // ENG-713: the member's homepage slots, read for the `profile` export.
      // `LandingModule` keeps its own `forFeature`.
      LandingFeature,
      // `AccountDependenciesService` and `ContentOwnerErasureService` read the
      // member's listings, housing listings and communities.
      Listing,
      HousingListing,
      Community,
    ]),
  ],
  controllers: [AccountController],
  providers: [
    AccountService,
    AccountDependenciesService,
    AccountExportService,
    // Cron-only; nothing injects it. Registering it here is what starts the
    // daily erasure sweep.
    AccountDeletionProcessorService,
    // Injected by the erasure sweep above: hands an erased member's future
    // gatherings to a co-host or cancels them, and closes the postings they
    // left open. See its own docstring for the ordering rule.
    ContentOwnerErasureService,
    // Cron-only; registering it starts the data-export-archive and reauth-token
    // retention sweeps.
    AccountRetentionService,
    // Cron-only; registering it starts the daily release of messages an
    // erasure held for an open report (ENG-243).
    ErasedSenderMessageReleaseService,
    // Injected by the erasure sweep to delete an erased member's Cinema
    // submission film files on Mux. It depends only on `ConfigService`, so
    // AccountModule provides it directly and never imports `CinemaModule`.
    MuxService,
    // The two export contributors account hosts itself: the member's account
    // requests (account's own tables) and `media` (every upload registry,
    // through the storage services imported above). Every other domain
    // provides its own contributors in its own module; see
    // `ExportContributor` in data-export-contributor.ts.
    AccountRequestsExportContributor,
    MediaExportContributor,
    // Finds every `@ExportContributor` provider in the app at boot and orders
    // them by `ARCHIVE_KEY_ORDER`; the token hands that list to
    // `AccountExportService`.
    ExportContributorRegistry,
    {
      provide: DATA_EXPORT_CONTRIBUTORS,
      useFactory: (registry: ExportContributorRegistry) =>
        registry.contributors,
      inject: [ExportContributorRegistry],
    },
  ],
  exports: [AccountService],
})
export class AccountModule {}
