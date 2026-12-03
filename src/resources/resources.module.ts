import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AdminQueueNotificationsModule } from '../admin-queue-notifications/admin-queue-notifications.module';
import { SubmissionsModule } from '../submissions/submissions.module';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { Profile } from '../users/entities/profile.entity';
import { GlossaryTerm } from './entities/glossary-term.entity';
import { Resource } from './entities/resource.entity';
import { ResourceGuideRating } from './entities/resource-guide-rating.entity';
import { ResourceListing } from './entities/resource-listing.entity';
import { ResourceSuggestion } from './entities/resource-suggestion.entity';
import {
  GlossaryController,
  ResourcesController,
} from './resources.controller';
import { ResourceGuideRatingsController } from './resource-guide-ratings.controller';
import { AdminResourceGuideRatingsController } from './admin-resource-guide-ratings.controller';
import { AdminGlossaryController } from './admin-glossary.controller';
import { AdminGlossaryService } from './admin-glossary.service';
import { AdminResourcesController } from './admin-resources.controller';
import { AdminResourcesService } from './admin-resources.service';
import { AdminResourceListingsController } from './admin-resource-listings.controller';
import { AdminResourceListingsService } from './admin-resource-listings.service';
import { AdminResourceSuggestionsController } from './admin-resource-suggestions.controller';
import { AdminResourceSuggestionsService } from './admin-resource-suggestions.service';
import { ResourceListingsService } from './resource-listings.service';
import { ResourceReviewSweeperService } from './resource-review-sweeper.service';
import { ResourceSuggestionsService } from './resource-suggestions.service';
import { ResourcesService } from './resources.service';
import { ResourceGuideRatingsService } from './resource-guide-ratings.service';
import { AdminResourceGuideRatingsService } from './admin-resource-guide-ratings.service';
import { ResourceFeedbackExportContributor } from './resources-export-contributors';

@Module({
  // `Profile` is registered here (overlapping `forFeature` is permitted) so
  // `AdminResourceSuggestionsService` can resolve suggester refs — same
  // pattern as `ReadingGroupProposalsModule`.
  imports: [
    // The shared intake primitive (PRD-48), so a member who suggests a
    // resource is told what was decided. Plain import, no `forwardRef`: it
    // pulls in `NotificationsModule` only, and nothing there reaches back
    // here.
    SubmissionsModule,
    // Tells whoever works the resource-suggestion queue when a member's own
    // suggestion lands, and (PRD-270) whoever works the guide-review queue
    // when a guide comes due.
    AdminQueueNotificationsModule,

    TypeOrmModule.forFeature([
      // Read-only, and only for `RolesOrStaffGuard` on this module's admin
      // controllers: it resolves the caller's additive staff grants when their
      // account tier alone does not satisfy `@Roles(...)`. Same registration
      // precedent as `HousingListingsModule` for `HousingModerationGuard`.
      UserStaffRole,

      Resource,
      GlossaryTerm,
      ResourceGuideRating,
      ResourceListing,
      ResourceSuggestion,
      Profile,
    ]),
  ],
  controllers: [
    ResourcesController,
    GlossaryController,
    ResourceGuideRatingsController,
    AdminResourceGuideRatingsController,
    AdminResourceListingsController,
    AdminResourceSuggestionsController,
    AdminResourcesController,
    AdminGlossaryController,
  ],
  providers: [
    ResourcesService,
    ResourceGuideRatingsService,
    AdminResourceGuideRatingsService,
    ResourceListingsService,
    ResourceSuggestionsService,
    AdminResourceListingsService,
    AdminResourceSuggestionsService,
    AdminResourcesService,
    AdminGlossaryService,
    // PRD-270: the daily `@Cron` that announces guides whose `review_due_on`
    // has passed (and the never-reviewed ones, which are invisible to the
    // public) into the `guide_reviews` admin queue. Registered as a plain
    // provider: `ScheduleModule.forRoot()` is already wired app-wide in
    // `AppModule`, so a `@Cron` provider only needs to appear here — same
    // precedent as `SafeSpaceNominationsModule` and `GovernanceModule`.
    ResourceReviewSweeperService,
    ResourceFeedbackExportContributor,
  ],
  // Exported for the cross-entity SearchModule (resource search).
  exports: [ResourcesService],
})
export class ResourcesModule {}
