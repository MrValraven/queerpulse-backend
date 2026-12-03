import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ContentModerationModule } from '../content-moderation/content-moderation.module';
import { HandlesModule } from '../handles/handles.module';
import { PublicCopiesModule } from '../public-copies/public-copies.module';
import { MemberPreferences } from '../preferences/entities/member-preferences.entity';
import { ActivityVisibilityService } from '../profiles/activity-visibility.service';
import { Activity } from '../profiles/entities/activity.entity';
import { SocialLink } from '../profiles/entities/social-link.entity';
import { WorkItem } from '../profiles/entities/work-item.entity';
import { Profile } from '../users/entities/profile.entity';
import { Community } from '../communities/entities/community.entity';
import { Event as GatheringEvent } from '../events/entities/event.entity';
import { Subprofile } from '../subprofiles/entities/subprofile.entity';
import { PublicProfilesController } from './public-profiles.controller';
import { PublicProfilesService } from './public-profiles.service';

/**
 * Kept as its own module rather than a route on `ProfilesModule`, because the
 * separation is the safety property. `ProfilesService` is the authenticated
 * read path: it injects the vouch, connections, block-filter and handles
 * services and returns `FullProfileResponse`, a shape that carries private
 * fields. Nothing in here can reach any of that — this module owns a handful of
 * read-only repositories, no cross-feature services, and a mapper that names
 * every field it emits. A future field added to the member-facing profile
 * response cannot arrive on the public web through a helper this module does not
 * import. `Activity` is read-only here. Its rows are write-filtered to
 * public-visible actions before they ever exist (see the profiles
 * `ActivityListener`), AND re-checked at read time by
 * `ActivityVisibilityService`: a subject can be made private after its row was
 * written, and this is the one surface serving a logged-out visitor.
 *
 * `MemberPreferences` is registered for the gate only. It is read as a JOIN
 * predicate in `PublicProfilesService` and never projected — see the entity's
 * own note about why no other query in the codebase joins that table.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      Profile,
      SocialLink,
      WorkItem,
      // Read-only here: the newest activity rows for a published profile.
      // Write-filtered by the profiles `ActivityListener`, AND re-checked at
      // read time by `ActivityVisibilityService` (SOC-17), because a subject
      // can be made private after its row was written.
      Activity,
      MemberPreferences,
      // The three subject tables `ActivityVisibilityService` re-checks. All
      // read-only, all projected by nothing here: the gate reads them to decide
      // whether a row may be served, and the mapper never sees them.
      Community,
      GatheringEvent,
      Subprofile,
    ]),
    // `ContentModerationService` — a moderator takedown on a `member` subject
    // 404s the published profile too, so the open web never serves a member the
    // moderators have hidden or removed.
    ContentModerationModule,
    // `HandlesService`, read-only, for `previousProfileOwnerOf` alone (PRD-204,
    // forwarding a username its owner renamed away from). This is the handle
    // NAMESPACE ledger, not the authenticated profile read path the note above
    // is about: it holds no member data, and the whole reason to import it
    // rather than re-query `handle_history` here is that the reclaim rule must
    // have exactly one spelling. A second one would drift, and a drifted answer
    // on this route forwards a stranger to the wrong member. The service's
    // write methods all take an `EntityManager` from their caller, so nothing
    // on this route can reach the registry except to read it.
    HandlesModule,
    // `PublicCopiesService`: the avatar and work images this page emits are
    // public copies (`public-copies/...`), because every `/files/*` object is
    // served to signed-in active members only. It holds no member data: it
    // copies the image it is handed and records the copy.
    PublicCopiesModule,
  ],
  controllers: [PublicProfilesController],
  providers: [
    PublicProfilesService,
    // Provided directly rather than by importing `ProfilesModule`. This
    // module's isolation from the authenticated read path IS the safety
    // property described above, and `ActivityVisibilityService` depends on
    // nothing but four read-only repositories, so a local instance keeps that
    // property intact.
    ActivityVisibilityService,
  ],
})
export class PublicProfilesModule {}
