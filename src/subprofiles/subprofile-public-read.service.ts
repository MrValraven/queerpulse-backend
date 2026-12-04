import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository, SelectQueryBuilder } from 'typeorm';
import { escapeLikeTerm } from '../common/like-escape';
import { normalizeHandle } from '../common/handles';
import { toImageUrl, toImageUrlByReference } from '../common/image-url';
import { eventCoverPhotoReference } from '../storage/public-media-reference';
import { toVisibleAvatarUrl } from '../common/member-ref';
import { CurrentUserData } from '../auth/decorators/current-user.decorator';
import {
  AccessTier,
  Community,
  CommunityKind,
} from '../communities/entities/community.entity';
import {
  Event,
  EventStatus,
  EventVisibility,
} from '../events/entities/event.entity';
import { Handle, HandleOwnerKind } from '../handles/entities/handle.entity';
import { HandlesService } from '../handles/handles.service';
import { loadWorksAt } from '../listings/listing-team-works-at';
import { MediaCropService } from '../media-crops/media-crops.service';
import { findFoundingArtistIds } from '../studio/studio-founding-artists-read';
import {
  foldedHaystack,
  foldedSearchTerm,
  PROFILE_NAME_SEARCH_COLUMNS,
  SUBPROFILE_SEARCH_COLUMNS,
} from '../search/search-text';
import { BlockFilterService } from '../social/block-filter.service';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { PublicCopiesService } from '../public-copies/public-copies.service';
import { Profile } from '../users/entities/profile.entity';
import { UserRole, UserStatus } from '../users/entities/user.entity';
import { ConnectionStatus } from '../connections/entities/connection.entity';
import { directoryTierClause } from '../profiles/member-directory.query';
import {
  linkedPersonaCreatorShownSql,
  memberIdsWithheldFromViewer,
} from './subprofile-owner-member-gates';
import {
  DIRECTORY_DEFAULT_LIMIT,
  DIRECTORY_DEFAULT_SORT,
  DIRECTORY_MAX_LIMIT,
  type DirectorySort,
  ListSubprofileDirectoryQuery,
} from './dto/list-directory.query';
import {
  countSubprofileDirectoryFacets,
  type SubprofileDirectoryFacets,
} from './subprofile-directory-facets';
import {
  applyDirectoryRefinement,
  toDirectoryRefinement,
} from './subprofile-directory-refinement';
import { SubprofileAddressHistory } from './entities/subprofile-address-history.entity';
import { SubprofileAffiliation } from './entities/subprofile-affiliation.entity';
import {
  hasQualifyingOwner,
  SubprofileAffiliationEligibilityService,
} from './subprofile-affiliation-eligibility.service';
import { flashDayEventIdOutsideEverySpace } from './flash-day-event-links';
import {
  Subprofile,
  SubprofileLinkVisibility,
  SubprofileStatus,
  SubprofileVisibility,
} from './entities/subprofile.entity';
import {
  SubprofileItem,
  SubprofileSection,
} from './entities/subprofile-item.entity';
import { SubprofileMember } from './entities/subprofile-member.entity';
import { SubprofileSocialLink } from './entities/subprofile-social-link.entity';
import { SubprofileCreditGraphService } from './subprofile-credit-graph.service';
import {
  emptyCardCredits,
  type CardCreditsView,
} from './subprofile-credits-response';
import { SubprofileEndorsementsService } from './subprofile-endorsements.service';
import { SubprofileFollowersService } from './subprofile-followers.service';
import { kindsMatchingSearch } from './subprofile-kind-search';
import { isSectionVisibleForKind } from './subprofile-kinds';
import {
  isPublicCopyAudience,
  withPublicCopyImages,
} from './persona-public-images';
import { SubprofileMembershipService } from './subprofile-membership.service';
import {
  PERSONA_CREATOR_ACTIVE_WHERE,
  memberIdShownOnPeopleListIn,
  isCreatorBlockConsulted,
  personaCreatorActiveSql,
  unlinkedPersonaSql,
} from './persona-creator-gates';
import { PublishUnmetCode, validatePublish } from './subprofile-validation';
import {
  PERSONA_WALL_MAX_PICKS,
  type PersonaWallFillOrder,
  type PersonaWallSource,
} from './persona-wall.constants';
import {
  PERSONA_WALL_PERSONA_FIELDS,
  type PersonaWallPersonaRow,
} from './persona-wall-response';
import {
  QUEST_KINDS,
  toCardTableSummary,
  type CardTableSummary,
} from './subprofile-table-summary';
import {
  isTakenDownState,
  PERSONA_MODERATION_SUBJECT,
} from '../content-moderation/moderation-subject';
import { EVENT_MODERATION_SUBJECT_TYPE } from '../events/event-read-surfaces';
import { isSubprofileUnderTakedown } from './subprofile-takedown';
import {
  AffiliationView,
  CollaboratorView,
  imageKeysFor,
  restrictedAccessBody,
  SubprofileCardView,
  SubprofileOwnerRef,
  SubprofilePublicView,
  SubprofileSearchRow,
  sortByMemberPosition,
  toCardDTO,
  toPublicDTO,
  toSubprofileSearchRow,
} from './subprofile-response';

// A visitor with no session has no block/endorsement/follow/membership rows.
// This fixed, never-issued uuid stands in for "no viewer" in the batched
// per-viewer lookups below (`isMember`, `blockFilter.*`, `viewerEndorsedFor`,
// `viewerFollowingFor`) — all of which take a plain `viewerId: string` and
// treat a missing/undefined id as "match nothing" would be wrong for (TypeORM
// silently drops an `undefined` where-clause value rather than matching
// nothing). It never collides with a real `users.id` (a v4 uuid), so every
// one of those lookups correctly comes back empty/false for an anonymous
// visitor (Personas redesign Phase 1b: the public persona read now allows
// anonymous callers so a signed-out visitor can get a `members_only` signal
// instead of a blanket 401).
const ANONYMOUS_VIEWER_ID = '00000000-0000-0000-0000-000000000000';

// The owner half of the directory's free-text search: one accent-folded blob
// over the linked owner's name and profile handle, joined as `owner` in
// `directory()`. Built with `foldedHaystack` so the folding here is character
// for character the folding member search already uses — a second spelling of
// "fold a name" is how two search boxes on one platform quietly disagree about
// whether "Joao" finds "João". Columns are the DB's snake_case names, which is
// what `qualifyColumn` quotes. Only the NAME columns: an owner's bio is not
// something a persona should be findable by.
const OWNER_SEARCH_HAYSTACK = foldedHaystack(
  'owner',
  PROFILE_NAME_SEARCH_COLUMNS,
);

// The persona half of the same search, shared by `directory()` and
// `searchByText()`: the persona's own display name and tagline as ONE
// accent-folded blob, so "Principe" finds "Príncipe" and "sao" finds "São".
const PERSONA_SEARCH_HAYSTACK = foldedHaystack('sp', SUBPROFILE_SEARCH_COLUMNS);

// The `followed` sort's per-persona follower count, selected under this alias
// and ordered by it. Lower snake case so the unquoted ORDER BY matches the
// quoted select alias.
const DIRECTORY_FOLLOWER_RANK_ALIAS = 'follower_rank';

/** Per-persona follower count as a correlated subquery over `sp`, shared by the
 *  directory's `followed` sort and the persona wall's `followed` fill. */
export const DIRECTORY_FOLLOWER_COUNT_SQL = `(SELECT COUNT(*) FROM "subprofile_followers" "follower"
          WHERE "follower"."subprofile_id" = "sp"."id")`;

/** 1 when the persona has an avatar or a banner, else 0. An empty string counts
 *  as no photo, matching the frontend's truthiness test in `pickDirectoryCardImage`. */
export const PERSONA_WALL_HAS_PHOTO_SQL = `CASE WHEN NULLIF("sp"."avatar_url", '') IS NOT NULL OR NULLIF("sp"."cover_url", '') IS NOT NULL THEN 1 ELSE 0 END`;

/** Per-persona count of active endorsements (withdrawn ones excluded), the
 *  persona wall's `endorsed` fill rank. */
export const PERSONA_WALL_ENDORSEMENT_COUNT_SQL = `(SELECT COUNT(*) FROM "subprofile_endorsements" "endorsement"
  WHERE "endorsement"."subprofile_id" = "sp"."id" AND "endorsement"."withdrawn_at" IS NULL)`;

/** A stable per-day shuffle key for the wall's `daily_shuffle` fill: the
 *  persona id hashed with the Lisbon day bound as `:wallDay`. */
export const PERSONA_WALL_DAILY_SHUFFLE_SQL = `md5("sp"."id"::text || CAST(:wallDay AS text))`;

// The wall fill's photo rank and order rank, selected under these aliases and
// ordered by them. Lower snake case for the same reason as the follower alias.
const PERSONA_WALL_PHOTO_RANK_ALIAS = 'wall_photo_rank';
const PERSONA_WALL_FILL_RANK_ALIAS = 'wall_fill_rank';

// The columns a persona card is drawn from, projected on alias `sp` by every
// card list (`directory()` and `loadCardRowsFor`). Only what `toCardDTO` (plus
// the id used to key the batched social-count/tag/follower lookups in
// `buildCardsFor`) actually reads: the directory is offset-paginated but was
// still hydrating full rows, including `bio`, the CTA fields, and the 16KB
// `skinData` jsonb blob, on every request. `coverUrl` IS read (the card renders
// the banner in its header band); it is a short varchar, unlike the blob above.
const CARD_ROW_SELECT: string[] = [
  'sp.id',
  'sp.handle',
  'sp.kind',
  'sp.displayName',
  'sp.avatarUrl',
  'sp.coverUrl',
  'sp.tagline',
  'sp.accent',
  'sp.availability',
  // PRD-435: the therapist cards say how fresh the status is.
  'sp.availabilityUpdatedAt',
  // Inc2 Task A: the directory now includes linked personas too, so the card
  // needs to route them to `/members/:ownerSlug/:slug`. `slug` and
  // `linkVisibility` feed `toCardDTO`, `userId` keys the batched owner-slug
  // lookup in `buildCardsFor`.
  'sp.slug',
  'sp.linkVisibility',
  'sp.userId',
];

/** One page of `GET /subprofiles/directory`. `facets` rides on page 1 only. */
export interface SubprofileDirectoryResponse {
  items: SubprofileCardView[];
  total: number;
  page: number;
  limit: number;
  facets?: SubprofileDirectoryFacets;
}

/** What `listWallCards` needs: the picks in position order, the fill order,
 *  the viewer (`null` only for the admin preview) and the Lisbon day for the
 *  daily shuffle (`YYYY-MM-DD`). */
export interface PersonaWallCardsRequest {
  pickedSubprofileIds: string[];
  fillOrder: PersonaWallFillOrder;
  viewerId: string | null;
  wallDay: string;
}

/** One wall tile: the directory's own card plus whether an admin picked it or
 *  the automatic fill placed it. */
export interface PersonaWallCard {
  card: SubprofileCardView;
  wallSource: PersonaWallSource;
}

// The public/card read surface for personas: the profile-nested list, the
// by-handle + by-slug single fetches, the directory browse, cross-entity
// search, and the sitemap handle enumeration — plus every batched resolver
// they (and the owner-facing reads on `SubprofilesService`) share. Extracted
// from the former god-service; owns only reads, so it depends downward on the
// membership gate and never back on the write/orchestration facade.
@Injectable()
export class SubprofilePublicReadService {
  private readonly logger = new Logger(SubprofilePublicReadService.name);

  constructor(
    @InjectRepository(Subprofile)
    private readonly subprofiles: Repository<Subprofile>,
    @InjectRepository(SubprofileItem)
    private readonly items: Repository<SubprofileItem>,
    @InjectRepository(SubprofileSocialLink)
    private readonly socialLinks: Repository<SubprofileSocialLink>,
    @InjectRepository(SubprofileAffiliation)
    private readonly affiliations: Repository<SubprofileAffiliation>,
    @InjectRepository(SubprofileMember)
    private readonly members: Repository<SubprofileMember>,
    @InjectRepository(Event)
    private readonly events: Repository<Event>,
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    @InjectRepository(Handle)
    private readonly handleRegistry: Repository<Handle>,
    // Read-only: the old `(creator, slug)` addresses a persona held before its
    // creator role was handed over. Written by the creator transfer in
    // `subprofile-creator-transfer.ts`; read here only to forward old nested
    // links (`throwRehomedOrNotFound`).
    @InjectRepository(SubprofileAddressHistory)
    private readonly addressHistory: Repository<SubprofileAddressHistory>,
    private readonly blockFilter: BlockFilterService,
    // Read-only, and only for the two `previous*OwnerOf` reclaim lookups
    // (PRD-204). Every WRITE against the namespace stays on `SubprofilesService`
    // where it can share the publish/unpublish transaction.
    private readonly handles: HandlesService,
    private readonly contentModeration: ContentModerationService,
    private readonly endorsementsService: SubprofileEndorsementsService,
    private readonly followersService: SubprofileFollowersService,
    private readonly membership: SubprofileMembershipService,
    // Batched crop lookup for `avatarUrl`/`coverUrl`/item `imageUrl` — see
    // `MediaCropService.getMany` and `../media-crops/crop-response.ts`.
    private readonly mediaCropService: MediaCropService,
    // "Part of" eligibility: `resolveAffiliationsFor` drops a link once none
    // of the persona's owners belongs to its target any more.
    private readonly affiliationEligibility: SubprofileAffiliationEligibilityService,
    // Directory card credits: who each persona on the page has been credited
    // with. A leaf service that never depends back on this one.
    private readonly creditGraph: SubprofileCreditGraphService,
    // Members-only images: the public copies a viewer who is not an active
    // member sees on a persona page (`assemblePublicView`).
    private readonly publicCopies: PublicCopiesService,
  ) {}

