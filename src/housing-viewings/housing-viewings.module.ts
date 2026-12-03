import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UsersModule } from '../users/users.module';
import { VerificationModule } from '../verification/verification.module';
import { AffirmingPledgeModule } from '../affirming-pledge/affirming-pledge.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SocialModule } from '../social/social.module';
import { ContentModerationModule } from '../content-moderation/content-moderation.module';
import { HousingListing } from '../housing-listings/entities/housing-listing.entity';
import { HousingViewing } from './entities/housing-viewing.entity';
import { HousingViewingsController } from './housing-viewings.controller';
import { HousingViewingsService } from './housing-viewings.service';
import { HousingViewingsBlockListener } from './housing-viewings-block.listener';
import { HousingViewingsExportContributor } from './housing-viewings-export-contributors';

/**
 * Viewing scheduling for member housing listings (P2.3). Registers a read-only
 * HousingListing repo via forFeature so it never depends on
 * HousingListingsModule (which instead depends on THIS module for the
 * accepted-viewing → precise-address gate).
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([HousingViewing, HousingListing]),
    // Profile repo (counterparty MemberRef hydration).
    UsersModule,
    // Step-up gate: requesting a viewing needs a phone-verified account.
    VerificationModule,
    // Baseline gate: requesting a viewing is a contact action, so it needs the
    // mandatory LGBTQ+ affirming pledge on record (BE-HSG-06). Imports only
    // `UsersModule`, so no cycle with this module.
    AffirmingPledgeModule,
    // PRD-240. Exports NotificationsService — every viewing transition tells
    // the OTHER participant in-app (and, via `PushNotificationListener`, on
    // their phone). Until this the whole lifecycle was silent, so a lister only
    // learned somebody wanted to see their home by opening
    // `/local/housing/viewings`. No cycle: `NotificationsModule` imports nothing
    // that reaches back into housing, which is why `HousingListingsModule` and
    // `HousingGroupsModule` already import it.
    NotificationsModule,
    // ENG-468 / ENG-467. Exports BlockFilterService for the block checks on
    // request, answer and address unlock. No cycle: `NotificationsModule`
    // above already imports `SocialModule`, and nothing `SocialModule` reaches
    // imports housing.
    SocialModule,
    // ENG-471. Exports ContentModerationService so a hidden or removed home
    // takes no viewing requests. Imports only its own entity.
    ContentModerationModule,
  ],
  controllers: [HousingViewingsController],
  providers: [
    HousingViewingsService,
    HousingViewingsBlockListener,
    HousingViewingsExportContributor,
  ],
  // Exported for the housing-listings address gate and the housing-reviews
  // completed-viewing gate.
  exports: [HousingViewingsService],
})
export class HousingViewingsModule {}
