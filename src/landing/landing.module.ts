import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';
import { Changemaker } from '../changemakers/entities/changemaker.entity';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import { Event } from '../events/entities/event.entity';
import { MagazineArticle } from '../magazine/entities/magazine-article.entity';
import { MagazineAuthor } from '../magazine/entities/magazine-author.entity';
import { CommunityMember } from '../communities/entities/community-member.entity';
import { Community } from '../communities/entities/community.entity';
import { StorageModule } from '../storage/storage.module';
import { Profile } from '../users/entities/profile.entity';
import { User } from '../users/entities/user.entity';
import { AdminLandingController } from './admin-landing.controller';
import { LandingFeature } from './entities/landing-feature.entity';
import { ModAuditLog } from '../moderation/entities/mod-audit-log.entity';
import { LandingController } from './landing.controller';
import { LandingImageSyncService } from './landing-image-sync.service';
import { LandingMemberPhotoService } from './landing-member-photo.service';
import { LandingService } from './landing.service';
import { AdminLandingVisitsController } from './admin-landing-visits.controller';
import { LandingVisitDaily } from './entities/landing-visit-daily.entity';
import { LandingVisitsService } from './landing-visits.service';

@Module({
  imports: [
    // Every repository `LandingService` injects: `LandingFeature` (own
    // table), `Profile`/`Community`/`Changemaker`/`Event`/`MagazineArticle`
    // (the five featurable target types), `CommunityMember` (community member
    // counts on the public payload), `MagazineAuthor` (a featured story's
    // byline) and `ContentModeration` (a featured gathering's takedown state).
    // All read-only here; the owning modules keep every write.
    TypeOrmModule.forFeature([
      // Read-only, and only for `RolesOrStaffGuard` on this module's admin
      // controllers: it resolves the caller's additive staff grants when their
      // account tier alone does not satisfy `@Roles(...)`. Same registration
      // precedent as `HousingListingsModule` for `HousingModerationGuard`.
      UserStaffRole,

      LandingFeature,
      // Own table, written by `LandingVisitsService` (anonymous visit counts).
      LandingVisitDaily,
      Profile,
      Community,
      Changemaker,
      CommunityMember,
      Event,
      MagazineArticle,
      MagazineAuthor,
      ContentModeration,
      // Read-only: the public `joinedThisMonth` count.
      User,
      // Write-only: one audit row per editor change, inserted inside the
      // change's transaction (`writeLandingAuditRow`, ENG-714).
      ModAuditLog,
    ]),
    // `StorageService` for a slot's homepage image: the homepage-landing
    // copy of a staff upload, a member avatar or a cover, and the deletion
    // of a replaced copy.
    StorageModule,
  ],
  controllers: [
    LandingController,
    AdminLandingController,
    AdminLandingVisitsController,
  ],
  providers: [
    LandingService,
    LandingVisitsService,
    LandingMemberPhotoService,
    // Every 10 minutes: keeps each slot's homepage-landing image in line
    // with its target. The backfill CLI reaches it through the app context.
    LandingImageSyncService,
  ],
})
export class LandingModule {}