  // A persona is reported (and taken down) under the `subprofile` subject code,
  // keyed by its uuid (`sp.id`). A hidden OR removed persona vanishes from every public
  // read (profile-nested, by-handle, directory, search, sitemap) for everyone —
  // a public surface with no per-viewer staff role, so (like the directory) a
  // takedown withholds it entirely. Owner-facing reads (`listMine`/`getOwned`)
  // don't re-check this state, so the owner still sees + manages their persona.
  // One spelling, shared with the follow/endorse write gates:
  // `PERSONA_MODERATION_SUBJECT` (`content-moderation/moderation-subject.ts`).

  // NOT EXISTS predicate dropping any persona under a `subprofile` takedown
  // (hidden OR removed) from a persona query builder (alias `sp`), in-query so
  // the capped result stays consistent. Mirrors
  // the takedown fact of `LISTING_READ_SURFACES` (`src/listings/listing-read-surfaces.ts`). The subject keys the persona
  // by its uuid as text and binds the subject type as a parameter.
  private excludeModeratedSubprofiles(
    qb: SelectQueryBuilder<Subprofile>,
  ): void {
    const notTakenDown = PERSONA_MODERATION_SUBJECT.whereNotTakenDown('sp', {
      innerAlias: 'cm',
      parameterName: 'subprofileSubjectType',
    });
    qb.andWhere(notTakenDown.sql, notTakenDown.parameters);
  }

  // Post-fetch variant for the `find`-based public reads (`listForProfile`,
  // `listPublicHandles`) that hold rows. Returns the subset whose id carries
  // no takedown, in input order; one read, none for an empty page.
  private async dropModeratedSubprofiles<Row extends { id: string }>(
    rows: Row[],
  ): Promise<Row[]> {
    return PERSONA_MODERATION_SUBJECT.dropTakenDown(
      this.contentModeration,
      rows,
    );
  }

  // Batched `private` gate for a list read: keeps every non-private row, and a
  // private one only when `viewerId` holds a `subprofile_members` row for it
  // (creator or co-owner), the owner rule `assertPublicViewVisible` applies to
  // a single persona. One roster query, and only when a private row is present.
  private async dropPrivateUnlessViewerOwns<
    Row extends { id: string; visibility: SubprofileVisibility },
  >(rows: Row[], viewerId: string): Promise<Row[]> {
    const privateIds = rows
      .filter((row) => row.visibility === SubprofileVisibility.Private)
      .map((row) => row.id);
    if (!privateIds.length) return rows;
    const ownedRows = await this.members.find({
      where: { subprofileId: In(privateIds), userId: viewerId },
      select: { subprofileId: true },
    });
    const ownedPrivateIds = new Set(ownedRows.map((row) => row.subprofileId));
    return rows.filter(
      (row) =>
        row.visibility !== SubprofileVisibility.Private ||
        ownedPrivateIds.has(row.id),
    );
  }

  // Linked + published personas nested under a member's main profile.
  async listForProfile(
    ownerSlug: string,
    viewerId: string,
    viewerRole?: string,
  ): Promise<SubprofilePublicView[]> {
    const profile = await this.profiles.findOne({
      where: { slug: ownerSlug },
    });
    if (!profile) {
      throw new NotFoundException('Profile not found');
    }
    // SEC-135: every list here names this member, so it answers exactly like
    // their profile read: a block either way, a hide from this viewer, a live
    // 24h hide, a takedown or an inactive account give the unknown-slug 404.
    // The owner keeps their own list, and staff are waived from the account
    // and takedown gates as the profile read waives them.
    if (viewerId !== profile.userId) {
      const isStaffViewer =
        viewerRole === UserRole.Admin || viewerRole === UserRole.Moderator;
      const [isBlocked, withheldOwnerIds] = await Promise.all([
        this.blockFilter.isBlockedEitherWay(viewerId, profile.userId),
        memberIdsWithheldFromViewer(
          this.subprofiles.manager,
          viewerId,
          [profile.userId],
          { isStaffViewer },
        ),
      ]);
      if (isBlocked || withheldOwnerIds.has(profile.userId)) {
        throw new NotFoundException('Profile not found');
      }
    }
    // Co-owner-aware: any persona where this profile's user is a member
    // (creator or co-owner) shows nested under their profile, not only ones
    // they created (`sp.userId`).
    //
    // `position` rides along on this SAME query (it is a column on the rows
    // already being fetched), so per-member ordering costs no extra round
    // trip. These are the VIEWED profile owner's membership rows, which is
    // the whole point: the nested list is their page, so it is their
    // arrangement that decides the order, even for a persona they co-own with
    // someone who arranged it differently on their own page.
    const memberRows = await this.members.find({
      where: { userId: profile.userId },
      select: { subprofileId: true, position: true },
    });
    const memberIds = memberRows.map((row) => row.subprofileId);
    const memberPositionsBySubprofileId = new Map(
      memberRows.map((row) => [row.subprofileId, row.position]),
    );
    const linkedSps = memberIds.length
      ? await this.subprofiles.find({
          where: {
            id: In(memberIds),
            linkVisibility: SubprofileLinkVisibility.Linked,
            status: SubprofileStatus.Published,
            // SEC-33: a persona whose creator is not active leaves this list
            // too, even when it nests under an active co-owner's profile.
            ...PERSONA_CREATOR_ACTIVE_WHERE,
            // A removed persona is withheld from this bulk read too (only
            // owner-facing reads like `listMine`/`getOwned` skip this — see
            // `buildPublicView`'s single-item "removed" gate for the signal a
            // direct fetch returns instead).
            removedAt: IsNull(),
          },
          order: { position: 'ASC', createdAt: 'ASC' },
        })
      : [];
    // The visibility rule the single-persona read applies
    // (`assertPublicViewVisible`), batched. This route sits behind
    // `ActiveMemberGuard`, so every caller already clears the members-only
    // wall a `network` persona (and every linked one) sets. A `private`
    // persona lists for its own owners alone.
    const viewableSps = await this.dropPrivateUnlessViewerOwns(
      linkedSps,
      viewerId,
    );
    // Drop any persona under a moderator takedown before it renders nested on
    // the profile.
    const visibleSps = await this.dropModeratedSubprofiles(viewableSps);
    // A block by the persona's CREATOR severs it here too, and the check above
    // only covers the profile being viewed. A co-owned persona lists on every
    // co-owner's profile, so a creator who blocked this viewer still reached
    // them through somebody else's page: the card carries that creator's name
    // and slug (`ownerRefFor` below), and its link resolves against the
    // creator alone, which `getBySlugForProfile` then refuses on this same
    // block. Listing it advertised a member who had set a boundary and led
    // nowhere.
    //
    // Only the creator is consulted, deliberately. A persona is partly the
    // work of each owner, but the creator is the one this DTO names and
    // addresses, while the other co-owners' identities never reach it. Hiding
    // on ANY owner's block would let a single co-owner erase a shared persona
    // from the creator's own profile for that viewer, which is a wider power
    // than a block is meant to carry.
    //
    // Blocks are symmetric, so one batched `blockedUserIds` over the page's
    // creators covers both directions, and it drops the viewer's own id.
    //
    // SEC-135: a co-owned persona's creator who hid from this viewer, is in a
    // live 24h hide or is taken down drops the same way, in one batched read.
    // The viewed member was gated above, so only other creators are asked.
    const coOwnerCreatorIds = visibleSps
      .map((sp) => sp.userId)
      .filter((creatorUserId) => creatorUserId !== profile.userId);
    const [blockedCreatorIds, withheldCreatorIds] = await Promise.all([
      this.blockFilter.blockedUserIds(
        viewerId,
        visibleSps.map((sp) => sp.userId),
      ),
      memberIdsWithheldFromViewer(
        this.subprofiles.manager,
        viewerId,
        coOwnerCreatorIds,
      ),
    ]);
    // Ordered by the profile owner's own arrangement
    // (`subprofile_members.position`), applied in memory after every filter
    // above. The query's `ORDER BY` is left alone deliberately:
    // `subprofiles.position` is frozen history now, and it only serves as a
    // stable input that this sort then overrides. Sorting last is safe
    // because the filters only ever REMOVE rows, so the gaps they leave in
    // the position sequence change nothing: only relative order is read. See
    // migration `1817210000000-AddSubprofileMemberPosition`.
    const sps = sortByMemberPosition(
      visibleSps.filter(
        (sp) =>
          !blockedCreatorIds.has(sp.userId) &&
          !withheldCreatorIds.has(sp.userId),
      ),
      memberPositionsBySubprofileId,
    );
    const subprofileIds = sps.map((sp) => sp.id);
    // Every read below is mutually independent (each is its own batched query
    // keyed on the same `subprofileIds`) — fire them in one round trip instead
    // of eight sequential awaits. "Is the viewer a co-owner of THIS persona?"
    // is one batched lookup too (avoids an N+1 members fetch per card).
    const [
      itemsById,
      socialLinksById,
      endorsementCountsById,
      viewerEndorsedIds,
      followerCountsById,
      viewerFollowingIds,
      affiliationsById,
      viewerMemberRows,
    ] = await Promise.all([
      this.loadItemsFor(subprofileIds),
      this.loadSocialLinksFor(subprofileIds),
      // SEC-162: both counts drop the members the lists they open drop for
      // this viewer, so the two numbers always agree.
      this.endorsementsService.loadEndorsementCountsFor(
        subprofileIds,
        viewerId,
      ),
      this.endorsementsService.viewerEndorsedFor(viewerId, subprofileIds),
      this.followersService.loadFollowerCountsFor(subprofileIds, viewerId),
      this.followersService.viewerFollowingFor(viewerId, subprofileIds),
      this.resolveAffiliationsFor(viewerId, subprofileIds),
      subprofileIds.length
        ? this.members.find({
            where: { subprofileId: In(subprofileIds), userId: viewerId },
            select: { subprofileId: true },
          })
        : Promise.resolve([]),
    ]);
    // Resolve ALL personas' item collaborator handles in ONE batched call,
    // shared by every mapper invocation below (no per-persona resolution).
    // Depends on `itemsById`, so it follows the batch above.
    const collaboratorsByHandle = await this.resolveCollaboratorsFor(
      viewerId,
      [...itemsById.values()].flat(),
    );
    // ONE batched crop lookup for every persona's avatar/cover + every item
    // image in the whole list — never a per-persona/per-item query.
    const crops = await this.mediaCropService.getMany(
      sps.flatMap((sp) => imageKeysFor(sp, itemsById.get(sp.id) ?? [])),
    );
    // ONE resolution for every flash day item on the page.
    const linkedEventsByItemId =
      await this.affiliationEligibility.resolveFlashDayEvents(
        viewerId,
        sps,
        [...itemsById.values()].flat(),
      );
    const viewerMemberIds = new Set(
      viewerMemberRows.map((row) => row.subprofileId),
    );
    // The owner ref is the persona's CREATOR (`sp.userId`), even though this
    // list is keyed on a profile that may only CO-own it. `ownerSlug` is what
    // the frontend builds `/members/:ownerSlug/:slug` from, and the nested
    // route (`getBySlugForProfile`) resolves that pair against the creator's
    // `userId` alone. Handing back the viewed profile's slug for a co-owned
    // persona produced a link that 404s, and, when that co-owner happened to
    // have a persona of their own under the same per-owner slug, a link that
    // opened the OTHER persona: a wrong-person disclosure. One canonical URL
    // per persona, under its creator, is also what the owner dashboard already
    // builds (`personaPublicPathForOwner` + `usePersonaCreatorSlug`) and what
    // `directory()` emits, so this brings the three into agreement.
    //
    // Resolved in ONE batched lookup over the page's distinct creator ids.
    // Usually there are none to fetch: every persona this member created is
    // already covered by `profile`, so the query only fires for genuinely
    // co-owned rows.
    const creatorProfileByUserId = new Map<string, Profile>([
      [profile.userId, profile],
    ]);
    const coOwnedCreatorIds = [
      ...new Set(
        sps
          .map((sp) => sp.userId)
          .filter((userId) => userId !== profile.userId),
      ),
    ];
    if (coOwnedCreatorIds.length) {
      const creatorProfiles = await this.profiles.find({
        where: { userId: In(coOwnedCreatorIds) },
      });
      for (const creatorProfile of creatorProfiles) {
        creatorProfileByUserId.set(creatorProfile.userId, creatorProfile);
      }
    }
    // `undefined` when a creator somehow has no profile row. `toPublicDTO`
    // then omits `ownerSlug`/`ownerName` entirely rather than emitting a slug
    // that routes to the wrong persona.
    const ownerRefFor = (
      creatorUserId: string,
    ): SubprofileOwnerRef | undefined => {
      const creatorProfile = creatorProfileByUserId.get(creatorUserId);
      if (!creatorProfile) return undefined;
      return {
        slug: creatorProfile.slug,
        name: `${creatorProfile.firstName} ${creatorProfile.lastName}`.trim(),
      };
    };
    // Studio landing v2: ONE batched read of the founding badge for the page.
    const foundingArtistIds = await findFoundingArtistIds(
      this.subprofiles.manager,
      sps.map((sp) => sp.id),
    );
    return sps.map((sp) =>
      toPublicDTO(
        sp,
        itemsById.get(sp.id) ?? [],
        ownerRefFor(sp.userId),
        socialLinksById.get(sp.id) ?? [],
        endorsementCountsById.get(sp.id) ?? 0,
        viewerEndorsedIds.has(sp.id),
        followerCountsById.get(sp.id) ?? 0,
        viewerFollowingIds.has(sp.id),
        affiliationsById.get(sp.id) ?? [],
        collaboratorsByHandle,
        viewerMemberIds.has(sp.id),
        crops,
        [],
        linkedEventsByItemId,
        foundingArtistIds.has(sp.id),
      ),
    );
  }

