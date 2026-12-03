import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CommunityMembershipModule } from '../communities/community-membership.module';
import { ContentModerationModule } from '../content-moderation/content-moderation.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PartnersModule } from '../partners/partners.module';
import { SocialModule } from '../social/social.module';
import { Profile } from '../users/entities/profile.entity';
import { UsersModule } from '../users/users.module';
import { VolunteerOpportunityTeam } from './entities/volunteer-opportunity-team.entity';
import { VolunteerOpportunity } from './entities/volunteer-opportunity.entity';
import { VolunteerSignup } from './entities/volunteer-signup.entity';
import { AdminVolunteeringController } from './admin-volunteering.controller';
import { VolunteeringController } from './volunteering.controller';
import { VolunteeringService } from './volunteering.service';
import { CommissionInterest } from '../culture/entities/commission-interest.entity';
import {
  VolunteeringExportContributor,
  VolunteeringRolesExportContributor,
} from './volunteering-export-contributors';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      VolunteerOpportunity,
      VolunteerOpportunityTeam,
      VolunteerSignup,
      Profile,
      CommissionInterest,
    ]),
    UsersModule,
    // One-way: `VolunteeringService` injects `PartnersService` to resolve
    // `partnerSlug` <-> `partner_id`. `PartnersModule` has no dependency back
    // on `VolunteeringModule`, so no `forwardRef()` is needed (unlike
    // Companies<->Jobs).
    PartnersModule,
    // `CommunityMembershipService` — resolves `communitySlug` <-> `community_id`
    // for the combined organization link, asserting the poster is on that
    // community's roster (mirrors `EventsModule`'s identical import).
    CommunityMembershipModule,
    // Fires `VolunteerApplicationReceived`/`VolunteerApplicationDecided` on
    // signup/decide — one-way import, `NotificationsModule` has no
    // dependency back on `VolunteeringModule` (mirrors `communities.module.ts`).
    NotificationsModule,
    // Reads the shared `content_moderation` state so a moderator takedown on a
    // `volunteering` subject withholds the opportunity from ordinary members'
    // read paths (mirrors `JobsModule`'s identical import).
    ContentModerationModule,
    // `BlockFilterService` for ENG-474: the public detail drops the poster and
    // teammates in a block with the viewer. One-way: `SocialModule` imports
    // nothing that reaches back here (mirrors `saved.module.ts`).
    SocialModule,
  ],
  // `AdminVolunteeringController` is the staff-side read of the same data
  // (SUS-05's funder report). It needs no extra imports: `VolunteeringService`
  // is already a provider here and `CommunityMembershipModule` (imported above
  // for slug resolution) exports the service it uses to name communities.
  controllers: [VolunteeringController, AdminVolunteeringController],
  providers: [
    VolunteeringService,
    VolunteeringExportContributor,
    VolunteeringRolesExportContributor,
  ],
  exports: [VolunteeringService],
})
export class VolunteeringModule {}
