import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CommunityMember } from '../communities/entities/community-member.entity';
import { Community } from '../communities/entities/community.entity';
import { ContentModerationModule } from '../content-moderation/content-moderation.module';
import { EventCohost } from '../events/entities/event-cohost.entity';
import { EventLineupEntry } from '../events/entities/event-lineup-entry.entity';
import { EventRsvp } from '../events/entities/event-rsvp.entity';
import { Event } from '../events/entities/event.entity';
import { Handle } from '../handles/entities/handle.entity';
import { HandlesModule } from '../handles/handles.module';
import { IdentitiesModule } from '../identities/identities.module';
import { MediaCropsModule } from '../media-crops/media-crops.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PublicCopiesModule } from '../public-copies/public-copies.module';
import { SocialModule } from '../social/social.module';
import { StorageModule } from '../storage/storage.module';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { UsersModule } from '../users/users.module';
import { PersonaWallPick } from './entities/persona-wall-pick.entity';
import { PersonaWallSettings } from './entities/persona-wall-settings.entity';
import { Subprofile } from './entities/subprofile.entity';
import { SubprofileAddressHistory } from './entities/subprofile-address-history.entity';
import { SubprofileAffiliation } from './entities/subprofile-affiliation.entity';
import { SubprofileEndorsement } from './entities/subprofile-endorsement.entity';
import { SubprofileFollower } from './entities/subprofile-follower.entity';
import { SubprofileInvite } from './entities/subprofile-invite.entity';
import { SubprofileItem } from './entities/subprofile-item.entity';
import { SubprofileItemRevision } from './entities/subprofile-item-revision.entity';
import { SubprofileMember } from './entities/subprofile-member.entity';
import { SubprofileSocialLink } from './entities/subprofile-social-link.entity';
import { AdminPersonaWallController } from './admin-persona-wall.controller';
import { PersonaWallService } from './persona-wall.service';
import {
  ProfileSubprofilesController,
  SubprofilesController,
} from './subprofiles.controller';
import { SubprofileItemRevisionsController } from './subprofile-item-revisions.controller';
import { SubprofileAffiliationEligibilityService } from './subprofile-affiliation-eligibility.service';
import { SubprofileCreditGraphService } from './subprofile-credit-graph.service';
import { SubprofileCreditsService } from './subprofile-credits.service';
import { SubprofileEndorsementsService } from './subprofile-endorsements.service';
import { SubprofileFollowersService } from './subprofile-followers.service';
import { SubprofileInvitesService } from './subprofile-invites.service';
import { SubprofileMadeTogetherService } from './subprofile-made-together.service';
import { SubprofileMembershipService } from './subprofile-membership.service';
import { SubprofilePublicReadService } from './subprofile-public-read.service';
import { SubprofileUpdatesService } from './subprofile-updates.service';
import { SubprofilesService } from './subprofiles.service';
import { SubprofileFeed } from './entities/subprofile-feed.entity';
import {
  PersonaActivityExportContributor,
  PersonaAddressHistoryExportContributor,
  PersonaContentExportContributor,
  SubprofilesExportContributor,
} from './subprofiles-export-contributors';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Subprofile,
      SubprofileAddressHistory,
      SubprofileAffiliation,
      SubprofileEndorsement,
      SubprofileFollower,
      SubprofileInvite,
      SubprofileItem,
      SubprofileItemRevision,
      SubprofileMember,
      SubprofileSocialLink,
      // The People Directory persona wall: the admin picks and the one-row
      // fill-order setting.
      PersonaWallPick,
      PersonaWallSettings,
      Event,
      Community,
      // Read-only: "Part of" eligibility (`SubprofileAffiliationEligibilityService`)
      // checks the persona's owners belong to a linked community or are going
      // to a linked event.
      CommunityMember,
      EventCohost,
      EventLineupEntry,
      EventRsvp,
      Handle,
      // Read-only: `RolesOrStaffGuard` on `AdminPersonaWallController` injects
      // this repository, so the module that mounts the controller registers it.
      UserStaffRole,
      SubprofileFeed,
    ]),
    // Exports the `Profile` repository (used to resolve an owner slug → user).
    UsersModule,
    // Exports `BlockFilterService`, used to hide blocked-either-way members
    // from the directory and by-handle lookups (design spec §4).
    SocialModule,
    // Exports `HandlesService` — publish/unpublish/link-switch/handle-change now
    // claim/release the persona's name in the ONE global namespace (Task C2).
    HandlesModule,
    // `IdentitiesService`/`IdentityMailboxSyncService`, used by
    // `SubprofileInvitesService` and `SubprofileMembershipService` to resolve
    // a persona's mailbox identity and keep its `conversation_participants`
    // seats in step with the co-owner roster. Plain import, no `forwardRef`:
    // `IdentitiesModule` registers `Subprofile`/`SubprofileMember` as
    // entities only and imports no module of this domain, so this edge is
    // one-directional.
    IdentitiesModule,
    // Read-only: public persona reads (profile-nested / by-handle / directory /
    // search / sitemap) withhold a moderator-taken-down persona (keyed by the
    // persona uuid).
    ContentModerationModule,
    // Batched crop lookup (`MediaCropService.getMany`) for `avatarUrl`/
    // `coverUrl`/item `imageUrl` surfaced on every subprofile response DTO.
    MediaCropsModule,
    // `NotificationsService` — `replaceSection` emits `subprofile_credit` when
    // a save newly credits a member's @handle (Personas discovery Phase 5,
    // Moment 6). Plain import, no `forwardRef`: `NotificationsModule`
    // deliberately reaches `SubprofileMember` via a bare repo (see its own
    // module comment) instead of importing `SubprofilesModule`, so this edge
    // is one-directional and there is no cycle to break.
    NotificationsModule,
    // T17: `PersonaImageKeysService` keeps an unlinked persona's images under
    // persona-scoped keys. `StorageModule` imports nothing persona-side, so
    // this edge is one-directional too.
    StorageModule,
    // Members-only images: `PublicCopiesService` for the public copies a
    // viewer who is not an active member sees on a persona page. It imports
    // only `StorageModule`, so this edge is one-directional too.
    PublicCopiesModule,
  ],
  controllers: [
    SubprofilesController,
    ProfileSubprofilesController,
    // Protect Your Work (revision history), Task 8: list/get/restore an
    // item's saved revisions.
    SubprofileItemRevisionsController,
    // Admin-only curation of the People Directory persona wall.
    AdminPersonaWallController,
  ],
  providers: [
    SubprofilesService,
    SubprofileMembershipService,
    SubprofileCreditsService,
    // Leaf reader for the persona credit graph (directory card credits and
    // "Made together"); depends on no other persona service.
    SubprofileCreditGraphService,
    // "Made together" strip, on top of the credit graph.
    SubprofileMadeTogetherService,
    // The People Directory persona wall: admin writes and the public read.
    PersonaWallService,
    SubprofilePublicReadService,
    SubprofileEndorsementsService,
    SubprofileFollowersService,
    SubprofileInvitesService,
    // "A persona you follow published something new" (PRD-208): the section
    // diff and the capped follower fan-out.
    SubprofileUpdatesService,
    // "Part of" links: may the persona's owners link (or keep showing) an
    // event or community, and which targets can they pick.
    SubprofileAffiliationEligibilityService,
    SubprofilesExportContributor,
    PersonaActivityExportContributor,
    PersonaAddressHistoryExportContributor,
    PersonaContentExportContributor,
  ],
  // Exported for the cross-entity SearchModule (standalone-persona search).
  // `SubprofileEndorsementsService` is also exported: `PublicEligibilityModule`
  // reads endorsement counts for the caller's public-profile eligibility signals.
  // `SubprofileMembershipService` is exported for account erasure, which calls
  // `handOverCreatedPersonasFor` before the user row is deleted.
  exports: [
    SubprofilesService,
    SubprofileEndorsementsService,
    SubprofileMembershipService,
    // Studio v2: the artist page and the stats page read follower totals and
    // the viewer's follow state through it (`StudioModule` imports this
    // module; nothing here imports Studio back).
    SubprofileFollowersService,
    // Studio v3: persona posts (`SubprofilePostsModule`) read a persona with
    // the `/p/<handle>` rule through `resolveReadablePersona`. That module
    // imports this one; nothing here imports it back.
    SubprofilePublicReadService,
  ],
})
export class SubprofilesModule {}
