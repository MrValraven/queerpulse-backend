import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminQueueNotificationsModule } from '../admin-queue-notifications/admin-queue-notifications.module';
import { AffirmingPledgeModule } from '../affirming-pledge/affirming-pledge.module';
import { Connection } from '../connections/entities/connection.entity';
import { MessagingModule } from '../messaging/messaging.module';
import { ModerationModule } from '../moderation/moderation.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SocialModule } from '../social/social.module';
import { VerificationModule } from '../verification/verification.module';
import { Profile } from '../users/entities/profile.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { GroupJoinRequest } from './entities/group-join-request.entity';
import { GroupListing } from './entities/group-listing.entity';
import { HousingGroup } from './entities/housing-group.entity';
import { AdminHousingGroupListingsController } from './admin-housing-group-listings.controller';
import { HousingGroupsController } from './housing-groups.controller';
import { HousingGroupsService } from './housing-groups.service';
import {
  GroupJoinRequestsExportContributor,
  GroupListingsExportContributor,
} from './housing-groups-export-contributors';

// `Connection` is registered read-only here (via `forFeature`) so the service
// can derive the mutual-connections trust signal without depending on
// ConnectionsModule's provider surface. `UserStaffRole` is registered for the
// same reason: `HousingModerationGuard` (on
// `AdminHousingGroupListingsController`) needs it to check the additive
// `housing_moderator` staff role, mirroring `HousingListingsModule`.
@Module({
  imports: [
    TypeOrmModule.forFeature([
      HousingGroup,
      GroupJoinRequest,
      GroupListing,
      Connection,
      UserStaffRole,
      // Read-only, so the moderator queue can resolve a listing's poster into
      // a `MemberRef` (LOC-19) without depending on ProfilesModule. Overlapping
      // `forFeature` registrations are permitted.
      Profile,
    ]),
    // Mandatory LGBTQ+ affirming pledge gate (group-listing create; group join
    // when the applicant is a signed-in member).
    AffirmingPledgeModule,
    // Step-up gate + lister assurance signal for the group-listing create path
    // (BE-HSG-01), matching the sibling member-listing surface.
    VerificationModule,
    // LOC-19: the poster of a group listing is told the review's outcome,
    // in-app plus push. No cycle — NotificationsModule does not import this one.
    NotificationsModule,
    // `AdminQueueNotificationsService`: tells the housing-group-listing
    // queue's reviewers when `createListing` lands a new listing in review,
    // and the join-request queue's when `createJoinRequest` lands (PRD-462).
    AdminQueueNotificationsModule,
    // `ModAuditService` (ENG-490): group delete, listing hide/unhide and
    // join-request triage record the acting staff member. Plain import: the
    // `ModerationModule` graph contains no housing module, the same reasoning
    // `ForumModule` gives.
    ModerationModule,
    // `MessagingService.deliverEnquiry` (PRD-443): a reader's message about a
    // group room reaches its poster as an enquiry. No cycle: nothing in
    // `MessagingModule`'s import graph reaches this module, and
    // `HousingListingsModule` imports it the same way for its own enquiries.
    MessagingModule,
    // `BlockFilterService`: a block or mute hides the other member's group
    // rooms on the group page and on the enquiry path, as member-listing
    // browse does. No cycle: `SocialModule` imports only users, reports and
    // identities, and `NotificationsModule` above already imports it.
    SocialModule,
  ],
  controllers: [HousingGroupsController, AdminHousingGroupListingsController],
  providers: [
    HousingGroupsService,
    GroupJoinRequestsExportContributor,
    GroupListingsExportContributor,
  ],
  exports: [HousingGroupsService],
})
export class HousingGroupsModule {}