  // Any persona reachable by its global handle: both link kinds live at
  // `/p/<handle>`. A LINKED persona carries its creator's name and profile slug
  // in the view, as it does on the nested route. An UNLINKED one stays
  // owner-stripped, so its owner identity never leaks through this read.
  // `viewer` is `undefined` for an anonymous caller: the by-handle route allows
  // signed-out visitors so an anonymous visitor on a `network` or linked
  // persona gets `members_only` rather than a blanket 401 (design plan Phase
  // 1b Task 1). Status/visibility are no longer pre-filtered in the query:
  // `buildPublicView` below decides, per the Shared Contract rule order,
  // whether this viewer may see it at all.
  async getByHandle(
    requestedHandle: string,
    viewer: CurrentUserData | undefined,
  ): Promise<SubprofilePublicView> {
    // The handle namespace is case-folded (`normalizeHandle`: trimmed and
    // lowercased), and every stored persona handle is in that form. The route
    // param arrives as typed, so `/p/MsVelvet` is folded here before any
    // lookup, including the reclaim-ledger lookup behind PERSONA_MOVED.
    const handle = normalizeHandle(requestedHandle);
    // The unique index on `handle` covers published rows only, so a draft may
    // hold the same name as a published persona; the published row wins. Two
    // explicit lookups say so directly, where an `ORDER BY status` would lean
    // on the enum's declaration order. With no published holder, the draft
    // fallback is `draftForHandle` below, which prefers the viewer's own.
    const sp =
      (await this.subprofiles.findOne({
        where: { handle, status: SubprofileStatus.Published },
      })) ?? (await this.draftForHandle(handle, viewer));
    if (!sp) {
      // PRD-204: no live persona holds this handle, but the persona that used
      // to may still be inside its reclaim cooldown. Always throws.
      return this.throwPersonaMovedOrNotFound(handle, viewer);
    }
    return this.buildPublicView(sp, viewer, await this.linkedOwnerRefFor(sp));
  }

