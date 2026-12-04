import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ObjectLiteral, Repository, SelectQueryBuilder } from 'typeorm';
import { CINEMA_ACCESS } from '../cinema/cinema-access.feature';
import { titleVisibleThroughBlocksSql } from '../cinema/cinema-block-sql';
import { visibleCinemaTitleSql } from '../cinema/cinema-visibility';
import { CinemaTitle } from '../cinema/entities/cinema-title.entity';
import { LISTING_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';
import { GATED_ACCESS_TIERS } from '../communities/community-gate';
import { RosterRole } from '../communities/entities/community-member.entity';
import {
  AccessTier,
  Community,
} from '../communities/entities/community.entity';
import {
  ownRosterRowCountsSql,
  parentStaffOfSpaceSql,
} from '../communities/subcommunity-rules';
import {
  Event,
  EventStatus,
  EventVisibility,
} from '../events/entities/event.entity';
import {
  EVENT_MODERATION_SUBJECT_TYPE,
  effectiveRoleSpaceSql,
} from '../events/event-read-surfaces';
import { FlatmateProfile } from '../flatmate-profiles/entities/flatmate-profile.entity';
import { UserStatus } from '../users/entities/user.entity';
import { ForumThread } from '../forum/entities/forum-thread.entity';
import { forumThreadCommunityOpenSql } from '../forum/forum-community-closure';
import { forumThreadLiveSql } from '../forum/forum-threads.service';
import {
  HousingListing,
  HousingListingStatus,
} from '../housing-listings/entities/housing-listing.entity';
import { Job } from '../jobs/entities/job.entity';
import {
  Landlord,
  LandlordStatus,
} from '../landlords/entities/landlord.entity';
import { Listing, ListingStatus } from '../listings/entities/listing.entity';
import { MagazineArticle } from '../magazine/entities/magazine-article.entity';
import { FeatureKey, isFeatureLaunched } from '../launchedFeatures';
import { BlockFilterService } from '../social/block-filter.service';
import {
  StudioRelease,
  StudioReleaseStatus,
} from '../studio/entities/studio-release.entity';
import { StudioPlaylist } from '../studio/entities/studio-playlist.entity';
import { StudioTrack } from '../studio/entities/studio-track.entity';
import { STUDIO_ACCESS } from '../studio/studio-access.feature';
import { episodeReleasedSql } from '../studio/studio-episode-rule';
import {
  creditPersonaCreatorIdSql,
  notWithheldTrackSql,
  personaCreatorBlockExemptSql,
  playlistOpenToViewerSql,
} from '../studio/studio-playlist-visibility';
import {
  listenablePersonaSql,
  withdrawnReleaseSql,
} from '../studio/studio-visibility';
import {
  unlinkedPersonaByIdSql,
  unlinkedPersonaSql,
} from '../subprofiles/persona-creator-gates';
import { SavedItem, SavedKind } from './entities/saved-item.entity';
import { toSavedId } from './saved-ref.util';
import { unlinkedPersonaCreditStandsSql } from '../studio/studio-discovery-sql';

/** The subject columns availability resolution reads off a saved item. */
export type SavedSubjectRef = Pick<SavedItem, 'subjectType' | 'subjectId'>;

/**
 * Whose eyes the resolution runs through. A string is the id of a signed-in
 * ACTIVE member, which is the same bar `ActiveMemberGuard` sets on every
 * member-only read below. `null` is a signed-out viewer. No route passes it
 * today: `GET /saved-lists/:token` is members-only, so it survives as the
 * default for direct callers and specs, and it resolves conservatively.
 */
export type SavedViewerId = string | null;

/**
 * Postgres refuses a `uuid` comparison against a non-uuid literal with a
 * `22P02` error rather than returning no rows, so an id that cannot be a uuid
 * is dropped before it reaches a uuid-keyed lookup. A saved subject id is
 * member-supplied through the composite ref in the URL, so this is reachable.
 */
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where a saved film opens: the film page, addressed by its current slug. */
export const SAVED_FILM_HREF_PREFIX = '/cinema/films/';

/** The feature whose launch flag gates each kind's own pages. A saved item
 *  pointing into an unlaunched surface has nowhere to navigate: every route
 *  that would render it is 404ed by `LaunchedFeaturesGuard`, so it reads as
 *  unavailable until the flag flips, at which point it comes back on its own. */
const FEATURE_BY_KIND: Record<SavedKind, FeatureKey> = {
  [SavedKind.Article]: 'magazine',
  [SavedKind.Film]: 'cinema',
  [SavedKind.Job]: 'jobs',
  [SavedKind.Post]: 'forum',
  [SavedKind.Event]: 'events',
  [SavedKind.Group]: 'communities',
  [SavedKind.Housing]: 'housingListings',
  [SavedKind.Flatmate]: 'flatmateProfiles',
  [SavedKind.Landlord]: 'landlords',
  [SavedKind.Listing]: 'listings',
  [SavedKind.StudioRelease]: 'studio',
  [SavedKind.StudioTrack]: 'studio',
  [SavedKind.StudioPlaylist]: 'studio',
};

/**
 * Resolves, for a page of saved items, which ones still have something on the
 * other end of them (PRD-169).
 *
 * A saved item has always carried a real reference to its subject
 * (`subject_type` + `subject_id` — see `SavedItem`), so nothing here is
 * reconstructing a lost link. What was missing is that NOTHING EVER ASKED
 * whether that subject was still there: `GET /me/saved` and the public share
 * read returned the presentational snapshot verbatim, so a thread that was
 * deleted, a listing taken down, a community turned private and a housing post
 * that filled all kept rendering as a live card pointing at a page that
 * answers 404. On a shared list that lands on somebody who did not save any of
 * it and cannot tell a stale card from a live one.
 *
 * ONE QUERY PER KIND PRESENT ON THE PAGE, never one per item. The subject ids
 * are grouped by kind and each kind's rule runs as a single `slug IN (...)`
 * (or `id IN (...)`) lookup with its module's own visibility predicates folded
 * into the same statement. A page of twenty saved threads costs one query; a
 * mixed page costs at most one per distinct kind on it.
 *
 * EVERY RULE MIRRORS THE SUBJECT MODULE'S OWN READ GATE, deliberately, because
 * the alternative is a saved card that discloses something the subject's own
 * page would 404. A private community's thread title must not leak back
 * through a bookmark, so `post` re-applies `ForumThreadsService.loadOr404`'s
 * block check and private-community check; `group` re-applies
 * `CommunitiesService.getBySlug`'s private/archived/takedown trio; and so on
 * per kind below. When a rule cannot be answered cheaply for a viewer (an
 * event on one of the four per-viewer audience tiers), the answer is
 * "unavailable" rather than a guess: withholding a card the member still has
 * the title of is recoverable, and disclosing one they should not see is not.
 */
@Injectable()
export class SavedAvailabilityService {
  constructor(
    @InjectRepository(SavedItem)
    private readonly savedItems: Repository<SavedItem>,
    private readonly blockFilter: BlockFilterService,
  ) {}

  /**
   * The subset of `refs` whose subject the viewer can still open, as a set of
   * composite `${kind}:${subjectId}` keys (`toSavedId`) so a caller can test a
   * row with one lookup.
   */
  async availableRefs(
    refs: readonly SavedSubjectRef[],
    viewerId: SavedViewerId,
  ): Promise<Set<string>> {
    const available = new Set<string>();
    if (!refs.length) return available;

    const idsByKind = new Map<SavedKind, Set<string>>();
    for (const ref of refs) {
      const existing = idsByKind.get(ref.subjectType);
      if (existing) {
        existing.add(ref.subjectId);
      } else {
        idsByKind.set(ref.subjectType, new Set([ref.subjectId]));
      }
    }

    // Kinds run concurrently: they touch unrelated tables, so there is nothing
    // to serialize them for, and the page waits on the slowest rather than the
    // sum. Bounded by the number of DISTINCT kinds on the page (ten at the
    // absolute maximum), so this cannot fan out with page size.
    await Promise.all(
      [...idsByKind].map(async ([kind, ids]) => {
        const resolved = await this.resolveKind(kind, [...ids], viewerId);
        for (const subjectId of resolved) {
          available.add(toSavedId(kind, subjectId));
        }
      }),
    );

    return available;
  }

  /**
   * Studio open demo pages: the subset of `refs` whose Studio release or
   * track is unavailable because staff took the release down, for a viewer
   * who could otherwise hear it (Studio grant held, persona listenable, no
   * block either way). The member's library reads those rows "withdrawn"
   * and links them to the release page, which answers 410. Every other
   * kind and every other cause is absent, so a dead thread or a blocked
   * artist never reads as withdrawn.
   *
   * Callers pass the rows `availableRefs` left out. At most one query per
   * Studio kind, and none for a page with no Studio release or track.
   */
  async withdrawnRefs(
    refs: readonly SavedSubjectRef[],
    viewerId: SavedViewerId,
  ): Promise<Set<string>> {
    const withdrawn = new Set<string>();
    if (viewerId === null || !isFeatureLaunched('studio')) return withdrawn;
    const uuidsOfKind = (kind: SavedKind): string[] => [
      ...new Set(
        refs
          .filter(
            (ref) =>
              ref.subjectType === kind && UUID_PATTERN.test(ref.subjectId),
          )
          .map((ref) => ref.subjectId),
      ),
    ];
    const releaseIds = uuidsOfKind(SavedKind.StudioRelease);
    const trackIds = uuidsOfKind(SavedKind.StudioTrack);
    const [releaseKeys, trackKeys] = await Promise.all([
      releaseIds.length
        ? this.resolveWithdrawnStudioReleases(releaseIds, viewerId)
        : Promise.resolve<string[]>([]),
      trackIds.length
        ? this.resolveWithdrawnStudioTracks(trackIds, viewerId)
        : Promise.resolve<string[]>([]),
    ]);
    for (const releaseId of releaseKeys) {
      withdrawn.add(toSavedId(SavedKind.StudioRelease, releaseId));
    }
    for (const trackId of trackKeys) {
      withdrawn.add(toSavedId(SavedKind.StudioTrack, trackId));
    }
    return withdrawn;
  }

  /** The subset of `subjectIds` of one kind that still resolve for the viewer. */
  private async resolveKind(
    kind: SavedKind,
    subjectIds: string[],
    viewerId: SavedViewerId,
  ): Promise<string[]> {
    // Two cheap refusals before any SQL: a kind whose whole surface is not
    // launched has no page to navigate to, and a signed-out viewer can read
    // none of these kinds whatever the row says. Every subject module puts
    // `ActiveMemberGuard` on its controller class, the business directory
    // included since 2026-12-02, so such a card would land on a sign-in wall.
    // This is the only signed-out check: every resolver below takes a
    // signed-in member's id as a plain string.
    if (!isFeatureLaunched(FEATURE_BY_KIND[kind])) return [];
    if (viewerId === null) return [];

    switch (kind) {
      case SavedKind.Article:
        return this.resolveArticles(subjectIds);
      case SavedKind.Film:
        return this.resolveFilms(subjectIds, viewerId);
      case SavedKind.Job:
        return this.resolveJobs(subjectIds, viewerId);
      case SavedKind.Post:
        return this.resolveThreads(subjectIds, viewerId);
      case SavedKind.Event:
        return this.resolveEvents(subjectIds, viewerId);
      case SavedKind.Group:
        return this.resolveCommunities(subjectIds, viewerId);
      case SavedKind.Housing:
        return this.resolveHousingListings(subjectIds, viewerId);
      case SavedKind.Flatmate:
        return this.resolveFlatmateProfiles(subjectIds, viewerId);
      case SavedKind.Landlord:
        return this.resolveLandlords(subjectIds);
      case SavedKind.Listing:
        return this.resolveListings(subjectIds);
      case SavedKind.StudioRelease:
        return this.resolveStudioReleases(subjectIds, viewerId);
      case SavedKind.StudioTrack:
        return this.resolveStudioTracks(subjectIds, viewerId);
      case SavedKind.StudioPlaylist:
        return this.resolveStudioPlaylists(subjectIds, viewerId);
    }
  }

  /**
   * `MagazineService.getArticleBySlug`: published and not future-dated. A
   * scheduled piece and an unknown slug are one state on purpose there, and so
   * they are here.
   */
  private async resolveArticles(slugs: string[]): Promise<string[]> {
    const queryBuilder = this.queryBuilderFor(MagazineArticle, 'article')
      .where('article.slug IN (:...slugs)', { slugs })
      .andWhere('article.publishedAt IS NOT NULL')
      .andWhere('article.publishedAt <= now()');
    return this.subjectKeys(queryBuilder, 'article.slug');
  }

  /**
   * Cinema v1, a granted member's card. A saved film is addressed by its title
   * uuid. It is available when the viewer holds a Cinema grant and the title
   * passes `visibleCinemaTitleSql` (ready, published, not taken down), so a
   * film taken down or unpublished after it was saved reads unavailable on the
   * next request and comes back on a restore. A revoked grant reads every film
   * unavailable, which is what Cinema shows them. A film the Cinema block rule
   * hides from the viewer (a director or co-director whose persona creator is
   * blocked either way with them) reads unavailable the same way, so a block
   * looks like a takedown. A non-uuid subject id resolves to nothing rather
   * than erroring the whole page.
   */
  private async resolveFilms(
    subjectIds: string[],
    viewerId: string,
  ): Promise<string[]> {
    const ids = subjectIds.filter((subjectId) => UUID_PATTERN.test(subjectId));
    if (!ids.length) return [];
    const queryBuilder = this.queryBuilderFor(CinemaTitle, 'title')
      .where('title.id IN (:...ids)', { ids })
      .andWhere(visibleCinemaTitleSql('title'))
      .andWhere('title.publishedAt <= now()')
      .andWhere(
        CINEMA_ACCESS.holdsGrantSql(
          'saved_cinema_grant',
          ':savedCinemaViewerId',
        ),
        { savedCinemaViewerId: viewerId },
      )
      .andWhere(titleVisibleThroughBlocksSql('title', ':savedCinemaViewerId'));
    return this.subjectKeys(queryBuilder, 'title.id');
  }

  /**
   * The live href of each available saved film, keyed by saved id
   * (`film:<uuid>`). Slugs are editable with no redirect, so the snapshot a
   * client stored at save time can point at a slug that no longer exists; the
   * current slug always wins. One query for the whole page, and none when the
   * page holds no available film.
   */
  async filmHrefs(
    availableRefs: ReadonlySet<string>,
    rows: readonly SavedSubjectRef[],
  ): Promise<Map<string, string>> {
    const hrefBySavedId = new Map<string, string>();
    const filmIds = [
      ...new Set(
        rows
          .filter(
            (row) =>
              row.subjectType === SavedKind.Film &&
              availableRefs.has(toSavedId(row.subjectType, row.subjectId)),
          )
          .map((row) => row.subjectId),
      ),
    ];
    if (!filmIds.length) return hrefBySavedId;
    const titleRows = await this.savedItems.manager.query<
      { id: string; slug: string }[]
    >('SELECT "id", "slug" FROM "cinema_titles" WHERE "id" = ANY($1::uuid[])', [
      filmIds,
    ]);
    for (const titleRow of titleRows) {
      hrefBySavedId.set(
        toSavedId(SavedKind.Film, titleRow.id),
        `${SAVED_FILM_HREF_PREFIX}${titleRow.slug}`,
      );
    }
    return hrefBySavedId;
  }

  /**
   * `JobsService.getBySlug`: the row exists and carries no takedown. A CLOSED
   * posting stays available on purpose, exactly as that route does — a closed
   * job still has a page, and a member who bookmarked it did so to keep the
   * record. The poster is exempt from the takedown gate there and here.
   */
  private async resolveJobs(
    slugs: string[],
    viewerId: string,
  ): Promise<string[]> {
    const queryBuilder = this.queryBuilderFor(Job, 'job').where(
      'job.slug IN (:...slugs)',
      { slugs },
    );
    this.excludeModerated(queryBuilder, ['job'], '"job"."slug"', {
      // `savedViewerId` is the bound name `excludeModerated` supplies; the
      // exemption predicate must spell it the same or Postgres refuses the
      // statement outright for an undefined parameter.
      exemptWhen: '"job"."poster_id" = :savedViewerId',
      viewerId,
    });
    return this.subjectKeys(queryBuilder, 'job.slug');
  }

  /**
   * `ForumThreadsService.loadOr404`, predicate for predicate: the thread
   * exists, its author is not blocked in either direction, and the community
   * gate `isCommunityThreadHiddenFrom` draws holds for the viewer (SEC-168):
   * every gated tier (`request`, `invite`, `private`) hides a thread from a
   * viewer with no effective role unless it is cross-posted to the forum
   * (PRD-407), and the community's takedown, archive and parent closures
   * (`forumThreadCommunityOpenSql`) hide it from everyone they close it to,
   * cross-posted or not. A thread whose community row is gone fails closed.
   *
   * Blocks only, no mute. `loadOr404` checks the same way and says why: a mute
   * is a soft silence that keeps content out of feeds and lists, and opening
   * something you deliberately bookmarked is a direct navigation, not a feed.
   *
   * The `deleted_at` predicate is applied ONLY when the column exists in the
   * entity metadata. Thread-level soft delete is landing separately (contract
   * C1, owned by another agent); probing the metadata rather than the property
   * means this file neither declares that column nor breaks before it arrives,
   * and starts excluding deleted threads the moment it does, with no second
   * edit here.
   *
   * THE SCHEDULED/UNDER-REVIEW GATE IS IMPORTED, NOT RE-SPELLED. This method
   * had fallen exactly one predicate behind `loadOr404` the moment that gate
   * landed, so a bookmarked thread that was scheduled for next week or still
   * waiting on a moderator kept rendering its title on a saved list — the one
   * disclosure this whole resolver exists to prevent, arriving through the one
   * kind it re-implements by hand. `forumThreadLiveSql` is the forum's own
   * frozen predicate with this query's alias in it, so there is no third
   * spelling left to fall behind: a change to the gate reaches here by import.
   * It carries the archive hold too (ENG-765): a thread scheduled for after
   * its community's archive stays unavailable while the archive lasts, as a
   * scheduled thread does, with the same author arm.
   *
   * The AUTHOR's own rows pass it, as an OR arm, which `loadOr404` grants too
   * (`assertVisibleOr404` lets a member past the gate on their own thread). The
   * arm is affordable here and deliberately is not on the forum's browse query:
   * that one seeks through partial keyset indexes an `OR` would cost it, while
   * this is a bounded `slug IN (...)` lookup with no ORDER BY and therefore no
   * seek to lose. A member who bookmarked a thread they themself scheduled can
   * still open it, so reporting it as unavailable would be the wrong answer.
   */
  private async resolveThreads(
    slugs: string[],
    viewerId: string,
  ): Promise<string[]> {
    const queryBuilder = this.queryBuilderFor(ForumThread, 'thread').where(
      'thread.slug IN (:...slugs)',
      { slugs },
    );
    // The hidden author of an anonymous, non-official thread passes: a saved
    // thread turning unavailable for a viewer who blocked that member would
    // confirm who wrote it (coordinator ruling, the SEC-02 class; the forum's
    // own list uses `THREAD_AUTHOR_FILTER_COLUMN_SQL` the same way).
    this.blockFilter.excludeBlocked(
      queryBuilder,
      viewerId,
      `CASE WHEN "thread"."is_anonymous" AND NOT "thread"."is_official" THEN NULL ELSE "thread"."author_id" END`,
    );
    // The tier half of `isCommunityThreadHiddenFrom`. A cross-posted thread
    // skips it (PRD-407), as it does in `loadOr404`: its author chose to show
    // it to the whole forum. Otherwise the thread is hidden when its community
    // sits on a gated tier AND the viewer holds no effective role there: no
    // own roster row that counts (a space row counts only while the parent
    // row is held, `ownRosterRowCountsSql`) and no staff standing in a
    // space's parent (`parentStaffOfSpaceSql`). The gated tiers come from the
    // shared `GATED_ACCESS_TIERS`, so a tier added later is gated here too.
    queryBuilder.andWhere(
      `(
        "thread"."community_id" IS NULL
        OR "thread"."cross_posted" = true
        OR NOT EXISTS (
          SELECT 1 FROM "communities" "saved_com"
          WHERE "saved_com"."id" = "thread"."community_id"
            AND "saved_com"."access_tier" IN (:...savedGatedTiers)
            AND NOT EXISTS (
              SELECT 1 FROM "community_members" "saved_mem"
              WHERE "saved_mem"."community_id" = "saved_com"."id"
                AND "saved_mem"."user_id" = :savedViewerId
                AND ${ownRosterRowCountsSql('"saved_com"."id"', 'savedViewerId')}
            )
            AND NOT ${parentStaffOfSpaceSql('"saved_com"."id"', 'savedViewerId')}
        )
      )`,
      { savedGatedTiers: [...GATED_ACCESS_TIERS], savedViewerId: viewerId },
    );
    // The closure half (SEC-168): the community's takedown, archive and
    // parent closures, applied to a cross-posted thread too, and failing
    // closed on a missing community row. The same predicate the forum's
    // browse list ANDs on (`applyCommunityAccessFilter`).
    queryBuilder.andWhere(
      `(
        "thread"."community_id" IS NULL
        OR ${forumThreadCommunityOpenSql('"thread"', 'savedViewerId')}
      )`,
      { savedViewerId: viewerId },
    );
    if (this.hasColumn(ForumThread, 'deletedAt')) {
      queryBuilder.andWhere('"thread"."deleted_at" IS NULL');
    }
    queryBuilder.andWhere(
      `(${forumThreadLiveSql('"thread"')} OR "thread"."author_id" = :savedViewerId)`,
      { savedViewerId: viewerId },
    );
    return this.subjectKeys(queryBuilder, 'thread.slug');
  }

  /**
   * `EventsService.assertCanView`, as far as it can be answered in one
   * statement: published, no takedown, and an audience the viewer is plainly
   * in. `public` and `members` are that; `invite_only`, `network`,
   * `extended_network` and `community` are a per-viewer computation
   * (`EventAudienceGateService`) that has no batched form, so a saved item on
   * one of those tiers reads as unavailable unless the viewer organizes it.
   * Erring that way withholds a card whose title the member still sees. Erring
   * the other way would publish a gathering's existence to somebody its host
   * scoped away from them.
   *
   * A gathering a space hosts stays available only to a viewer with an
   * effective role in that space, or to its host and co-hosts (the F5 space
   * rule, `effectiveRoleSpaceSql`), as its page answers.
   *
   * A CANCELLED gathering stays available: its page renders the cancellation,
   * and answering "no longer available" for something whose page still
   * explains what happened would hide the very notice the member needs.
   *
   * The takedown is keyed by the event's uuid rather than its slug (see
   * `EventsService.SUBJECT_TYPE`'s call site), hence the `::text` cast against
   * `content_moderation.subject_id`, which is `varchar`.
   */
  private async resolveEvents(
    slugs: string[],
    viewerId: string,
  ): Promise<string[]> {
    const queryBuilder = this.queryBuilderFor(Event, 'event')
      .where('event.slug IN (:...slugs)', { slugs })
      .andWhere('event.status != :draftStatus', {
        draftStatus: EventStatus.Draft,
      });
    const isOrganizer = `(
      "event"."host_id" = :savedViewerId
      OR EXISTS (
        SELECT 1 FROM "event_cohosts" "saved_cohost"
        WHERE "saved_cohost"."event_id" = "event"."id"
          AND "saved_cohost"."user_id" = :savedViewerId
      )
    )`;
    queryBuilder.andWhere(
      `("event"."visibility" IN (:...savedOpenTiers) OR ${isOrganizer})`,
      {
        savedOpenTiers: [EventVisibility.Public, EventVisibility.Members],
        savedViewerId: viewerId,
      },
    );
    queryBuilder.andWhere(
      effectiveRoleSpaceSql('event', 'savedViewerId', 'hostOrCohost'),
      { savedViewerId: viewerId },
    );
    this.excludeModerated(
      queryBuilder,
      [EVENT_MODERATION_SUBJECT_TYPE],
      '"event"."id"::text',
      { exemptWhen: isOrganizer, viewerId },
    );
    return this.subjectKeys(queryBuilder, 'event.slug');
  }

  /**
   * `CommunitiesService.getBySlug`'s three gates: a PRIVATE community is
   * invisible to a non-member, an ARCHIVED one is invisible to everyone but
   * its own owner/mods, and a takedown does the same. Roster membership answers
   * all three in one `EXISTS` here — the staff exemption is narrower than
   * "on the roster", so a plain member of an archived or taken-down community
   * sees `unavailable`, which is what its own detail route gives them.
   */
  private async resolveCommunities(
    slugs: string[],
    viewerId: string,
  ): Promise<string[]> {
    const isStaffOfCommunity = `EXISTS (
      SELECT 1 FROM "community_members" "saved_mem"
      WHERE "saved_mem"."community_id" = "community"."id"
        AND "saved_mem"."user_id" = :savedViewerId
        AND "saved_mem"."role" IN (:...savedStaffRoles)
    )`;
    const queryBuilder = this.queryBuilderFor(Community, 'community')
      .where('community.slug IN (:...slugs)', { slugs })
      .andWhere(
        `(
          "community"."access_tier" != :savedPrivateTier
          OR EXISTS (
            SELECT 1 FROM "community_members" "saved_roster"
            WHERE "saved_roster"."community_id" = "community"."id"
              AND "saved_roster"."user_id" = :savedViewerId
          )
        )`,
        { savedPrivateTier: AccessTier.Private, savedViewerId: viewerId },
      )
      .andWhere(
        `("community"."archived_at" IS NULL OR ${isStaffOfCommunity})`,
        {
          savedStaffRoles: [
            RosterRole.Owner,
            RosterRole.CoOwner,
            RosterRole.Mod,
          ],
        },
      );
    this.excludeModerated(queryBuilder, ['community'], '"community"."slug"', {
      exemptWhen: isStaffOfCommunity,
      viewerId,
    });
    return this.subjectKeys(queryBuilder, 'community.slug');
  }

  /**
   * `HousingDirectoryService.detail`: live, no takedown, and neither FILLED nor
   * EXPIRED — with the owner exempt from that last pair, because the owner
   * reaches the same public detail route from their own listings view to
   * un-mark it. A lister blocked either way with the viewer withholds it too.
   */
  private async resolveHousingListings(
    slugs: string[],
    viewerId: string,
  ): Promise<string[]> {
    const queryBuilder = this.queryBuilderFor(HousingListing, 'housing')
      .where('housing.slug IN (:...slugs)', { slugs })
      .andWhere('housing.status = :liveStatus', {
        liveStatus: HousingListingStatus.Live,
      })
      .andWhere(
        `(
          ("housing"."filled_at" IS NULL AND "housing"."expires_at" > now())
          OR "housing"."owner_id" = :savedViewerId
        )`,
        { savedViewerId: viewerId },
      )
      // SEC-34: the detail route 404s a home whose lister is suspended, banned
      // or deactivated (the owner still reaches their own), so the saved card
      // stops reading available too.
      .andWhere(
        `(
          "housing"."owner_id" = :savedViewerId
          OR EXISTS (
            SELECT 1 FROM "users" "lister_user"
            WHERE "lister_user"."id" = "housing"."owner_id"
              AND "lister_user"."status" = :activeListerStatus
          )
        )`,
        { activeListerStatus: UserStatus.Active },
      );
    // A block either way 404s the detail route, so the saved card reads
    // unavailable too. One predicate inside the same statement.
    this.blockFilter.excludeBlocked(
      queryBuilder,
      viewerId,
      '"housing"."owner_id"',
    );
    this.excludeModerated(queryBuilder, ['housing'], '"housing"."slug"', {
      exemptWhen: null,
      viewerId,
    });
    return this.subjectKeys(queryBuilder, 'housing.slug');
  }

  /**
   * `FlatmateDirectoryService.detail`: the profile exists, its owner is not
   * blocked either way, and it carries no takedown. The owner is deliberately
   * NOT exempt from the takedown there ("leaving the public detail live for
   * them would leak the shareable link back into circulation"), so no exemption
   * here either.
   */
  private async resolveFlatmateProfiles(
    slugs: string[],
    viewerId: string,
  ): Promise<string[]> {
    const queryBuilder = this.queryBuilderFor(FlatmateProfile, 'flatmate')
      .where('flatmate.slug IN (:...slugs)', { slugs })
      // SEC-34: the detail route 404s a profile whose owner is not active.
      .andWhere(
        `(
          "flatmate"."owner_id" = :savedViewerId
          OR EXISTS (
            SELECT 1 FROM "users" "owner_user"
            WHERE "owner_user"."id" = "flatmate"."owner_id"
              AND "owner_user"."status" = :activeOwnerStatus
          )
        )`,
        { savedViewerId: viewerId, activeOwnerStatus: UserStatus.Active },
      );
    this.blockFilter.excludeBlocked(
      queryBuilder,
      viewerId,
      '"flatmate"."owner_id"',
    );
    this.excludeModerated(queryBuilder, ['flatmate'], '"flatmate"."slug"', {
      exemptWhen: null,
      viewerId,
    });
    return this.subjectKeys(queryBuilder, 'flatmate.slug');
  }

  /** `LandlordsService.loadLiveOr404`: live, and no takedown, for everyone. */
  private async resolveLandlords(slugs: string[]): Promise<string[]> {
    const queryBuilder = this.queryBuilderFor(Landlord, 'landlord')
      .where('landlord.slug IN (:...slugs)', { slugs })
      .andWhere('landlord.status = :liveStatus', {
        liveStatus: LandlordStatus.Live,
      });
    this.excludeModerated(queryBuilder, ['landlord'], '"landlord"."slug"', {
      exemptWhen: null,
      viewerId: null,
    });
    return this.subjectKeys(queryBuilder, 'landlord.slug');
  }

  /**
   * `DirectoryService.loadLiveOr404`: live, not hidden by its owner, and no
   * takedown under either subject type a business is reported under. A
   * PERMANENTLY CLOSED business stays available, as that route intends: every
   * link, bookmark and review ever pointed at it still resolves, and the page
   * renders the closure notice rather than erasing the record.
   *
   * The kind a shared list is mostly made of. Members only like every other
   * kind: `resolveKind` answers a signed-out viewer before this runs.
   */
  private async resolveListings(slugs: string[]): Promise<string[]> {
    const queryBuilder = this.queryBuilderFor(Listing, 'listing')
      .where('listing.slug IN (:...slugs)', { slugs })
      .andWhere('listing.status = :liveStatus', {
        liveStatus: ListingStatus.Live,
      })
      .andWhere('listing.isHiddenByOwner = false');
    this.excludeModerated(
      queryBuilder,
      [...LISTING_MODERATION_SUBJECT.subjectTypes],
      '"listing"."slug"',
      { exemptWhen: null, viewerId: null },
    );
    return this.subjectKeys(queryBuilder, 'listing.slug');
  }

  /**
   * Studio v1: the Studio pages' own gate. A release is available to a viewer
   * holding a Studio grant when it is published, its persona passes
   * `listenablePersonaSql` (the predicate every Studio read applies) and its
   * creator is not blocked either way. A member whose grant was revoked sees
   * every Studio card as unavailable, which is what Studio itself shows them.
   * Owners of a draft get "unavailable" too: the card is a listener's card.
   */
  private async resolveStudioReleases(
    subjectIds: string[],
    viewerId: string,
  ): Promise<string[]> {
    const ids = subjectIds.filter((subjectId) => UUID_PATTERN.test(subjectId));
    if (!ids.length) return [];
    const queryBuilder = this.queryBuilderFor(StudioRelease, 'release')
      .innerJoin('release.subprofile', 'persona')
      .where('release.id IN (:...ids)', { ids });
    this.applyStudioListeningGate(queryBuilder, viewerId);
    return this.subjectKeys(queryBuilder, 'release.id');
  }

  /** A track is available exactly when its release is, and (Studio artist kinds) an episode once it is published. */
  private async resolveStudioTracks(
    subjectIds: string[],
    viewerId: string,
  ): Promise<string[]> {
    const ids = subjectIds.filter((subjectId) => UUID_PATTERN.test(subjectId));
    if (!ids.length) return [];
    const queryBuilder = this.queryBuilderFor(StudioTrack, 'track')
      .innerJoin('track.release', 'release')
      .innerJoin('release.subprofile', 'persona')
      .where('track.id IN (:...ids)', { ids })
      // Studio artist kinds: an episode is available once it is published.
      .andWhere(episodeReleasedSql('track', 'release'))
      // Studio safety: a track a copyright claim holds reads unavailable,
      // with no reason given.
      .andWhere(notWithheldTrackSql('track'));
    this.applyStudioListeningGate(queryBuilder, viewerId);
    return this.subjectKeys(queryBuilder, 'track.id');
  }

  /**
   * Studio v2: a saved playlist is available when the viewer holds a Studio
   * grant and could open the playlist by link: their own, or one whose owner
   * holds a grant, whose credit stands, and which is public or shared with
   * them as a connection (`playlistOpenToViewerSql`, the rule
   * `StudioPlaylistReadsService.getPlaylist` applies), with blocks either way
   * on the owner and, for a persona credit, on the member who created the
   * persona. Anything else reads as unavailable, which is what the playlist
   * link answers.
   */
  private async resolveStudioPlaylists(
    subjectIds: string[],
    viewerId: string,
  ): Promise<string[]> {
    const ids = subjectIds.filter((subjectId) => UUID_PATTERN.test(subjectId));
    if (!ids.length) return [];
    const queryBuilder = this.queryBuilderFor(StudioPlaylist, 'playlist')
      .where('playlist.id IN (:...ids)', { ids })
      .andWhere(playlistOpenToViewerSql('playlist', 'savedPlaylistViewerId'), {
        savedPlaylistViewerId: viewerId,
      })
      .andWhere(
        STUDIO_ACCESS.holdsGrantSql(
          'saved_playlist_grant',
          ':savedPlaylistViewerId',
        ),
        { savedPlaylistViewerId: viewerId },
      );
    // SEC-02: a playlist credited to an unlinked persona is exempt from the
    // block with its owner (`unlinkedPersonaCreditStandsSql`).
    this.blockFilter.excludeBlocked(
      queryBuilder,
      viewerId,
      '"playlist"."user_id"',
      { unless: unlinkedPersonaCreditStandsSql('playlist') },
    );
    // Binds `blockFilterActorId` to the same viewer as the call above.
    // SEC-02: a credited UNLINKED persona is exempt too, so a block with its
    // creator cannot test who runs it.
    this.blockFilter.excludeBlocked(
      queryBuilder,
      viewerId,
      creditPersonaCreatorIdSql('playlist'),
      {
        unless: `(${personaCreatorBlockExemptSql(
          'playlist',
          'savedPlaylistViewerId',
        )} OR ${unlinkedPersonaByIdSql('"playlist"."credit_subprofile_id"')})`,
      },
    );
    return this.subjectKeys(queryBuilder, 'playlist.id');
  }

  /** Saved releases staff took down while live, of a persona the viewer
   *  can still hear (`withdrawnReleaseSql`). */
  private async resolveWithdrawnStudioReleases(
    ids: string[],
    viewerId: string,
  ): Promise<string[]> {
    const queryBuilder = this.queryBuilderFor(StudioRelease, 'release')
      .innerJoin('release.subprofile', 'persona')
      .where('release.id IN (:...ids)', { ids })
      .andWhere(withdrawnReleaseSql('release', 'persona'));
    this.applyStudioGrantAndBlocks(queryBuilder, viewerId);
    return this.subjectKeys(queryBuilder, 'release.id');
  }

  /** A track is withdrawn exactly when its release is. */
  private async resolveWithdrawnStudioTracks(
    ids: string[],
    viewerId: string,
  ): Promise<string[]> {
    const queryBuilder = this.queryBuilderFor(StudioTrack, 'track')
      .innerJoin('track.release', 'release')
      .innerJoin('release.subprofile', 'persona')
      .where('track.id IN (:...ids)', { ids })
      .andWhere(withdrawnReleaseSql('release', 'persona'));
    this.applyStudioGrantAndBlocks(queryBuilder, viewerId);
    return this.subjectKeys(queryBuilder, 'track.id');
  }

  // Expects the builder to join the release as `release` and its persona as
  // `persona`.
  private applyStudioListeningGate<Subject extends ObjectLiteral>(
    queryBuilder: SelectQueryBuilder<Subject>,
    viewerId: string,
  ): void {
    queryBuilder
      .andWhere('release.status = :savedStudioPublished', {
        savedStudioPublished: StudioReleaseStatus.Published,
      })
      .andWhere(listenablePersonaSql('persona'));
    this.applyStudioGrantAndBlocks(queryBuilder, viewerId);
  }

  // The viewer half of every Studio card rule: a Studio grant, and for a
  // linked persona no block either way with its creator. An unlinked persona
  // answers every viewer alike, so a block cannot test who runs it (SEC-02).
  // Expects the persona joined as `persona`.
  private applyStudioGrantAndBlocks<Subject extends ObjectLiteral>(
    queryBuilder: SelectQueryBuilder<Subject>,
    viewerId: string,
  ): void {
    queryBuilder.andWhere(
      STUDIO_ACCESS.holdsGrantSql('saved_studio_grant', ':savedStudioViewerId'),
      { savedStudioViewerId: viewerId },
    );
    this.blockFilter.excludeBlocked(
      queryBuilder,
      viewerId,
      '"persona"."user_id"',
      { unless: unlinkedPersonaSql('persona') },
    );
  }

  // --- internals ---

  /**
   * A query builder over another module's entity through the saved repository's
   * shared entity manager, so `SavedModule` needs no `forFeature` registration
   * for ten tables it only ever reads (the same move
   * `ForumThreadsService.isCommunityThreadHiddenFrom` makes for `Community`).
   */
  private queryBuilderFor<Subject extends ObjectLiteral>(
    entity: { new (): Subject },
    alias: string,
  ): SelectQueryBuilder<Subject> {
    return this.savedItems.manager.createQueryBuilder(entity, alias);
  }

  /**
   * Appends a `NOT EXISTS` dropping any row under a moderator takedown, HIDDEN
   * OR REMOVED. Deliberately not `ContentModerationService.excludeHidden`,
   * which excludes only `hidden` because its callers still render a removed
   * subject as a tombstone. A saved card has no tombstone rendering and the
   * subject's own detail route 404s a removed row, so both states are withheld
   * here.
   *
   * `subjectIdColumn` and `exemptWhen` are spliced verbatim into SQL, so both
   * are literals written above in this file, never member input. Bound
   * parameter names are prefixed `savedModeration` so a caller can still carry
   * `BlockFilterService`'s own fixed parameter on the same builder.
   */
  private excludeModerated<Subject extends ObjectLiteral>(
    queryBuilder: SelectQueryBuilder<Subject>,
    subjectTypes: string[],
    subjectIdColumn: string,
    options: { exemptWhen: string | null; viewerId: SavedViewerId },
  ): void {
    const notTakenDown = `NOT EXISTS (
      SELECT 1 FROM "content_moderation" "saved_moderation"
      WHERE "saved_moderation"."subject_type" IN (:...savedModerationTypes)
        AND "saved_moderation"."subject_id" = ${subjectIdColumn}
        AND (
          "saved_moderation"."hidden_at" IS NOT NULL
          OR "saved_moderation"."removed_at" IS NOT NULL
        )
    )`;
    const canExempt = options.exemptWhen !== null && options.viewerId !== null;
    queryBuilder.andWhere(
      canExempt ? `(${notTakenDown} OR ${options.exemptWhen})` : notTakenDown,
      {
        savedModerationTypes: subjectTypes,
        ...(canExempt ? { savedViewerId: options.viewerId } : {}),
      },
    );
  }

  /**
   * Runs the builder for the one column that identifies the subject and
   * nothing else. A saved list never needs the subject's own fields (the card
   * renders the stored snapshot), so the resolution reads exactly one narrow
   * column per row and never hydrates ten unrelated entities into memory.
   */
  private async subjectKeys<Subject extends ObjectLiteral>(
    queryBuilder: SelectQueryBuilder<Subject>,
    keyColumn: string,
  ): Promise<string[]> {
    const rows = await queryBuilder
      .select(keyColumn, 'subject_key')
      .getRawMany<{ subject_key: string }>();
    return rows.map((row) => row.subject_key);
  }

  /** Whether the mapped entity actually carries `propertyName` in this build,
   *  used where a sibling module is mid-flight adding a column. */
  private hasColumn(
    entity: { new (): ObjectLiteral },
    propertyName: string,
  ): boolean {
    return this.savedItems.manager.connection
      .getMetadata(entity)
      .columns.some((column) => column.propertyName === propertyName);
  }
}
