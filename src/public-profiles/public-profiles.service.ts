import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, SelectQueryBuilder } from 'typeorm';
import { shownAvatarValue } from '../common/member-ref';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { MEMBER_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';
import { HandlesService } from '../handles/handles.service';
import { MemberPreferences } from '../preferences/entities/member-preferences.entity';
import { PublicCopySurface } from '../public-copies/entities/public-copy.entity';
import {
  PublicCopiesService,
  type PublicCopyTarget,
} from '../public-copies/public-copies.service';
import { Activity } from '../profiles/entities/activity.entity';
import { ActivityVisibilityService } from '../profiles/activity-visibility.service';
import { dedupeActivity } from '../profiles/activity-describe';
import { SocialLink } from '../profiles/entities/social-link.entity';
import { WorkItem } from '../profiles/entities/work-item.entity';
import { Profile, ProfileVisibility } from '../users/entities/profile.entity';
import { UserStatus } from '../users/entities/user.entity';
import {
  PublicProfileImages,
  PublicProfileResponse,
  toPublicProfile,
} from './public-profile-response';

/**
 * The ONE message every rejection uses. "No such slug", "exists but not
 * published", "deactivated" and "visibility is not open" MUST be
 * indistinguishable: a distinct status or wording for any of them turns this
 * endpoint into an oracle that confirms a member exists, which is precisely the
 * fact an un-published member is trying not to disclose. See the controller for
 * why this is 404 and never 403.
 */
const NOT_FOUND_MESSAGE = 'Profile not found';

@Injectable()
export class PublicProfilesService {
  constructor(
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    @InjectRepository(SocialLink)
    private readonly socialLinks: Repository<SocialLink>,
    @InjectRepository(WorkItem)
    private readonly workItems: Repository<WorkItem>,
    @InjectRepository(Activity)
    private readonly activities: Repository<Activity>,
    private readonly activityVisibility: ActivityVisibilityService,
    private readonly contentModeration: ContentModerationService,
    // Read-only here, and only for `previousProfileOwnerOf` (PRD-204). The
    // module's isolation note is about not reaching the authenticated PROFILE
    // read path; the handle registry is a different thing, a namespace ledger
    // that already decides who owns a username. Resolving a renamed-away-from
    // username against a second, local spelling of that rule is how the two
    // answers drift apart, and a drifted answer here forwards a stranger's
    // traffic to the wrong member. Nothing in this file writes to the registry.
    private readonly handles: HandlesService,
    // Members-only images: every `/files/*` object is served to signed-in
    // active members only, so this page emits public copies of the avatar
    // and work images (`public-copies/...`, naming nobody), made only after
    // the gates below passed. `GET /files/*` serves a copy only while the
    // page stays published (`profile.eligibility.ts`).
    private readonly publicCopies: PublicCopiesService,
  ) {}

  // The public page shows the same short "Recent activity" window the
  // member-facing profile does. Only reached after the publish + takedown
  // gates, and every row is already write-filtered to public-visible actions.
  private static readonly ACTIVITY_LIMIT = 6;

  /**
   * Resolve a published profile for an anonymous caller.
   *
   * ---------------------------------------------------------------------------
   * THE GATE: all four conditions, expressed as inner joins in one query
   * ---------------------------------------------------------------------------
   * 1. `member_preferences.public_profile_enabled = true`. This is the switch
   *    the member actually flipped, and this endpoint is the thing that finally
   *    makes it mean something (it was inert until now — see the column doc).
   *    Modelled as an INNER JOIN so the "member never opened the settings page,
   *    so there is no row" case falls through to not-found. That is the correct
   *    reading: `DEFAULT_PUBLIC_PROFILE_ENABLED` is `false`, and a publication
   *    switch must fail closed on a missing row, never open.
   *
   * 2. `users.status = 'active'`. Deactivation (an explicit "pause my account")
   *    and the 30-day erasure grace period both set `deactivated` — see
   *    `AddDeactivatedStatus1782800710000`, whose entire premise is that the
   *    codebase's existing `status = 'active'` predicates are what make hiding
   *    real. This is one of those predicates, so a member who deactivates or
   *    requests deletion vanishes from the open web on their next request, with
   *    no extra bookkeeping and nothing to remember to wire up. `suspended` is
   *    excluded by the same clause, which is also what we want: a suspended
   *    member should not keep a published page.
   *
   * 3. `profiles.visibility = 'open'`.
   *
   * 4. `profiles.hidden_until` is null or already in the past. "Hide me for 24
   *    hours" (member profile v2 Task 6) takes a member out of every non-owner
   *    viewer's results while it is live, the same self-hide gate
   *    `ProfilesService.assertVisibleOrNotFound` applies to the in-app profile
   *    (`profiles.service.ts`, the `hiddenUntil` check). An anonymous visitor
   *    on the open web is a non-owner viewer too, and the indexable page must
   *    not keep serving name, face, bio and links while the in-app profile is
   *    hidden: that would make the public page the one surface a 24-hour
   *    self-hide fails to cover.
   *
   * ---------------------------------------------------------------------------
   * VISIBILITY COMPOSITION RULE: the public flag INTERSECTS visibility, never
   * overrides it. An anonymous viewer must never see more than the least
   * privileged signed-in member sees.
   * ---------------------------------------------------------------------------
   * `ProfilesService.canViewFull` grants the full profile to the owner, to
   * everyone when `visibility = open`, and to accepted connections when
   * `visibility = network`; `private` gives everyone but the owner the limited
   * card. An anonymous caller is not the owner and can never be a connection,
   * so under those same rules they are the LEAST privileged viewer possible.
   * Therefore only `open` can be published: for `network` and `private` the
   * member has said the detail is contingent on a relationship the open web
   * cannot have, and `public_profile_enabled` is not a licence to dissolve that
   * condition. Turning the flag on while set to `network`/`private` is a
   * contradictory pair of settings, and the safe resolution of a contradiction
   * about disclosure is the narrower one.
   *
   * The tempting alternative — serve the LIMITED card for `network`/`private`,
   * mirroring what a non-connected member gets — is rejected on two grounds.
   * It would still publish a real profile (name, avatar, tagline) to the open
   * web from a setting that means "not by default"; and `LimitedProfileResponse`
   * carries `vouchCount` and `verified` via `ProfileCard`, both of which are on
   * this endpoint's forbidden list, so it is not a shape that could be published
   * as-is anyway. Not-found is the honest answer.
   */
  async getBySlug(slug: string): Promise<PublicProfileResponse> {
    // PRD-204: a slug with no published profile may be a username this member
    // renamed away from and still holds the reclaim reservation for.
    // `throwMovedOrNotFound` always throws, so the `??` branch never yields.
    const profile =
      (await this.publishedProfileQuery()
        .andWhere('p.slug = :slug', { slug })
        .getOne()) ?? (await this.throwMovedOrNotFound(slug));

    // Moderator takedown gate. An anonymous caller is never the owner and never
    // staff, so a `hide_content`/`remove_content` on this member is absolute
    // here — the open web must not serve a hidden/removed member. The SAME
    // not-found answer as every other gate above, for the same reason: the
    // rejection must not distinguish "taken down" from "never existed". Checked
    // by slug OR userId, matching how a member is addressed in a report.
    if (
      await MEMBER_MODERATION_SUBJECT.isTakenDown(this.contentModeration, {
        slug: profile.slug,
        userId: profile.userId,
      })
    ) {
      throw new NotFoundException(NOT_FOUND_MESSAGE);
    }

    // Only reached once the profile is confirmed published, so an un-published
    // member's socials/work/activity are never even read out of the database.
    const [socials, work, activity] = await Promise.all([
      this.socialLinks.find({
        where: { userId: profile.userId },
        order: { position: 'ASC' },
      }),
      this.workItems.find({
        where: { userId: profile.userId },
        order: { position: 'ASC' },
      }),
      this.activities.find({
        where: { userId: profile.userId },
        order: { occurredAt: 'DESC' },
        // Read past the window so rows dropped by the visibility re-check or
        // collapsed by `dedupeActivity` below still leave the page full.
        take: PublicProfilesService.ACTIVITY_LIMIT * 2,
      }),
    ]);

    // Re-check every row against its subject's CURRENT visibility before it
    // reaches the open web. The write-time gate only knew what was public at
    // the instant of the action, and this is the one surface that serves a
    // logged-out visitor. `filterVisible` also purges what it rejects, so the
    // row stops being served to every audience. `null`
    // viewer: this endpoint has no session, so PRD-414's RSVP-visibility gate
    // treats the caller as a stranger to every attendee.
    // Repeat rows about one subject (a persona re-published, an event
    // re-RSVP'd) then collapse to the newest, the same as the member profile.
    const visibleActivity = dedupeActivity(
      await this.activityVisibility.filterVisible(activity, null),
    ).slice(0, PublicProfilesService.ACTIVITY_LIMIT);

    const images = await this.publicImagesFor(profile, work);
    return toPublicProfile(profile, socials, work, visibleActivity, images);
  }

  /**
   * The public copies the page emits, resolved only once every gate above
   * passed. The avatar honours `photoVisible` before any copy is made, so a
   * hidden photo is never copied under a public prefix. `publicValuesFor`
   * reads every stored copy of the page with one query, is best effort and
   * answers null on failure, so a storage error shows initials or no image
   * and never fails the page.
   */
  private async publicImagesFor(
    profile: Profile,
    work: WorkItem[],
  ): Promise<PublicProfileImages> {
    const targets: PublicCopyTarget[] = work.map((workItem) => ({
      surface: PublicCopySurface.ProfileWork,
      userId: profile.userId,
      targetRef: workItem.id,
    }));
    const sourceValues: (string | null)[] = work.map(
      (workItem) => workItem.imageUrl,
    );
    // The shared photo gate: a hidden photo, or none at all, asks for no
    // avatar copy. A null source would have answered null with no read.
    const shownAvatar = shownAvatarValue(profile);
    const isAvatarCopyWanted = shownAvatar !== null;
    if (isAvatarCopyWanted) {
      targets.unshift({
        surface: PublicCopySurface.ProfileAvatar,
        userId: profile.userId,
      });
      sourceValues.unshift(shownAvatar);
    }
    const publicValues = await this.publicCopies.publicValuesFor(
      targets,
      sourceValues,
    );
    const avatarValue = isAvatarCopyWanted
      ? (publicValues.shift() ?? null)
      : null;
    const workImageValues = publicValues;
    return {
      avatarValue,
      workImageValueByItemId: new Map(
        work.map((workItem, index) => [
          workItem.id,
          workImageValues[index] ?? null,
        ]),
      ),
    };
  }

  /**
   * THE GATE, as a builder, so every path that resolves a profile for the open
   * web goes through the same four conditions. Read the long note on
   * `getBySlug` for why each one is here.
   *
   * Factored out for the moved-username path below, which has to answer the
   * same question about a DIFFERENT member (the one who used to hold the
   * requested name) and must not answer it more loosely. Written as joins
   * rather than as fetch-then-check-in-JS for the reason that has always
   * applied: there is then no intermediate state in which a profile row that
   * fails a gate is sitting in a variable next to a response mapper.
   *
   * The builder already holds the `where`, so callers add `andWhere`. A second
   * `where` would RESET the clause and drop the visibility gate with it.
   */
  private publishedProfileQuery(): SelectQueryBuilder<Profile> {
    return (
      this.profiles
        .createQueryBuilder('p')
        .innerJoin('p.user', 'u', 'u.status = :active', {
          active: UserStatus.Active,
        })
        .innerJoin(
          MemberPreferences,
          'mp',
          'mp.user_id = p.user_id AND mp.public_profile_enabled = true',
        )
        .where('p.visibility = :open', { open: ProfileVisibility.Open })
        // Self-hide gate (member profile v2 Task 6, "Hide me for 24 hours"),
        // same raw predicate `ProfilesService.applyMemberVisibilityGates` and
        // `FeedService`/`MemberSuggestionsService` apply over their own query
        // builders: a live `hidden_until` excludes the member from every
        // non-owner reader, and an anonymous open-web visitor is never the
        // owner.
        .andWhere('(p.hidden_until IS NULL OR p.hidden_until <= now())')
    );
  }

  /**
   * Whether a moderator takedown stands against any of these member keys,
   * read through `MEMBER_MODERATION_SUBJECT` (slug or user id, hidden or
   * removed) in one batched lookup.
   */
  private async isAnyTakenDown(
    memberKeys: readonly { slug: string; userId: string }[],
  ): Promise<boolean> {
    const takenDown = await MEMBER_MODERATION_SUBJECT.takenDownAmong(
      this.contentModeration,
      memberKeys,
    );
    return takenDown.size > 0;
  }

  /**
   * PRD-204, the anonymous half. This is the address a member prints on a card,
   * puts in a bio, or hands to someone off the platform, so it is the link most
   * likely to be old and least likely to be re-shared. Until now a rename broke
   * every one of them, and the person who hit the wall was a stranger with no
   * account and no way to search for anybody.
   *
   * The forwarding is bounded by the same window that protects the name:
   * `previousProfileOwnerOf` answers only while the reclaim cooldown is running
   * and nobody holds the name in the live registry. Once it lapses, or somebody
   * else claims the name, this stops answering, so a new owner can never
   * inherit traffic meant for the previous one. Nothing is cached, here or in
   * the response: the controller sets `Cache-Control: no-store` before the
   * lookup, so it lands on this 404 too.
   *
   * ---------------------------------------------------------------------------
   * WHY THE GATE RUNS AGAIN, ON THE OTHER MEMBER
   * ---------------------------------------------------------------------------
   * The caller is anonymous and a public profile is opt-in, so "that username
   * moved" is a disclosure in its own right: it says an account still exists.
   * A member who renamed AND turned their public page off has said no twice,
   * and must be indistinguishable from a name nobody ever held. So the previous
   * owner's CURRENT profile is resolved through `publishedProfileQuery` (the
   * publication switch, `users.status = active`, `visibility = open`) and then
   * through the takedown gate, exactly as a first-hand visit would be, before
   * anything is emitted. Only a member whose page a stranger could already open
   * at its new address can forward to it, which is why the payload discloses
   * nothing that address does not.
   *
   * The old slug is checked for a takedown too, alongside the current one: a
   * report filed against the name the member used to hold still names them.
   *
   * The payload is an application-level 404 rather than an HTTP 301/308, and
   * the shape matches `ProfilesService.throwMovedOrNotFound` so the SPA branch
   * stays one function. A 301/308 is permanently cacheable, and this forwarding
   * MUST expire with the reclaim cooldown; and `fetch` follows a redirect
   * transparently, so the app would render the profile under the dead URL and
   * never correct the address bar.
   *
   * Never returns. The caller treats it as a throw.
   */
  private async throwMovedOrNotFound(slug: string): Promise<never> {
    const previousOwnerUserId = await this.handles.previousProfileOwnerOf(slug);
    if (!previousOwnerUserId) {
      throw new NotFoundException(NOT_FOUND_MESSAGE);
    }
    const moved = await this.publishedProfileQuery()
      .andWhere('p.user_id = :previousOwnerUserId', { previousOwnerUserId })
      .getOne();
    if (!moved) {
      throw new NotFoundException(NOT_FOUND_MESSAGE);
    }
    // The requested old slug, the current slug and the user id: a report
    // filed under any of the three keeps the forward closed.
    if (
      await this.isAnyTakenDown([
        { slug: moved.slug, userId: moved.userId },
        { slug, userId: moved.userId },
      ])
    ) {
      throw new NotFoundException(NOT_FOUND_MESSAGE);
    }
    throw new NotFoundException({
      code: 'PROFILE_MOVED',
      message: 'That username has moved',
      slug: moved.slug,
    });
  }
}