  // The draft `/p/<handle>` resolves to when no published persona holds the
  // name. A linked persona stores its derived handle from the moment it is
  // created, and the unique index only binds published rows, so two drafts can
  // end up sharing a name (the derivation skips names other rows store, but a
  // draft older than that rule, or a race between two creates, can still
  // collide). The owner previewing their own draft must land on it, so a draft
  // the viewer co-owns wins. Everyone else keeps the oldest draft, which
  // `buildPublicView` then hides from a non-owner as a plain 404 anyway.
  //
  // One query for the drafts, plus one batched roster lookup only when there
  // is more than one draft to choose between and a signed-in viewer to choose
  // for. `null` when no draft holds the name either.
  private async draftForHandle(
    handle: string,
    viewer: CurrentUserData | undefined,
  ): Promise<Subprofile | null> {
    const drafts = await this.subprofiles.find({
      where: { handle, status: SubprofileStatus.Draft },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    const [oldestDraft] = drafts;
    if (!oldestDraft) {
      return null;
    }
    if (drafts.length === 1 || !viewer) {
      return oldestDraft;
    }
    const viewerMemberRows = await this.members.find({
      where: {
        subprofileId: In(drafts.map((draft) => draft.id)),
        userId: viewer.userId,
      },
      select: { subprofileId: true },
    });
    const viewerDraftIds = new Set(
      viewerMemberRows.map((row) => row.subprofileId),
    );
    return drafts.find((draft) => viewerDraftIds.has(draft.id)) ?? oldestDraft;
  }

  // The creator's name and profile slug for a LINKED persona, built exactly as
  // `getBySlugForProfile` builds them. `undefined` for an unlinked persona (its
  // owner stays anonymous) and for a creator with no profile row.
  private async linkedOwnerRefFor(
    sp: Subprofile,
  ): Promise<SubprofileOwnerRef | undefined> {
    if (sp.linkVisibility !== SubprofileLinkVisibility.Linked) {
      return undefined;
    }
    const profile = await this.profiles.findOne({
      where: { userId: sp.userId },
    });
    if (!profile) {
      return undefined;
    }
    return {
      slug: profile.slug,
      name: `${profile.firstName} ${profile.lastName}`.trim(),
    };
  }

  /**
   * PRD-204 for `/p/<handle>`. A persona handle is the address printed on a
   * card, pasted into a bio and scanned off a QR code, and until now renaming
   * one killed every copy of it at once. The reclaim ledger already knows which
   * persona held the name, so a rename can forward instead of breaking.
   *
   * The forwarding is bounded by the same window that protects the name:
   * `previousSubprofileOwnerOf` answers only while the reclaim cooldown is
   * running and nothing holds the name in the live registry. Once either fails,
   * this stops answering, so a stranger who legitimately claims the handle can
   * never inherit traffic and trust meant for the persona that had it. That is
   * also why the answer is computed per request rather than stored: the route's
   * `AnonymousPublicCacheInterceptor` downgrades a moved answer to `no-store`
   * so no shared cache can hold one past the boundary.
   *
   * ---------------------------------------------------------------------------
   * WHY THE FULL VISIBILITY GATE RUNS AGAIN, ON THE PERSONA IT RESOLVED
   * ---------------------------------------------------------------------------
   * This route answers anonymous callers, so "that handle moved to @new" is a
   * disclosure in its own right: it says a persona still exists and names where
   * it lives. A persona that was renamed AND unpublished, made private or
   * network-only, removed, or taken down has said no, and must stay
   * indistinguishable from a handle nobody ever held. So the resolved persona
   * goes through `assertPublicViewVisible` — the very decision `buildPublicView`
   * makes for a first-hand visit — and every one of its refusals, the 403s
   * included, is flattened into the plain 404. A 403 here would itself be the
   * oracle: it would confirm the persona exists and say why it is withheld,
   * which is more than the new address would tell this viewer.
   *
   * Never returns. The caller treats it as a throw.
   */
  private async throwPersonaMovedOrNotFound(
    handle: string,
    viewer: CurrentUserData | undefined,
  ): Promise<never> {
    const previousOwnerSubprofileId =
      await this.handles.previousSubprofileOwnerOf(handle);
    if (!previousOwnerSubprofileId) {
      throw new NotFoundException('Subprofile not found');
    }
    const moved = await this.subprofiles.findOne({
      where: { id: previousOwnerSubprofileId },
    });
    // A persona with no current handle has not moved anywhere: it released the
    // name by unpublishing, and there is no new address to send anyone to.
    // Same plain 404. Both link kinds forward a handle rename, since both live
    // at `/p/<handle>`; the visibility check below still keeps a linked
    // persona's forward from a signed-out caller, who gets `members_only`
    // there and so the plain 404 here.
    if (!moved || !moved.handle) {
      throw new NotFoundException('Subprofile not found');
    }
    await this.assertMovedTargetVisibleOrNotFound(
      moved,
      viewer,
      'Subprofile not found',
    );
    // An application-level payload rather than an HTTP 301/308, matching
    // `ProfilesService.throwMovedOrNotFound` so the SPA branch stays one shape.
    // A 301/308 is permanently cacheable and this forwarding MUST expire with
    // the reclaim cooldown; and `fetch` follows a redirect transparently, so
    // the app would render the persona under the dead URL and never correct the
    // address bar.
    throw new NotFoundException({
      code: 'PERSONA_MOVED',
      message: 'That handle has moved',
      handle: moved.handle,
    });
  }

  /**
   * Run `buildPublicView`'s own "may this viewer see it at all?" decision on a
   * persona we are about to NAME rather than render, and collapse every refusal
   * it can make into the plain 404.
   *
   * `assertPublicViewVisible` throws a 403 carrying `restrictedState` for
   * private/members-only/removed, which is the right answer at an address the
   * viewer asked for directly. At a MOVED address it would be an existence
   * oracle, so the 403s and the 404s alike become the single plain 404. Any
   * other failure (a database fault, say) is re-thrown untouched: a broken read
   * must never be reported as an absence.
   */
  private async assertMovedTargetVisibleOrNotFound(
    sp: Subprofile,
    viewer: CurrentUserData | undefined,
    // The message every refusal collapses onto. It is a parameter because each
    // caller has to be indistinguishable from ITS OWN first miss, and the two
    // misses read differently: an unknown handle answers `Subprofile not
    // found`, an unknown owner slug answers `Profile not found`. Hard-coding
    // one would let a client tell "moved, but withheld from you" apart from
    // "never existed" by the message alone, which is the oracle this whole
    // method exists to close.
    notFoundMessage: string,
  ): Promise<void> {
    const isOwner = viewer
      ? await this.membership.isMember(viewer.userId, sp.id)
      : false;
    try {
      await this.assertPublicViewVisible(sp, viewer, isOwner);
    } catch (err) {
      if (
        err instanceof ForbiddenException ||
        err instanceof NotFoundException
      ) {
        throw new NotFoundException(notFoundMessage);
      }
      throw err;
    }
  }

  // Single linked + published persona nested under a member's profile, by its
  // per-owner slug — the nested-linked counterpart to `getByHandle`. A single
  // fetch (rather than the bulk `listForProfile` list) is what lets this one
  // persona carry its own distinguishable restricted-state signal. Same
  // owner-sees-everything + Shared Contract rule order as `getByHandle`.
  async getBySlugForProfile(
    ownerSlug: string,
    subslug: string,
    viewer: CurrentUserData | undefined,
  ): Promise<SubprofilePublicView> {
    const profile = await this.profiles.findOne({
      where: { slug: ownerSlug },
    });
    if (!profile) {
      // PRD-204, the second door onto the same defect: the persona handle here
      // is a per-OWNER slug, so a nested persona dies when its owner renames
      // even though the persona was never re-addressed. Always throws.
      return this.throwOwnerMovedOrNotFound(ownerSlug, subslug, viewer);
    }
    const sp = await this.subprofiles.findOne({
      where: {
        slug: subslug,
        userId: profile.userId,
        linkVisibility: SubprofileLinkVisibility.Linked,
      },
    });
    // SEC-135: this address names the member in its first segment, so a
    // viewer their profile read refuses gets that read's unknown-slug 404.
    await this.assertNestedOwnerShownOrNotFound(profile.userId, sp, viewer);
    if (!sp) {
      // The persona may have been handed to a new creator when this member
      // left it, which moves its nested address. A live linked persona at this
      // exact `(owner, slug)` was looked up first, so it always wins over an
      // old address. Always throws.
      return this.throwRehomedOrNotFound(
        profile.userId,
        subslug,
        viewer,
        'Subprofile not found',
      );
    }
    const owner: SubprofileOwnerRef = {
      slug: profile.slug,
      name: `${profile.firstName} ${profile.lastName}`.trim(),
    };
    return this.buildPublicView(sp, viewer, owner);
  }

  /**
   * The member gates of the profile read for `/members/<slug>/<subslug>`:
   * a block either way, a hide from this viewer, a live 24h hide, a takedown
   * or an inactive account answers the unknown-slug 404, so the nested
   * address never confirms a member their profile hides. The member
   * themself and the persona's own co-owners pass. Persona reads carry no
   * staff exemption (`isCreatorActive` has none either).
   */
  private async assertNestedOwnerShownOrNotFound(
    ownerUserId: string,
    sp: Subprofile | null,
    viewer: CurrentUserData | undefined,
  ): Promise<void> {
    if (viewer?.userId === ownerUserId) {
      return;
    }
    const [isBlocked, withheldOwnerIds] = await Promise.all([
      viewer
        ? this.blockFilter.isBlockedEitherWay(viewer.userId, ownerUserId)
        : Promise.resolve(false),
      memberIdsWithheldFromViewer(
        this.subprofiles.manager,
        viewer?.userId ?? null,
        [ownerUserId],
      ),
    ]);
    if (!isBlocked && !withheldOwnerIds.has(ownerUserId)) {
      return;
    }
    if (
      sp &&
      viewer &&
      (await this.membership.isMember(viewer.userId, sp.id))
    ) {
      return;
    }
    throw new NotFoundException('Profile not found');
  }

  /**
   * Studio v3 persona posts: may `viewer` read what is on this persona's
   * page? The same decision `buildPublicView` makes for `/p/<handle>`
   * (`assertPublicViewVisible`), addressed by the persona id. Every refusal,
   * the 403s included, is flattened into one plain 404, so a posts read
   * never says why a persona is withheld. A database fault is re-thrown
   * untouched.
   */
  async resolveReadablePersona(
    subprofileId: string,
    viewer: CurrentUserData | undefined,
  ): Promise<{ persona: Subprofile; isOwner: boolean }> {
    const persona = await this.subprofiles.findOne({
      where: { id: subprofileId },
    });
    if (!persona) {
      throw new NotFoundException('Persona not found');
    }
    const isOwner = viewer
      ? await this.membership.isMember(viewer.userId, persona.id)
      : false;
    try {
      await this.assertPublicViewVisible(persona, viewer, isOwner);
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof NotFoundException
      ) {
        throw new NotFoundException('Persona not found');
      }
      throw error;
    }
    return { persona, isOwner };
  }

  /**
   * PRD-204 for `/members/<ownerSlug>/<subslug>`. The persona's own address
   * never changed here: its OWNER renamed, and the lookup above resolves the
   * owner by the live `profiles.slug` alone, so every shared nested-persona
   * link died on a username change the persona had no part in. A member cannot
   * tell that apart from the handle case, so it forwards the same way.
   *
   * The owner side of the answer comes from `previousProfileOwnerOf` verbatim,
   * so the cooldown and live-registry conditions are the ones the username
   * routes already enforce rather than a second spelling of them.
   *
   * What gates the disclosure is the PERSONA, and deliberately so. This route
   * answers anonymous callers, and naming a member's new username is a
   * disclosure about a member. It is emitted only when the persona at
   * `/members/<newSlug>/<subslug>` is one this very viewer could already open
   * first-hand, which makes the payload tell them nothing that address would
   * not. A persona that is unpublished, private, network-only, removed or taken
   * down gets the plain 404, and with it the owner's new username stays unsaid.
   *
   * Never returns. The caller treats it as a throw.
   */
  private async throwOwnerMovedOrNotFound(
    ownerSlug: string,
    subslug: string,
    viewer: CurrentUserData | undefined,
  ): Promise<never> {
    const previousOwnerUserId =
      await this.handles.previousProfileOwnerOf(ownerSlug);
    if (!previousOwnerUserId) {
      throw new NotFoundException('Profile not found');
    }
    const moved = await this.profiles.findOne({
      where: { userId: previousOwnerUserId },
    });
    if (!moved) {
      throw new NotFoundException('Profile not found');
    }
    const sp = await this.subprofiles.findOne({
      where: {
        slug: subslug,
        userId: moved.userId,
        linkVisibility: SubprofileLinkVisibility.Linked,
      },
    });
    if (!sp) {
      // Both moves at once: the member renamed, and the persona behind the old
      // link has since been handed to a new creator. Always throws, with the
      // message this route gives for an unknown owner slug.
      return this.throwRehomedOrNotFound(
        moved.userId,
        subslug,
        viewer,
        'Profile not found',
      );
    }
    await this.assertMovedTargetVisibleOrNotFound(
      sp,
      viewer,
      'Profile not found',
    );
    // Same payload the username routes emit, so the SPA reads one shape: the
    // frontend rebuilds `/members/<slug>/<subslug>` by swapping the owner
    // segment and leaving the persona segment where it was.
    throw new NotFoundException({
      code: 'PROFILE_MOVED',
      message: 'That username has moved',
      slug: moved.slug,
    });
  }

  /**
   * Forwarding for `/members/<ownerSlug>/<subslug>` after a creator handoff.
   * When a persona's creator leaves it (or erases their account) and co-owners
   * remain, the creator role passes to the longest-standing co-owner, and the
   * persona's nested address moves under that member's profile. The transfer
   * records the old `(previous creator, slug)` pair in
   * `subprofile_address_history`, and this reads it back so every shared link
   * keeps working.
   *
   * The history row names the persona by id, so a persona handed on more than
   * once (A to B, then B to C) resolves straight to where it lives now: the
   * owner slug and persona slug in the answer are the CURRENT ones, read off the
   * live rows at request time.
   *
   * The same disclosure rules as the other forwards apply, because this route
   * answers anonymous callers and the payload names a member's username:
   *   - the target must still be linked. A persona that went unlinked is
   *     anonymous now, and forwarding would tie it to both creators.
   *   - its creator must still have a profile to nest it under.
   *   - it must pass `assertMovedTargetVisibleOrNotFound`, so a persona that is
   *     private, network-only for this viewer, a draft, removed, taken down or
   *     blocked either way with its current creator answers exactly like an
   *     address nobody ever held. A linked persona is members-only, so a
   *     signed-out caller always gets that plain 404 here.
   *   - the viewer must not be blocked either way with the PREVIOUS creator.
   *     The forward names the new creator, but it also confirms that the
   *     previous creator made this persona. Before the handoff a blocked
   *     viewer got the plain 404 at this very address, so the handoff must not
   *     start answering them.
   *
   * History rows exist only for addresses that were public: the transfer
   * records one only for a persona that was linked when it moved, since only
   * a linked persona ever answered `/members/<previous creator>/<slug>`.
   *
   * Only a live LINKED persona at the requested `(owner, slug)` outranks the
   * history row, because only a linked persona could have answered this route.
   * Letting an unlinked persona at the same pair suppress the forward would
   * turn the 404-versus-forward difference into a way to learn that a member
   * runs an anonymous persona under that slug.
   *
   * `notFoundMessage` is the caller's own first-miss message, so a withheld
   * forward reads exactly like the miss it replaces.
   *
   * Never returns. The caller treats it as a throw.
   */
  private async throwRehomedOrNotFound(
    previousCreatorUserId: string,
    subslug: string,
    viewer: CurrentUserData | undefined,
    notFoundMessage: string,
  ): Promise<never> {
    const history = await this.addressHistory.findOne({
      where: { previousUserId: previousCreatorUserId, slug: subslug },
      select: { subprofileId: true },
    });
    if (!history) {
      throw new NotFoundException(notFoundMessage);
    }
    // Skipped for an anonymous viewer, who has no account to block anyone, so
    // the anonymous answer (the only cacheable one) is unaffected.
    if (
      viewer &&
      (await this.blockFilter.isBlockedEitherWay(
        viewer.userId,
        previousCreatorUserId,
      ))
    ) {
      throw new NotFoundException(notFoundMessage);
    }
    // SEC-135: the same for the rest of the previous creator's member gates,
    // since the forward ties them to this persona.
    if (viewer) {
      const withheldPreviousCreatorIds = await memberIdsWithheldFromViewer(
        this.subprofiles.manager,
        viewer.userId,
        [previousCreatorUserId],
      );
      if (withheldPreviousCreatorIds.has(previousCreatorUserId)) {
        throw new NotFoundException(notFoundMessage);
      }
    }
    const rehomed = await this.subprofiles.findOne({
      where: { id: history.subprofileId },
    });
    if (
      !rehomed ||
      rehomed.linkVisibility !== SubprofileLinkVisibility.Linked
    ) {
      throw new NotFoundException(notFoundMessage);
    }
    const creatorProfile = await this.profiles.findOne({
      where: { userId: rehomed.userId },
    });
    if (!creatorProfile) {
      throw new NotFoundException(notFoundMessage);
    }
    await this.assertMovedTargetVisibleOrNotFound(
      rehomed,
      viewer,
      notFoundMessage,
    );
    // Same application-level 404 as `PERSONA_MOVED` / `PROFILE_MOVED`, for the
    // reasons given in `throwPersonaMovedOrNotFound`. Both path segments can
    // change here, so the payload carries both: the SPA rebuilds
    // `/members/<ownerSlug>/<slug>` from them.
    throw new NotFoundException({
      code: 'PERSONA_REHOMED',
      message: 'That persona has a new address',
      ownerSlug: creatorProfile.slug,
      slug: rehomed.slug,
    });
  }

  /**
   * "May this viewer see this persona at all?", per the Shared Contract rule
   * order (design plan Phase 1b Task 1). Returns for a viewer who may; throws
   * for one who may not.
   *
   * An owner/co-owner sees the persona regardless of status/visibility
   * (including a draft — `SubprofilePublicView.status` then reads `"draft"`,
   * driving the frontend's draft banner). Everyone else is gated in order:
   * `removedAt` set → 403 `removed`; not published → 404 (an unpublished draft
   * is invisible to a non-owner, never a distinct restricted state); `private`
   * → 403 `private`; `network` OR linked, and the viewer isn't an
   * authenticated active member → 403 `members_only`; a moderator takedown →
   * 404; blocked either way → 404.
   *
   * Its own method because PRD-204's forwarding has to reach the SAME verdict
   * before it will name a persona it is about to send someone to
   * (`assertMovedTargetVisibleOrNotFound`). A second, hand-copied spelling of
   * this order would be a visibility rule that could drift, and a drift here
   * turns a moved address into a way to confirm a withheld persona exists.
   */
  private async assertPublicViewVisible(
    sp: Subprofile,
    viewer: CurrentUserData | undefined,
    isOwner: boolean,
  ): Promise<void> {
    if (isOwner) {
      return;
    }
    // SEC-33: a persona whose creator is suspended, paused or pending erasure
    // is gone for everyone but its owners. Checked first, so the answer is the
    // plain 404 of a persona that never existed and no restricted state says
    // it is still there.
    if (!(await this.isCreatorActive(sp))) {
      throw new NotFoundException('Subprofile not found');
    }
    if (sp.removedAt) {
      throw new ForbiddenException(restrictedAccessBody('removed'));
    }
    if (sp.status !== SubprofileStatus.Published) {
      throw new NotFoundException('Subprofile not found');
    }
    if (sp.visibility === SubprofileVisibility.Private) {
      throw new ForbiddenException(restrictedAccessBody('private'));
    }
    // A linked persona names its owner, and member profiles are members-only,
    // so it gets the same wall as a `network` persona for anyone who is not an
    // active member, whatever its own visibility says.
    const isMembersOnly =
      sp.visibility === SubprofileVisibility.Network ||
      sp.linkVisibility === SubprofileLinkVisibility.Linked;
    if (isMembersOnly && viewer?.status !== UserStatus.Active) {
      throw new ForbiddenException(restrictedAccessBody('members_only'));
    }
    // Pre-existing moderator-takedown withhold — a SEPARATE mechanism from
    // `removedAt` above (see the migration's comment / Non-goals): a
    // hidden/removed `content_moderation` row still 404s for non-owners,
    // the same withhold-entirely behaviour the directory/search reads
    // share. Owner-facing reads don't re-check this state (mirrors
    // `listMine`/`getOwned`), so the owner still sees + manages their
    // persona even under a takedown.
    if (await isSubprofileUnderTakedown(this.contentModeration, sp.id)) {
      throw new NotFoundException('Subprofile not found');
    }
    // Never surface a LINKED persona of someone the viewer has blocked
    // (either way). Skipped for an anonymous viewer, who has no account to
    // have blocked anyone, and for an UNLINKED persona, which answers every
    // viewer alike so a block cannot test who runs it (SEC-02,
    // `isCreatorBlockConsulted`).
    if (
      viewer &&
      isCreatorBlockConsulted(sp) &&
      (await this.blockFilter.isBlockedEitherWay(viewer.userId, sp.userId))
    ) {
      throw new NotFoundException('Subprofile not found');
    }
    // SEC-135: the rest of the member gates on a LINKED persona's creator,
    // with the block's 404: a creator who hid from this viewer, is in a live
    // 24h hide or is taken down is never named through their persona. An
    // unlinked persona skips them for the reason it skips the block.
    if (isCreatorBlockConsulted(sp)) {
      const withheldCreatorIds = await memberIdsWithheldFromViewer(
        this.subprofiles.manager,
        viewer?.userId ?? null,
        [sp.userId],
      );
      if (withheldCreatorIds.has(sp.userId)) {
        throw new NotFoundException('Subprofile not found');
      }
    }
  }

  // SEC-33: whether the persona's creator account is active. One indexed
  // existence read on the persona row and its creator.
  private async isCreatorActive(sp: Subprofile): Promise<boolean> {
    return this.subprofiles.exists({
      where: { id: sp.id, ...PERSONA_CREATOR_ACTIVE_WHERE },
    });
  }

  // Shared by `getByHandle` and `getBySlugForProfile`: resolves whether
  // `viewer` may see `sp` at all (`assertPublicViewVisible` above), then
  // assembles the full public DTO (`assemblePublicView` below).
  private async buildPublicView(
    sp: Subprofile,
    viewer: CurrentUserData | undefined,
    ownerRef: SubprofileOwnerRef | undefined,
  ): Promise<SubprofilePublicView> {
    const isOwner = viewer
      ? await this.membership.isMember(viewer.userId, sp.id)
      : false;

    await this.assertPublicViewVisible(sp, viewer, isOwner);

    return this.assemblePublicView(
      sp,
      viewer,
      ownerRef,
      isOwner,
      isPublicCopyAudience(viewer, isOwner),
    );
  }

  /**
   * Staff callers only (`AdminCreatorDraftRowsService`): the page `/p/<handle>`
   * would show an anonymous visitor once this draft persona is published, for
   * the Admin creator drafts view. `null` unless the row exists, is a draft,
   * carries no `removedAt` and has a visibility other than `private` (a private
   * persona shows nothing outside its owners, so it leaves nothing to preview).
   *
   * After those in-scope checks it goes straight to `assemblePublicView` with
   * no viewer and `isOwner: false`, so `status` reads `"draft"` and every
   * per-viewer flag reads as an anonymous visitor's. It skips the rest of
   * `assertPublicViewVisible` on purpose: the members-only wall (staff are
   * signed-in active members), the block check (there is no viewer to have
   * blocked anyone) and the takedown check (a takedown is staff-visible
   * already). Staff are signed-in active members, so the images stay the
   * stored keys, with no public copy made for a draft.
   */
  async getDraftPreviewForStaff(
    subprofileId: string,
  ): Promise<SubprofilePublicView | null> {
    const sp = await this.subprofiles.findOne({ where: { id: subprofileId } });
    if (
      !sp ||
      sp.status !== SubprofileStatus.Draft ||
      sp.removedAt ||
      sp.visibility === SubprofileVisibility.Private
    ) {
      return null;
    }
    return this.assemblePublicView(
      sp,
      undefined,
      await this.linkedOwnerRefFor(sp),
      false,
      false,
    );
  }

  /**
   * Staff callers only (`AdminCreatorDraftRowsService`): what still blocks each
   * draft persona from publishing, as the creator's own publish would report
   * it (`validatePublish`), keyed by persona id with one entry per persona.
   * One batched read of the creators' profiles for the `handle_names_owner`
   * check, then one handle-registry check per persona that carries a handle,
   * all in parallel. Each check excludes the persona's own claim, the same
   * owner `publish` passes.
   */
  async draftPublishGapsForStaff(
    personas: readonly Subprofile[],
  ): Promise<Map<string, PublishUnmetCode[]>> {
    const gapsByPersonaId = new Map<string, PublishUnmetCode[]>();
    if (personas.length === 0) {
      return gapsByPersonaId;
    }
    const creatorIds = [...new Set(personas.map((persona) => persona.userId))];
    const creatorProfiles = await this.profiles.find({
      where: { userId: In(creatorIds) },
    });
    const creatorSlugByUserId = new Map(
      creatorProfiles.map((profile) => [profile.userId, profile.slug]),
    );
    const gapEntries = await Promise.all(
      personas.map(async (persona) => {
        const isHandleTaken = persona.handle
          ? await this.handles.isTaken(
              this.subprofiles.manager,
              persona.handle,
              { kind: 'subprofile', subprofileId: persona.id },
            )
          : false;
        const gaps = validatePublish(
          persona,
          [],
          isHandleTaken,
          creatorSlugByUserId.get(persona.userId) ?? null,
        );
        return [persona.id, gaps] as const;
      }),
    );
    for (const [personaId, gaps] of gapEntries) {
      gapsByPersonaId.set(personaId, gaps);
    }
    return gapsByPersonaId;
  }

  // The full public DTO for `sp` as `viewer` sees it, with no visibility
  // decision of its own: every caller decides first (`buildPublicView` through
  // `assertPublicViewVisible`, `getDraftPreviewForStaff` through its in-scope
  // checks). A field added to the public view goes here, so every read that
  // assembles the view gains it at once.
  //
  // Members-only images: with `shouldServePublicCopies` (a viewer who is not
  // an active member, `isPublicCopyAudience`) no stored persona or member key
  // reaches the view. The avatar, cover and item images become public copies
  // (`withPublicCopyImages`); a credited persona's avatar, an event
  // affiliation's cover reference, a flash day's linked event cover and a
  // listing's cover photo, which the files route serves to active members
  // only, read as no image.
  private async assemblePublicView(
    sp: Subprofile,
    viewer: CurrentUserData | undefined,
    ownerRef: SubprofileOwnerRef | undefined,
    isOwner: boolean,
    shouldServePublicCopies: boolean,
  ): Promise<SubprofilePublicView> {
    const viewerId = viewer?.userId ?? ANONYMOUS_VIEWER_ID;
    // These nine reads are mutually independent, so they fire together in
    // one round trip.
    const [
      items,
      socialLinkRows,
      endorsementCountsById,
      viewerEndorsedIds,
      followerCountsById,
      viewerFollowingIds,
      affiliationsById,
      worksAt,
      foundingArtistIds,
    ] = await Promise.all([
      this.items.find({ where: { subprofileId: sp.id } }),
      this.socialLinks.find({
        where: { subprofileId: sp.id },
        order: { position: 'ASC' },
      }),
      // SEC-162: viewer-gated like the endorser and follower lists.
      this.endorsementsService.loadEndorsementCountsFor([sp.id], viewerId),
      this.endorsementsService.viewerEndorsedFor(viewerId, [sp.id]),
      this.followersService.loadFollowerCountsFor([sp.id], viewerId),
      this.followersService.viewerFollowingFor(viewerId, [sp.id]),
      this.resolveAffiliationsFor(viewerId, [sp.id]),
      // Every caller has made its visibility decision by now, so a withheld
      // persona never reads its links.
      loadWorksAt(
        this.subprofiles.manager,
        this.mediaCropService,
        sp.id,
        viewer?.status === UserStatus.Active,
      ),
      findFoundingArtistIds(this.subprofiles.manager, [sp.id]),
    ]);
    const endorsementCount = endorsementCountsById.get(sp.id) ?? 0;
    const viewerEndorsed = viewerEndorsedIds.has(sp.id);
    const followerCount = followerCountsById.get(sp.id) ?? 0;
    const viewerFollowing = viewerFollowingIds.has(sp.id);
    const affiliations = affiliationsById.get(sp.id) ?? [];
    // Depends on `items`, so it follows the batch rather than joining it.
    const resolvedCollaboratorsByHandle = await this.resolveCollaboratorsFor(
      viewerId,
      items,
    );
    const collaboratorsByHandle = withoutMemberCreditsWhenUnlinked(
      sp,
      resolvedCollaboratorsByHandle,
    );
    const crops = await this.mediaCropService.getMany(imageKeysFor(sp, items));
    const linkedEventsByItemId =
      await this.affiliationEligibility.resolveFlashDayEvents(
        viewerId,
        [sp],
        items,
      );
    if (!shouldServePublicCopies) {
      return toPublicDTO(
        sp,
        items,
        ownerRef,
        socialLinkRows,
        endorsementCount,
        viewerEndorsed,
        followerCount,
        viewerFollowing,
        affiliations,
        collaboratorsByHandle,
        isOwner,
        crops,
        worksAt,
        linkedEventsByItemId,
        foundingArtistIds.has(sp.id),
      );
    }
    const publicImages = await withPublicCopyImages(
      this.publicCopies,
      sp,
      items,
      crops,
    );
    return toPublicDTO(
      publicImages.persona,
      publicImages.items,
      ownerRef,
      socialLinkRows,
      endorsementCount,
      viewerEndorsed,
      followerCount,
      viewerFollowing,
      affiliations.map((affiliation) => ({ ...affiliation, imageUrl: null })),
      new Map(
        [...collaboratorsByHandle].map(([handle, collaborator]) => [
          handle,
          { ...collaborator, avatarUrl: null },
        ]),
      ),
      isOwner,
      publicImages.crops,
      worksAt.map((listing) => ({ ...listing, coverPhoto: null })),
      new Map(
        [...linkedEventsByItemId].map(([itemId, linkedEvent]) => [
          itemId,
          { ...linkedEvent, imageUrl: null },
        ]),
      ),
      foundingArtistIds.has(sp.id),
    );
  }

  // Directory of published, open personas, standalone and linked, narrowed by
  // the sidebar's filters server-side and paged. Page 1 also carries the
  // sidebar's `facets` (`countSubprofileDirectoryFacets`); later pages leave
  // them out, since "Show more" changes no filter and the client reads the
  // block off its first page.
  async directory(
    query: ListSubprofileDirectoryQuery,
    viewerId: string,
  ): Promise<SubprofileDirectoryResponse> {
    const refinement = toDirectoryRefinement(query);
    const qb = this.directoryBaseQuery(query, viewerId).select(CARD_ROW_SELECT);
    // Every sidebar group narrows the WHOLE table before paging, so `total` and
    // the pages are the exact answer (they used to narrow only the pages the
    // browser had loaded).
    applyDirectoryRefinement(qb, refinement);

    // Offset pagination (replaces the fixed `take: DIRECTORY_RESULT_CAP`
    // full-catalogue materialisation): 1-based `page`, `limit` bounded by the
    // DTO's `@Max(DIRECTORY_MAX_LIMIT)` and defaulted, so a browse never pulls
    // the whole table (plus its per-row social-count/tag/follower fan-out) into
    // one response. `displayName ASC` is stable enough to page over for this
    // ordered browse.
    const page = query.page ?? 1;
    const limit = Math.min(
      query.limit ?? DIRECTORY_DEFAULT_LIMIT,
      DIRECTORY_MAX_LIMIT,
    );
    // Total matching the SAME filtered query (block filter + kind/text + removed/
    // moderated exclusions) BEFORE the page window, so the FE can loop pages
    // using `total` instead of assuming it received the whole set (the bug this
    // fixes). `getCount()` ignores `orderBy`/`offset`/`limit`, so it is computed
    // here, before those are applied, purely for readability. The facet
    // counts run alongside it, each on its own fresh builder.
    const [total, facets] = await Promise.all([
      qb.getCount(),
      page === 1
        ? countSubprofileDirectoryFacets({
            refinedBase: (lift) => {
              const facetQb = this.directoryBaseQuery(query, viewerId);
              applyDirectoryRefinement(facetQb, refinement, lift);
              return facetQb;
            },
            visibleScope: () => this.directoryBaseQuery(query, viewerId, false),
            manager: this.subprofiles.manager,
            selectedTags: refinement.tags,
          })
        : Promise.resolve(undefined),
    ]);
    // Applied after `getCount()` so the follower rank never reaches the count.
    this.applyDirectorySort(qb, query.sort ?? DIRECTORY_DEFAULT_SORT);
    qb.offset((page - 1) * limit).limit(limit);
    const rows = await qb.getMany();
    return {
      items: await this.buildCardsFor(rows, viewerId),
      total,
      page,
      limit,
      ...(facets ? { facets } : {}),
    };
  }

  /**
   * Loads the persona rows a card is drawn from, projected through the same
   * `CARD_ROW_SELECT` the directory pages over, for a caller that chose its
   * page somewhere else (the viewer's own following list chooses it from
   * `subprofile_followers`). Loads by id only and applies no visibility gate:
   * the caller's page query is the gate. Rows come back in no particular
   * order, so the caller keys them by id.
   */
  async loadCardRowsFor(ids: string[]): Promise<Subprofile[]> {
    if (!ids.length) return [];
    return this.subprofiles
      .createQueryBuilder('sp')
      .select(CARD_ROW_SELECT)
      .where('sp.id IN (:...ids)', { ids })
      .getMany();
  }

  /**
   * Draws the directory's portrait card for each row, in input order. The ONE
   * place a card is decorated, shared by the directory and the viewer's own
   * following list so the two tabs render the same card from the same data.
   * `rows` need at least the `CARD_ROW_SELECT` columns.
   */
  async buildCardsFor(
    rows: Subprofile[],
    viewerId: string,
  ): Promise<SubprofileCardView[]> {
    if (!rows.length) return [];
    const rowIds = rows.map((row) => row.id);
    // Inc2 Task A: the directory now includes linked rows, so resolve the
    // owner's profile slug for those: ONE grouped query over the page's
    // linked userIds (never per-card), mirroring the socialCount/tags/
    // followerCount batches below. Skipped entirely when the page has no
    // linked rows, so an unlinked persona's owner is never resolved at all.
    const linkedUserIds = [
      ...new Set(
        rows
          .filter(
            (row) => row.linkVisibility === SubprofileLinkVisibility.Linked,
          )
          .map((row) => row.userId),
      ),
    ];
    // The per-page fan-out reads are mutually independent, batched into one
    // round trip. Each is ONE grouped query (or, for the credits, a fixed
    // handful) over the page's ids, never a per-card read (Personas redesign
    // Phase 4, design plan Decision §3).
    const [
      socialCountsById,
      tagsById,
      followerCountsById,
      ownerProfiles,
      crops,
      tableSummariesById,
      viewerFollowingIds,
      viewerMemberRows,
      creditsById,
    ] = await Promise.all([
      this.loadSocialCountsFor(rowIds),
      this.loadContentTagsFor(rows),
      // SEC-162: viewer-gated like the followers list.
      this.followersService.loadFollowerCountsFor(rowIds, viewerId),
      linkedUserIds.length > 0
        ? this.profiles.find({
            where: { userId: In(linkedUserIds) },
            // The name parts ride along for the card's "Owner Name | Poet"
            // title on a persona still named after its profession: two extra
            // columns on the query that already resolves `ownerSlug`, never a
            // new read. Composed exactly like `SubprofileOwnerRef.name` above.
            select: ['userId', 'slug', 'firstName', 'lastName'],
          })
        : Promise.resolve([]),
      // ONE batched crop lookup covers every card's avatar AND banner on the
      // page, both keys in one call, so the page never pays a per-card query.
      this.mediaCropService.getMany(
        rows.flatMap((row) =>
          [row.avatarUrl, row.coverUrl].filter((key): key is string =>
            Boolean(key),
          ),
        ),
      ),
      this.loadTableSummariesFor(rows),
      this.followersService.viewerFollowingFor(viewerId, rowIds),
      // ONE roster query for the viewer's own memberships on this page.
      rowIds.length > 0
        ? this.members.find({
            where: { subprofileId: In(rowIds), userId: viewerId },
            select: { subprofileId: true },
          })
        : Promise.resolve([] as SubprofileMember[]),
      this.loadCardCreditsOrEmpty(rows, viewerId),
    ]);
    const viewerMemberIds = new Set(
      viewerMemberRows.map((memberRow) => memberRow.subprofileId),
    );
    const ownerSlugByUserId = new Map(
      ownerProfiles.map((profile) => [profile.userId, profile.slug]),
    );
    // An owner with both name parts blank composes to "", which would title a
    // card as " | Poet", so it is normalised to null and the persona keeps its
    // bare name.
    const ownerNameByUserId = new Map(
      ownerProfiles.map((profile) => [
        profile.userId,
        `${profile.firstName} ${profile.lastName}`.trim() || null,
      ]),
    );
    return rows.map((row) =>
      toCardDTO(
        row,
        socialCountsById.get(row.id) ?? 0,
        tagsById.get(row.id) ?? [],
        followerCountsById.get(row.id) ?? 0,
        ownerSlugByUserId.get(row.userId) ?? null,
        crops,
        ownerNameByUserId.get(row.userId) ?? null,
        tableSummariesById.get(row.id),
        {
          viewerFollowing: viewerFollowingIds.has(row.id),
          viewerIsMember: viewerMemberIds.has(row.id),
          credits: creditsById.get(row.id) ?? emptyCardCredits(),
        },
      ),
    );
  }

  /**
   * The People Directory hero wall: the admin's picks in position order, then
   * the automatic fill up to `PERSONA_WALL_MAX_PICKS`. Picks and fill both
   * start from `directoryBaseQuery`, so a pick the directory would hide (a
   * draft, a takedown, a blocked owner) is skipped and its slot goes to the
   * fill. Every tile is drawn by `buildCardsFor` in one batch, so the wall
   * renders exactly the directory's card.
   */
  async listWallCards(
    request: PersonaWallCardsRequest,
  ): Promise<PersonaWallCard[]> {
    const wallPickIds = request.pickedSubprofileIds;
    let shownPicks: Subprofile[] = [];
    if (wallPickIds.length > 0) {
      const pickRows = await this.directoryBaseQuery(
        {},
        request.viewerId,
        false,
      )
        .select(CARD_ROW_SELECT)
        .andWhere('sp.id IN (:...wallPickIds)', { wallPickIds })
        .getMany();
      const pickRowById = new Map(pickRows.map((row) => [row.id, row]));
      shownPicks = wallPickIds
        .map((pickId) => pickRowById.get(pickId))
        .filter((row): row is Subprofile => row !== undefined);
    }

    const fillLimit = PERSONA_WALL_MAX_PICKS - shownPicks.length;
    let fillRows: Subprofile[] = [];
    if (fillLimit > 0) {
      const fillQueryBuilder = this.directoryBaseQuery(
        {},
        request.viewerId,
        false,
      ).select(CARD_ROW_SELECT);
      if (wallPickIds.length > 0) {
        fillQueryBuilder.andWhere('sp.id NOT IN (:...wallExcludedIds)', {
          wallExcludedIds: wallPickIds,
        });
      }
      this.applyWallFillOrder(
        fillQueryBuilder,
        request.fillOrder,
        request.wallDay,
      );
      fillRows = await fillQueryBuilder.limit(fillLimit).getMany();
    }

    const cards = await this.buildCardsFor(
      [...shownPicks, ...fillRows],
      request.viewerId ?? ANONYMOUS_VIEWER_ID,
    );
    return cards.map((card, index) => ({
      card,
      wallSource: index < shownPicks.length ? 'picked' : 'filled',
    }));
  }

  /**
   * Orders the wall fill: personas with a photo first, then the fill order's
   * rank, then name and id. Ranks are correlated subquery aliases like the
   * directory's `followed` sort, so the query joins nothing and stays one row
   * per persona.
   */
  private applyWallFillOrder(
    queryBuilder: SelectQueryBuilder<Subprofile>,
    fillOrder: PersonaWallFillOrder,
    wallDay: string,
  ): void {
    queryBuilder
      .addSelect(PERSONA_WALL_HAS_PHOTO_SQL, PERSONA_WALL_PHOTO_RANK_ALIAS)
      .orderBy(PERSONA_WALL_PHOTO_RANK_ALIAS, 'DESC');
    switch (fillOrder) {
      case 'endorsed':
        queryBuilder
          .addSelect(
            PERSONA_WALL_ENDORSEMENT_COUNT_SQL,
            PERSONA_WALL_FILL_RANK_ALIAS,
          )
          .addOrderBy(PERSONA_WALL_FILL_RANK_ALIAS, 'DESC');
        break;
      case 'followed':
        queryBuilder
          .addSelect(DIRECTORY_FOLLOWER_COUNT_SQL, PERSONA_WALL_FILL_RANK_ALIAS)
          .addOrderBy(PERSONA_WALL_FILL_RANK_ALIAS, 'DESC');
        break;
      case 'newest':
        queryBuilder.addOrderBy('sp.createdAt', 'DESC');
        break;
      case 'daily_shuffle':
        queryBuilder
          .addSelect(
            PERSONA_WALL_DAILY_SHUFFLE_SQL,
            PERSONA_WALL_FILL_RANK_ALIAS,
          )
          .addOrderBy(PERSONA_WALL_FILL_RANK_ALIAS, 'ASC')
          .setParameter('wallDay', wallDay);
        break;
    }
    queryBuilder.addOrderBy('sp.displayName', 'ASC').addOrderBy('sp.id', 'ASC');
  }

  /**
   * Admin search for the wall picker: the directory's own haystack over its
   * base set, so a linked owner's name finds only linked personas. Runs as no
   * particular member (no block filter) and selects persona columns only.
   */
  async searchWallPersonas(
    term: string,
    limit: number,
  ): Promise<PersonaWallPersonaRow[]> {
    return this.directoryBaseQuery({ query: term }, null)
      .select(PERSONA_WALL_PERSONA_FIELDS.map((field) => `sp.${field}`))
      .orderBy('sp.displayName', 'ASC')
      .addOrderBy('sp.id', 'ASC')
      .limit(limit)
      .getMany();
  }

  /**
   * The leads persona picker's `@handle` search: a handle prefix over the
   * directory base set, read as no particular member (no block filter), with
   * persona columns only.
   */
  async searchPersonasByHandlePrefix(
    handlePrefix: string,
    limit: number,
  ): Promise<PersonaWallPersonaRow[]> {
    return this.directoryBaseQuery({}, null)
      .andWhere(
        "lower(sp.handle) LIKE lower(:handlePrefix) || '%' ESCAPE '\\'",
        { handlePrefix: escapeLikeTerm(handlePrefix) },
      )
      .select(PERSONA_WALL_PERSONA_FIELDS.map((field) => `sp.${field}`))
      .orderBy('sp.displayName', 'ASC')
      .addOrderBy('sp.id', 'ASC')
      .limit(limit)
      .getMany();
  }

  /**
   * Card credits are a garnish on every persona card (the directory and the
   * following list): a credit-graph failure is logged and every card falls
   * back to "nobody credited", so the page itself still loads.
   */
  private async loadCardCreditsOrEmpty(
    rows: Subprofile[],
    viewerId: string,
  ): Promise<Map<string, CardCreditsView>> {
    try {
      return await this.creditGraph.loadCardCreditsFor(rows, viewerId);
    } catch (error) {
      this.logger.error(
        `Persona card credits failed, cards show no credits: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
        error instanceof Error ? error.stack : undefined,
      );
      return new Map();
    }
  }

  /**
   * Orders the directory page query. Every order ends on `sp.id`, which is
   * unique, so an OFFSET page boundary inside a tie never repeats or skips a
   * persona (same tiebreak as `CommunitiesService.list`'s 'name' sort).
   * - `name`: display name, the server default.
   * - `recent`: most recently updated first.
   * - `followed`: most followers first, then name. The count rides as a
   *   correlated grouped subquery alias, so the page query joins nothing and
   *   its row count stays one per persona.
   */
  private applyDirectorySort(
    qb: SelectQueryBuilder<Subprofile>,
    sort: DirectorySort,
  ): void {
    if (sort === 'recent') {
      qb.orderBy('sp.updatedAt', 'DESC').addOrderBy('sp.id', 'ASC');
      return;
    }
    if (sort === 'followed') {
      qb.addSelect(DIRECTORY_FOLLOWER_COUNT_SQL, DIRECTORY_FOLLOWER_RANK_ALIAS)
        .orderBy(DIRECTORY_FOLLOWER_RANK_ALIAS, 'DESC')
        .addOrderBy('sp.displayName', 'ASC')
        .addOrderBy('sp.id', 'ASC');
      return;
    }
    qb.orderBy('sp.displayName', 'ASC').addOrderBy('sp.id', 'ASC');
  }

  /**
   * The directory's base set as a FRESH builder aliased `sp`: published, open,
   * live (owner removal unset), held by an active creator, clear of any
   * moderator takedown, a linked persona only when its creator and the viewer
   * have no block either way, the `kind` scope, and
   * (unless `isSearchApplied` is false) the free-text search. The page query
   * and every facet count start from here, so they cannot drift apart on what
   * the directory contains. A `null` viewer is the admin wall preview and
   * admin search, which read the wall as no particular member; every
   * member-facing caller passes the viewer.
   */
  private directoryBaseQuery(
    query: ListSubprofileDirectoryQuery,
    viewerId: string | null,
    isSearchApplied = true,
  ): SelectQueryBuilder<Subprofile> {
    const qb = this.subprofiles
      .createQueryBuilder('sp')
      .where('sp.status = :published', {
        published: SubprofileStatus.Published,
      })
      .andWhere('sp.visibility = :open', {
        open: SubprofileVisibility.Open,
      })
      // A removed persona is withheld from the directory too (Personas
      // redesign Phase 1b); only owner-facing reads skip this check.
      .andWhere('sp.removedAt IS NULL');

    // SEC-33: a persona whose creator is not active is withheld.
    qb.andWhere(personaCreatorActiveSql());
    // Hide LINKED personas of members blocked either way (design spec §4).
    // An unlinked persona stays for every viewer alike, so a block cannot
    // test who runs it (SEC-02). The raw column reference must match the
    // DB's snake_case name (SnakeNamingStrategy).
    if (viewerId !== null) {
      this.blockFilter.excludeBlocked(qb, viewerId, '"sp"."user_id"', {
        unless: unlinkedPersonaSql(),
      });
    }
    // Withhold any persona under a moderator takedown, in-query so the capped
    // directory result stays consistent.
    this.excludeModeratedSubprofiles(qb);
    // SEC-135: a linked persona also leaves when its creator hid from this
    // viewer, is in a live 24h hide or is taken down, as their profile
    // leaves `/members`. The admin preview (no viewer) keeps the last two.
    qb.andWhere(
      linkedPersonaCreatorShownSql(
        viewerId !== null ? ':ownerGateViewerId' : null,
      ),
      viewerId !== null ? { ownerGateViewerId: viewerId } : {},
    );

    if (query.kind) {
      qb.andWhere('sp.kind = :kind', { kind: query.kind });
    }
    if (isSearchApplied && query.query) {
      // Escape LIKE metacharacters so the term matches literally.
      const term = `%${query.query.replace(/[\\%_]/g, '\\$&')}%`;
      // The directory carries LINKED personas as well as standalone ones, and
      // a linked card is titled by its owner ("Ana Silva | Poet"), so the name
      // on screen has to be searchable: looking up the poet you met by the
      // name you know them under is the directory's most obvious question, and
      // before this it returned nothing.
      //
      // The owner is joined 1:1 (`profiles.user_id` is the PK), so the join
      // multiplies no rows and `getCount()`/`offset`/`limit` below stay exact.
      // It is added ONLY on the search path: an unsearched browse pays nothing.
      qb.leftJoin(Profile, 'owner', 'owner.userId = sp.userId');
      // The owner branch is gated on `linkVisibility = linked`, the SAME rule
      // that decides whether `toCardDTO` fills `ownerName`/`ownerSlug` at all.
      // An unlinked persona's owner is deliberately unnamed on the card, and
      // making it matchable here would leak that tie back out through the
      // result set: search "Ana Silva", get the anonymous persona she runs.
      //
      // Folded rather than a bare ILIKE (`foldedHaystack`, the member
      // directory's own vocabulary), because this audience writes Portuguese
      // and "Joao"/"Ines" have to find "João"/"Inês". First name, last name and
      // profile slug are concatenated into ONE haystack, so a full name typed
      // as "ana silva" matches across the two columns rather than neither.
      // The persona's own display name and tagline are folded the same way
      // (`PERSONA_SEARCH_HAYSTACK`). A folded trigram index on that haystack
      // exists (`IDX_subprofiles_search_folded_trgm`, added by
      // `1827600000000-AddFoldedSearchTrgmIndexes`), but `directory()` cannot
      // use it: the OR spans the joined owner profile, so the planner has to
      // test every joined row.
      // A term that names a profession ("dm", "mestre de jogo", "cosplay")
      // also matches every persona of that kind, whatever it is called. The
      // kind column is covered by IDX_subprofiles_directory.
      const searchKinds = kindsMatchingSearch(query.query);
      const kindBranch =
        searchKinds.length > 0 ? ' OR sp.kind IN (:...searchKinds)' : '';
      // SEC-137: the owner-name branch also carries the owner's profile tier
      // (`directoryTierClause`, the clause `/members` applies), so a private
      // member, or a network member to a viewer outside their connections,
      // is never found by their name here. The persona's own fields still
      // match. The admin preview reads as nobody, so only open owners match.
      qb.andWhere(
        `(${PERSONA_SEARCH_HAYSTACK} LIKE ${foldedSearchTerm('term')} ESCAPE '\\'` +
          kindBranch +
          ' OR ' +
          `(sp.linkVisibility = :linkedForSearch AND ${directoryTierClause('owner')} ` +
          `AND ${OWNER_SEARCH_HAYSTACK} ` +
          `LIKE ${foldedSearchTerm('ownerTerm')} ESCAPE '\\'))`,
        {
          term,
          ownerTerm: term,
          linkedForSearch: SubprofileLinkVisibility.Linked,
          searchKinds,
          directoryViewerId: viewerId ?? ANONYMOUS_VIEWER_ID,
          directoryAcceptedStatus: ConnectionStatus.Accepted,
        },
      );
    }
    return qb;
  }

  // Cross-entity global search (SearchService) — standalone personas only
  // (unlinked + published + open + handle-bearing), mirroring `directory`'s
  // WHERE for unlinked rows (which the block filter leaves alone). Accent-folded LIKE over displayName / tagline
  // (`PERSONA_SEARCH_HAYSTACK`). Returns the public
  // `handle` (the persona's /p/:handle identifier) — never the owner tie.
  async searchByText(
    viewerId: string,
    term: string,
    limit: number,
  ): Promise<SubprofileSearchRow[]> {
    const pattern = `%${escapeLikeTerm(term)}%`;
    const qb = this.subprofiles
      .createQueryBuilder('sp')
      .where('sp.linkVisibility = :linked', {
        linked: SubprofileLinkVisibility.Unlinked,
      })
      .andWhere('sp.status = :published', {
        published: SubprofileStatus.Published,
      })
      .andWhere('sp.visibility = :open', {
        open: SubprofileVisibility.Open,
      })
      .andWhere('sp.handle IS NOT NULL')
      // A removed persona is withheld from search too (mirrors `directory`;
      // Personas redesign Phase 1b).
      .andWhere('sp.removedAt IS NULL')
      .andWhere(
        `${PERSONA_SEARCH_HAYSTACK} LIKE ${foldedSearchTerm('pattern')} ESCAPE '\\'`,
        { pattern },
      )
      // SEC-33: a persona whose creator is not active is withheld.
      .andWhere(personaCreatorActiveSql());
    // Every row here is unlinked, so no block filter on the creator runs:
    // an unlinked persona answers every viewer alike (SEC-02).
    // Withhold any persona under a moderator takedown (mirrors `directory`).
    this.excludeModeratedSubprofiles(qb);
    const rows = await qb
      .orderBy('sp.displayName', 'ASC')
      .take(limit)
      .getMany();
    return rows.map(toSubprofileSearchRow);
  }

  // Public, unauthenticated enumeration of every crawlable persona handle —
  // feeds the sitemap generator + the Playwright prerenderer (design plan
  // Phase 4b). Mirrors `directory`'s WHERE (unlinked + published + open +
  // handle set) but WITHOUT the block filter: there is no viewer here, this
  // is public SEO data, not a personalized read. Capped + newest-first so a
  // huge catalogue still yields a bounded, most-recently-updated sitemap.
  async listPublicHandles(): Promise<{
    items: { handle: string; updatedAt: string }[];
  }> {
    const rows = await this.subprofiles.find({
      where: {
        linkVisibility: SubprofileLinkVisibility.Unlinked,
        status: SubprofileStatus.Published,
        visibility: SubprofileVisibility.Open,
        handle: Not(IsNull()),
        // A removed persona is withheld from the sitemap/prerender set too
        // (Personas redesign Phase 1b).
        removedAt: IsNull(),
        // SEC-33: so is a persona whose creator is not active.
        ...PERSONA_CREATOR_ACTIVE_WHERE,
      },
      // `id` is selected purely so the takedown filter below can key on it. It
      // is not emitted in the sitemap payload.
      select: { handle: true, updatedAt: true, id: true },
      order: { updatedAt: 'DESC' },
      take: 5000,
    });
    // A taken-down persona must not appear in the public sitemap/prerender set.
    const visible = await this.dropModeratedSubprofiles(rows);
    return {
      items: visible.map((row) => ({
        handle: row.handle as string,
        updatedAt: row.updatedAt.toISOString(),
      })),
    };
  }

  // Batches the resolved event/community links for many personas into TWO
  // entity queries total (one `events.find`, one `communities.find`), never
  // per-affiliation-row or per-persona — mirrors `loadSocialCountsFor` /
  // `loadContentTagsFor`. A target is DROPPED (not surfaced) from the result
  // if it no longer exists, is no longer publicly visible, or its owner is
  // block-filtered against `viewerId` — the read-side mirror of the
  // existence/visibility/block checks `replaceAffiliations` applies at save
  // time, so a target that goes private/gets deleted/becomes blocked after
  // linking silently disappears rather than 500ing or leaking it.
  //
  // An event a moderator took down (hidden or removed under
  // `EVENT_MODERATION_SUBJECT_TYPE`) drops for every viewer, the owner
  // included (F62). One fixed read for the whole batch, beside the block
  // lookup.
  //
  // A target is ALSO dropped once none of the persona's owners belongs to it:
  // they left or were removed from the community, or are no longer going to
  // the event (RSVP cancelled or moved off `going`, taken off the lineup or
  // co-host list). This is the read-side mirror of the membership check
  // `replaceAffiliations` applies at save time, via the same
  // `SubprofileAffiliationEligibilityService`, and covers every caller: the
  // public page, the owner's list and the owner editor. The row itself stays
  // stored. Because the editor never sees it, the owner's next "Part of" save
  // (a replace-all) removes it.
  async resolveAffiliationsFor(
    viewerId: string,
    subprofileIds: string[],
  ): Promise<Map<string, AffiliationView[]>> {
    const affiliationsBySubprofileId = new Map<string, AffiliationView[]>();
    if (!subprofileIds.length) {
      return affiliationsBySubprofileId;
    }
    const rows = await this.affiliations.find({
      where: { subprofileId: In(subprofileIds) },
      order: { position: 'ASC' },
    });
    if (!rows.length) {
      return affiliationsBySubprofileId;
    }

    const eventSlugs = [
      ...new Set(
        rows
          .filter((row) => row.targetType === 'event')
          .map((row) => row.targetSlug),
      ),
    ];
    const communitySlugs = [
      ...new Set(
        rows
          .filter((row) => row.targetType === 'community')
          .map((row) => row.targetSlug),
      ),
    ];

    // The two entity queries — ONE for events, ONE for communities,
    // regardless of how many personas/rows are being resolved. The owners of
    // every persona involved load alongside them (a fixed two queries). The
    // events read keeps only events outside every space (F49n), so a saved
    // link to a space's event drops from the persona page.
    const [eventRows, communityRows, ownerIdsBySubprofileId] =
      await Promise.all([
        eventSlugs.length
          ? this.events.find({
              where: {
                slug: In(eventSlugs),
                id: flashDayEventIdOutsideEverySpace(),
              },
            })
          : Promise.resolve([]),
        communitySlugs.length
          ? this.communities.find({ where: { slug: In(communitySlugs) } })
          : Promise.resolve([]),
        this.affiliationEligibility.ownerIdsFor(
          rows.map((row) => row.subprofileId),
        ),
      ]);

    // slug -> resolved (name/imageUrl/ownerId), but ONLY for targets that are
    // still publicly visible (mirrors the criteria `EventsService` /
    // `CommunitiesService` use for their own public reads) — an invisible
    // target simply has no map entry below, so it is dropped.
    type ResolvedTarget = {
      // The event/community id, which is what owner eligibility is keyed by.
      targetId: string;
      name: string;
      imageUrl: string | null;
      // Null while the community is temporarily ownerless (owner account
      // erased, pending mod-promotion/reassignment) — there's no owner user
      // left to block-check against, so the target just passes through.
      ownerId: string | null;
      // Set for community targets, null for events.
      communityKind: CommunityKind | null;
    };
    const isAnonymousViewer = viewerId === ANONYMOUS_VIEWER_ID;
    // A persona's event affiliation is the member's own disclosure as well,
    // so a signed-in viewer sees every tier but `invite_only`. An ANONYMOUS
    // viewer sees `public` events only, the rule the community chips below
    // follow (user decision 2026-12-04, F62). A `members`, `network` or
    // `community` event names itself to the audience its host published it
    // to, and the signed-out internet is the audience of a `public` event
    // alone.
    const eventBySlug = new Map<string, ResolvedTarget>(
      eventRows
        .filter(
          (event) =>
            event.status === EventStatus.Published &&
            (isAnonymousViewer
              ? event.visibility === EventVisibility.Public
              : event.visibility !== EventVisibility.InviteOnly),
        )
        .map((event) => [
          event.slug,
          {
            targetId: event.id,
            name: event.title,
            // SEC-04: the cover's key names its uploader, so this public
            // persona read renders the event's opaque reference.
            imageUrl: toImageUrlByReference(
              event.coverImageUrl,
              eventCoverPhotoReference(event.id),
            ),
            ownerId: event.hostId,
            communityKind: null,
          },
        ]),
    );
    // A persona's community affiliation is the MEMBER's own disclosure about
    // themselves, so a signed-in viewer still sees every tier but `private`,
    // exactly as before. An ANONYMOUS viewer sees `public` communities only.
    //
    // The reason the two differ: a community reaches the signed-out internet
    // only when its owner opts into `is_publicly_listed` (see
    // `CommunityPublicService.getPublicTeaser`, which also refuses any tier
    // past `request`). An affiliation chip naming a `request`- or
    // `invite`-tier community to an anonymous visitor bypassed that opt-in
    // entirely, and on this platform "who belongs to this group" is exactly
    // the fact an outing risk attaches to. Signed-in members are a different
    // audience: the community is already discoverable to them.
    // An archived community is hidden from non-members and rejected at save,
    // so its link drops here too; the owner's next "Part of" save clears it.
    const communityBySlug = new Map<string, ResolvedTarget>(
      communityRows
        .filter(
          (community) =>
            community.archivedAt == null &&
            (isAnonymousViewer
              ? community.accessTier === AccessTier.Public
              : community.accessTier !== AccessTier.Private),
        )
        .map((community) => [
          community.slug,
          // Communities have no image column — `imageUrl` is always null.
          {
            targetId: community.id,
            name: community.name,
            imageUrl: null,
            ownerId: community.ownerId,
            communityKind: community.kind,
          },
        ]),
    );

    // Batched block-filter over the DISTINCT set of target owners (one query
    // total via `BlockFilterService.blockedUserIds`), not per affiliation row.
    const ownerIds = [
      ...new Set(
        [
          ...[...eventBySlug.values()].map((target) => target.ownerId),
          ...[...communityBySlug.values()].map((target) => target.ownerId),
        ].filter((ownerId): ownerId is string => ownerId !== null),
      ),
    ];
    // Which personas' owners still belong to which visible targets, batched
    // over the union of every persona's owners (a fixed four queries; see
    // `eligibleTargetKeys`). Runs beside the block lookup.
    const allPersonaOwnerIds = [
      ...new Set([...ownerIdsBySubprofileId.values()].flat()),
    ];
    const visibleEventIds = new Set(
      [...eventBySlug.values()].map((target) => target.targetId),
    );
    const [blockedOwnerIds, eligibleKeys, eventModerationStates] =
      await Promise.all([
        this.blockFilter.blockedUserIds(viewerId, ownerIds),
        this.affiliationEligibility.eligibleTargetKeys(
          allPersonaOwnerIds,
          eventRows.filter((event) => visibleEventIds.has(event.id)),
          [...communityBySlug.values()].map((target) => target.targetId),
        ),
        // F62: the takedown state of every visible event, one read keyed by
        // the event id the moderation row is filed under. No ids, no read.
        this.contentModeration.statesFor(EVENT_MODERATION_SUBJECT_TYPE, [
          ...visibleEventIds,
        ]),
      ]);

    for (const row of rows) {
      const target =
        row.targetType === 'event'
          ? eventBySlug.get(row.targetSlug)
          : row.targetType === 'community'
            ? communityBySlug.get(row.targetSlug)
            : undefined;
      if (
        !target ||
        (row.targetType === 'event' &&
          isTakenDownState(eventModerationStates.get(target.targetId))) ||
        (target.ownerId !== null && blockedOwnerIds.has(target.ownerId)) ||
        !hasQualifyingOwner(
          eligibleKeys,
          row.targetType === 'event' ? 'event' : 'community',
          target.targetId,
          ownerIdsBySubprofileId.get(row.subprofileId) ?? [],
        )
      ) {
        continue;
      }
      const view: AffiliationView = {
        targetType: row.targetType,
        targetSlug: row.targetSlug,
        role: row.role,
        name: target.name,
        imageUrl: target.imageUrl,
        ...(target.communityKind ? { kind: target.communityKind } : {}),
      };
      const bucket = affiliationsBySubprofileId.get(row.subprofileId);
      if (bucket) {
        bucket.push(view);
      } else {
        affiliationsBySubprofileId.set(row.subprofileId, [view]);
      }
    }

    return affiliationsBySubprofileId;
  }

  // Batched core resolver for `@handle` collaboration credits (design plan
  // Phase 3d): turns a set of raw handle strings into resolved display cards
  // in a BOUNDED number of queries regardless of how many handles are asked
  // for — ONE `handles` registry lookup, ONE `profiles` lookup, ONE
  // `subprofiles` lookup, and ONE batched block-lookup via
  // `BlockFilterService.blockedUserIds` (mirrors `resolveAffiliationsFor`'s
  // two-entity-query shape). A handle is DROPPED (never surfaced, never
  // throws) when: it isn't registered, a credited MEMBER is blocked either
  // way with `viewerId`, or (for a persona) it isn't currently published +
  // unlinked + non-private with an active creator (a linked persona is nested under its owner and
  // is NOT creditable; a private persona isn't discoverable by handle to
  // just anyone). Callers that must reject an unresolvable handle (the
  // owner-facing validation in `replaceSection`) check the returned map's
  // membership themselves — this resolver only ever narrows, never throws.
  async resolveHandles(
    handleNames: string[],
    viewerId: string,
  ): Promise<Map<string, CollaboratorView>> {
    const collaboratorByHandle = new Map<string, CollaboratorView>();
    const normalizedHandles = [
      ...new Set(handleNames.map((handleName) => normalizeHandle(handleName))),
    ];
    if (!normalizedHandles.length) {
      return collaboratorByHandle;
    }

    const handleRows = await this.handleRegistry.find({
      where: { name: In(normalizedHandles) },
    });
    if (!handleRows.length) {
      return collaboratorByHandle;
    }

    const profileUserIds = [
      ...new Set(
        handleRows
          .filter(
            (row) => row.ownerKind === HandleOwnerKind.Profile && row.userId,
          )
          .map((row) => row.userId as string),
      ),
    ];
    const subprofileIds = [
      ...new Set(
        handleRows
          .filter(
            (row) =>
              row.ownerKind === HandleOwnerKind.Subprofile && row.subprofileId,
          )
          .map((row) => row.subprofileId as string),
      ),
    ];

    const [profileRows, fetchedSubprofileRows] = await Promise.all([
      profileUserIds.length
        ? this.profiles.find({
            // SEC-21: a credited member whose account is paused, suspended,
            // banned or pending erasure, or who is inside a 24-hour hide, is
            // never credited by name, photo or slug, as on the people lists.
            where: { userId: memberIdShownOnPeopleListIn(profileUserIds) },
          })
        : Promise.resolve([]),
      subprofileIds.length
        ? this.subprofiles.find({
            // SEC-33: a persona whose creator is not active is never
            // credited by name either.
            where: { id: In(subprofileIds), ...PERSONA_CREATOR_ACTIVE_WHERE },
          })
        : Promise.resolve([]),
    ]);
    // A persona under a moderator takedown is withheld here like on every
    // other public read, so it is never credited by name. One batched lookup.
    const subprofileRows = await this.dropModeratedSubprofiles(
      fetchedSubprofileRows,
    );

    const profileByUserId = new Map(
      profileRows.map((profile) => [profile.userId, profile]),
    );
    const subprofileById = new Map(
      subprofileRows.map((subprofile) => [subprofile.id, subprofile]),
    );

    // ONE batched block-lookup over every credited member, one query for the
    // whole set. A credited persona's creator is left out: only an
    // unlinked persona is creditable, and an unlinked persona answers every
    // viewer alike, so a block cannot test who runs it (SEC-02).
    const candidateOwnerIds = [
      ...new Set(profileRows.map((profile) => profile.userId)),
    ];
    const blockedOwnerIds = await this.blockFilter.blockedUserIds(
      viewerId,
      candidateOwnerIds,
    );

    for (const handleRow of handleRows) {
      if (handleRow.ownerKind === HandleOwnerKind.Profile && handleRow.userId) {
        const profile = profileByUserId.get(handleRow.userId);
        if (!profile || blockedOwnerIds.has(profile.userId)) {
          continue;
        }
        collaboratorByHandle.set(handleRow.name, {
          handle: handleRow.name,
          type: 'member',
          name: `${profile.firstName} ${profile.lastName}`.trim(),
          // A credited MEMBER's face honours their own `photoVisible` toggle,
          // through the shared gate `toMemberRef` uses, so a credit agrees
          // with feed and forum. `CollaboratorView` is a narrower shape than
          // `MemberRef` (it also covers credited personas, which have no
          // profile row), so it calls the gate directly. The persona branch
          // below is unaffected: a persona avatar is the persona's own image,
          // never a member's face.
          avatarUrl: toVisibleAvatarUrl(profile),
          slug: profile.slug,
        });
      } else if (
        handleRow.ownerKind === HandleOwnerKind.Subprofile &&
        handleRow.subprofileId
      ) {
        const persona = subprofileById.get(handleRow.subprofileId);
        // Creditable ONLY when published + unlinked + not private + not
        // removed: a linked persona is nested under its owner (not
        // creditable — see the phase note), a draft doesn't exist publicly
        // yet, a private persona isn't meant to be namelinked from someone
        // else's page, and a removed persona is withheld like every other
        // public read (Personas redesign Phase 1b). No block check on its
        // creator: see `candidateOwnerIds` above.
        if (
          !persona ||
          persona.status !== SubprofileStatus.Published ||
          persona.linkVisibility !== SubprofileLinkVisibility.Unlinked ||
          persona.visibility === SubprofileVisibility.Private ||
          persona.removedAt
        ) {
          continue;
        }
        collaboratorByHandle.set(handleRow.name, {
          handle: handleRow.name,
          type: 'persona',
          name: persona.displayName,
          avatarUrl: toImageUrl(persona.avatarUrl),
          slug: null,
        });
      }
    }

    return collaboratorByHandle;
  }

  // Gathers every item's `collaborators` handles across a set of items (one
  // persona's items, or many personas' items pooled together by a caller
  // like `listMine`/`listForProfile`) into a SINGLE `resolveHandles` call, so
  // a multi-persona read resolves the whole page's collaborators in one
  // batched pass rather than once per persona.
  async resolveCollaboratorsFor(
    viewerId: string,
    items: SubprofileItem[],
  ): Promise<Map<string, CollaboratorView>> {
    const handleNames = items.flatMap((item) => item.collaborators ?? []);
    return this.resolveHandles(handleNames, viewerId);
  }

  async loadItemsFor(ids: string[]): Promise<Map<string, SubprofileItem[]>> {
    const byId = new Map<string, SubprofileItem[]>();
    if (!ids.length) {
      return byId;
    }
    const rows = await this.items.find({
      where: { subprofileId: In(ids) },
    });
    for (const row of rows) {
      const bucket = byId.get(row.subprofileId);
      if (bucket) {
        bucket.push(row);
      } else {
        byId.set(row.subprofileId, [row]);
      }
    }
    return byId;
  }

  // Batches the social-link rows for many subprofiles into ONE query (mirrors
  // `loadItemsFor`) — avoids an N+1 in `listMine`/`listForProfile`.
  async loadSocialLinksFor(
    subprofileIds: string[],
  ): Promise<Map<string, SubprofileSocialLink[]>> {
    const socialLinksBySubprofileId = new Map<string, SubprofileSocialLink[]>();
    if (!subprofileIds.length) {
      return socialLinksBySubprofileId;
    }
    const rows = await this.socialLinks.find({
      where: { subprofileId: In(subprofileIds) },
      order: { position: 'ASC' },
    });
    for (const row of rows) {
      const bucket = socialLinksBySubprofileId.get(row.subprofileId);
      if (bucket) {
        bucket.push(row);
      } else {
        socialLinksBySubprofileId.set(row.subprofileId, [row]);
      }
    }
    return socialLinksBySubprofileId;
  }

  // Batches a per-subprofile social-link COUNT into ONE query (used by
  // `directory`, which only needs the count, not the rows themselves).
  private async loadSocialCountsFor(
    subprofileIds: string[],
  ): Promise<Map<string, number>> {
    const socialCountsBySubprofileId = new Map<string, number>();
    if (!subprofileIds.length) {
      return socialCountsBySubprofileId;
    }
    // Grouped SQL COUNT — one row per persona out of Postgres, rather than
    // pulling every social-link row into the app to tally.
    const rows = await this.socialLinks
      .createQueryBuilder('socialLink')
      .select('socialLink.subprofileId', 'subprofileId')
      .addSelect('COUNT(*)', 'count')
      .where('socialLink.subprofileId IN (:...subprofileIds)', {
        subprofileIds,
      })
      .groupBy('socialLink.subprofileId')
      .getRawMany<{ subprofileId: string; count: string }>();
    for (const row of rows) {
      socialCountsBySubprofileId.set(row.subprofileId, Number(row.count));
    }
    return socialCountsBySubprofileId;
  }

  // Batches distinct content tags per subprofile into ONE query (mirrors
  // `loadSocialCountsFor`) to avoid an N+1 in `directory`. Only items in a
  // section the persona's kind shows contribute, so a section left behind by a
  // kind change never reaches the card. Caps each subprofile's tag list at 12,
  // deduped.
  private async loadContentTagsFor(
    rows: Pick<Subprofile, 'id' | 'kind'>[],
  ): Promise<Map<string, string[]>> {
    const tagsBySubprofileId = new Map<string, string[]>();
    if (!rows.length) {
      return tagsBySubprofileId;
    }
    const rowIds = rows.map((row) => row.id);
    const kindById = new Map(rows.map((row) => [row.id, row.kind]));
    const itemRows = await this.items.find({
      where: {
        subprofileId: In(rowIds),
        section: Not(SubprofileSection.Links),
      },
      select: { subprofileId: true, section: true, tags: true },
    });
    for (const itemRow of itemRows) {
      const kind = kindById.get(itemRow.subprofileId);
      if (!kind || !isSectionVisibleForKind(kind, itemRow.section)) {
        continue;
      }
      const existing = tagsBySubprofileId.get(itemRow.subprofileId) ?? [];
      for (const tag of itemRow.tags ?? []) {
        if (existing.length < 12 && !existing.includes(tag)) {
          existing.push(tag);
        }
      }
      tagsBySubprofileId.set(itemRow.subprofileId, existing);
    }
    return tagsBySubprofileId;
  }

  /**
   * The "At the table" summary for the Quest personas on one directory page,
   * in ONE query that reads only that jsonb key; the directory select leaves
   * `skin_data` out. Values are cleaned by `toCardTableSummary`, so junk
   * stored through the schemaless PATCH never reaches a card.
   */
  private async loadTableSummariesFor(
    rows: Pick<Subprofile, 'id' | 'kind'>[],
  ): Promise<Map<string, CardTableSummary>> {
    const summaries = new Map<string, CardTableSummary>();
    const kindById = new Map(
      rows
        .filter((row) => QUEST_KINDS.has(row.kind))
        .map((row) => [row.id, row.kind]),
    );
    if (kindById.size === 0) return summaries;
    const rawRows = await this.subprofiles
      .createQueryBuilder('sp')
      .select('sp.id', 'id')
      .addSelect(`"sp"."skin_data" -> 'atTheTable'`, 'at_the_table')
      .where('sp.id IN (:...ids)', { ids: [...kindById.keys()] })
      .getRawMany<{ id: string; at_the_table: unknown }>();
    for (const raw of rawRows) {
      const kind = kindById.get(raw.id);
      if (!kind) continue;
      const summary = toCardTableSummary(kind, raw.at_the_table);
      if (summary) summaries.set(raw.id, summary);
    }
    return summaries;
  }
}

/**
 * SEC-03: an UNLINKED persona's page names no member it credits. A credited
 * member's real name, face and profile link on a pseudonymous page tie the
 * pseudonym to the people around it, and the directory card already leaves
 * them out (`isOutboundMemberCredit`). Credited personas stay. A linked
 * persona keeps every resolved credit.
 */
function withoutMemberCreditsWhenUnlinked(
  persona: Pick<Subprofile, 'linkVisibility'>,
  collaboratorsByHandle: Map<string, CollaboratorView>,
): Map<string, CollaboratorView> {
  if (persona.linkVisibility !== SubprofileLinkVisibility.Unlinked) {
    return collaboratorsByHandle;
  }
  return new Map(
    [...collaboratorsByHandle].filter(
      ([, collaborator]) => collaborator.type !== 'member',
    ),
  );
}
