import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ContentModerationService,
  ContentModerationState,
} from '../content-moderation/content-moderation.service';
import { isUniqueViolation } from '../common/db-errors';
import {
  BUSY_THRESHOLD,
  countCommunityTagFacets,
  countCommunityToggleFacets,
  countCommunityTypeFacets,
} from './community-browse-facets';
import { escapeLikeTerm } from '../common/like-escape';
import {
  COMMUNITY_SEARCH_COLUMNS,
  foldedHaystack,
  foldedSearchTerm,
  PROFILE_NAME_SEARCH_COLUMNS,
} from '../search/search-text';
import { checkImageSlot } from '../storage/image-slot/check-image-slot';
import { IMAGE_SLOT_POLICIES } from '../storage/image-slot/image-slot-policy';
import { reportBackgroundError } from '../common/report-background-error';
import { PublicCopySurface } from '../public-copies/entities/public-copy.entity';
import { PublicCopiesService } from '../public-copies/public-copies.service';
import { seedCommunityBadgeStarters } from '../community-badges/community-badge-starters';
import { CommunityNameMarksService } from '../community-badges/community-name-marks.service';
import { nameMarksFor } from '../community-badges/community-badge-response';
import { ConnectionsService } from '../connections/connections.service';
import {
  DataSource,
  EntityManager,
  In,
  IsNull,
  MoreThan,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { MemberLookup, MemberRef } from '../common/member-ref';
import {
  DEFAULT_LIST_LIMIT,
  normalizePage,
  paginate,
  Paginated,
} from '../common/pagination';
import { allocateUniqueSlug, slugify } from '../common/slug.util';
import { MediaCropService } from '../media-crops/media-crops.service';
import { knownCommunityTags } from './community-tags';
import { isGatedTier, membersOnlyException } from './community-gate';
import {
  enforceCommunityAct,
  isCommunityOwnerOfRecord,
  isRoleInTier,
  ROSTER_TIER_ROLES,
} from './community-act-gate';
import { communityRefusal } from './community-refusals';
import { knownLanguages } from '../profiles/languages';
import { toStoredPlainTextOrNull } from './community-plain-text';
import { Profile } from '../users/entities/profile.entity';
import { User, UserStatus } from '../users/entities/user.entity';
import { NotificationType } from '../notifications/entities/notification.entity';
import { AdminQueueNotificationsService } from '../admin-queue-notifications/admin-queue-notifications.service';
import { AdminQueueKey } from '../admin-queue-notifications/admin-queue.registry';
import { NotificationsService } from '../notifications/notifications.service';
import { CommunityAutoFreezeService } from './community-auto-freeze.service';
import { CommunityGovernanceLogService } from './community-governance-log.service';
import { GovernanceLogAction } from './entities/community-governance-log.entity';
// Entity-only import (no provider, no module edge), so this stays a plain
// table join in `myCommunities` and creates no dependency cycle with
// MembershipCardsModule, which already depends on this module.
import {
  CardIssuerType,
  CommunityCard,
} from '../membership-cards/entities/community-card.entity';
import {
  CommunityCardDTO,
  CommunityDetailDTO,
  CommunityJoinRequestDTO,
  CommunityBrowseFacetCounts,
  CommunityStats,
  JoinRequestApplicantContext,
  JoinResultDTO,
  MemberRoleDTO,
  MyCommunityDTO,
  RosterEntryDTO,
  SubcommunityDetailContext,
  toCommunityCard,
  toCommunityDetail,
  toJoinRequestDTO,
  toRosterEntry,
} from './community-response';
import {
  CommunitySetupChecklistCounts,
  isSetupChecklistViewer,
  MARK_SETUP_CHECKLIST_DISMISSED_SQL,
  setupChecklistUnavailableForSpacesError,
} from './community-setup-checklist';
import {
  ACCOUNT_REMOVED,
  AccountRemovedEvent,
} from '../ban-evasion/ban-evasion.events';
import { RemovalKind } from '../ban-evasion/entities/removed-account-signal.entity';
import {
  banExpiryFromDays,
  resolveRuleSnapshot,
} from './community-bans-response';
import { CommunityBanRatificationService } from './community-ban-ratification.service';
import { COMMUNITY_BAN_UNRATIFIED_FALLBACK_DAYS } from './community-ban-ratification-window';
import {
  CommunityRemovalOutcomeDTO,
  toCommunityRemovalOutcomeDTO,
} from './community-ban-ratifications-response';
import {
  COMMUNITY_BAN_AUDIT_ACTION,
  COMMUNITY_REMOVAL_AUDIT_ACTION,
} from './community-governance-log.service';
import { CommunityBan } from './entities/community-ban.entity';
import { CommunityBanRatification } from './entities/community-ban-ratification.entity';
import { CommunityGivingMethod } from './entities/community-giving-method.entity';
import {
  CommunityInvite,
  CommunityInviteStatus,
} from './entities/community-invite.entity';
import {
  CommunityJoinRequest,
  CommunityJoinRequestDeclineKind,
  CommunityJoinRequestInvolvement,
  JoinRequestStatus,
} from './entities/community-join-request.entity';
import { CommunityTagRequest } from './entities/community-tag-request.entity';
import { CreateCommunityTagRequestDto } from './dto/create-community-tag-request.dto';
import { ListJoinRequestsQuery } from './dto/list-join-requests.query';
import {
  CommunityTagRequestResponseDTO,
  CommunityTagRequestsResponseDTO,
  toCommunityTagRequestResponse,
  toCommunityTagRequest,
} from './community-tag-request-response';
import {
  communityTakedownProbe,
  resolveStaffCommunityForRead,
} from './community-staff-access';
import { CommunityMembershipService } from './community-membership.service';
import { CommunityBanEvasionService } from '../ban-evasion/community-ban-evasion.service';
import { BlockFilterService } from '../social/block-filter.service';
import { findLivePendingInvite } from './community-invite-liveness';
import {
  bookClubNowReadingRequiredError,
  CommunityKindFilter,
  isBookClub,
} from './community-kind';
import { assertCommunityInteriorReadable } from './community-read-gate';
import { SubcommunityCascadeService } from './subcommunity-cascade.service';
import {
  isSpaceVisibleTo,
  isTierAtLeastAsStrict,
  PARENT_MEMBERSHIP_REQUIRED_CODE,
  SUBCOMMUNITY_TIER_TOO_OPEN_CODE,
  ofKind,
  TIER_STRICTNESS,
  topLevelOnly,
} from './subcommunity-rules';
import {
  CommunityMember,
  RosterRole,
} from './entities/community-member.entity';
import {
  CommunityMemberJoinedEvent,
  CommunityMemberLeftEvent,
  COMMUNITY_MEMBER_JOINED,
  COMMUNITY_MEMBER_LEFT,
} from './community.events';
import { CommunityPost } from './entities/community-post.entity';
import { CommunityPostReply } from './entities/community-post-reply.entity';
import {
  AccessTier,
  Community,
  CommunityFrozenReason,
  CommunityKind,
  CommunityType,
} from './entities/community.entity';
import {
  COMMUNITY_OWNERSHIP_OFFER_TTL_DAYS,
  CommunityOwnershipOffer,
  CommunityOwnershipOfferStatus,
} from './entities/community-ownership-offer.entity';
import {
  COMMUNITY_OWNERSHIP_OFFER_CODES,
  CommunityOwnershipOfferDTO,
  effectiveOfferStatus,
  toCommunityOwnershipOfferDTO,
} from './community-ownership-offer-response';
import { communityMemberNotOnRosterError } from './community-roster-errors';

// Comma-separated query param -> trimmed, non-empty values. Mirrors
// `ProfilesService`'s file-local helper of the same name/shape.
function csv(raw: string | undefined): string[] {
  return raw
    ? raw
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean)
    : [];
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const EMPTY_STATS: CommunityStats = {
  memberCount: 0,
  activeThisWeek: 0,
  postsThisWeek: 0,
};

// `suggestedCommunities` caps its result the same way `relatedCommunities`
// caps at 4 — a short shelf, not a browse list.
const SUGGESTED_COMMUNITIES_LIMIT = 6;

const DAY_MS = 24 * 60 * 60 * 1000;

// How long a declined applicant waits before they may apply again, one wait
// per kind of "no" (see `CommunityJoinRequestDeclineKind`).
//
// `not_now` is a timing answer, so the wait is short: a month is long enough
// that whatever made this a bad moment (a full intake, a pause before an
// event) has plausibly moved on, and short enough that the invitation to come
// back is a real one.
const REAPPLY_WAIT_DAYS_NOT_NOW = 30;
// `not_a_fit` is an answer about fit, so the wait is half a year: reapplying
// should mean something has genuinely changed rather than the applicant
// simply trying the door again. It is still a wait, never a permanent bar. A
// permanent bar is a ban (`community_bans`), which is a different decision.
const REAPPLY_WAIT_DAYS_NOT_A_FIT = 180;

// Cap on the free-text roster search term, so a pathological LIKE pattern
// cannot be handed to Postgres. Matches `ListCommunitiesQuery.q`'s own limit.
const ROSTER_SEARCH_MAX_LENGTH = 200;

// The discover filter and global search match one accent-folded blob over a
// community's name, tagline and purpose, so "Principe Real" finds "Príncipe
// Real". Snake_case DB columns under the `c` alias both queries use.
const COMMUNITY_SEARCH_HAYSTACK = foldedHaystack('c', COMMUNITY_SEARCH_COLUMNS);

// The roster search haystack: a member's first name, last name and handle
// concatenated, so a full name typed as "joao silva" matches across the two
// name columns and "Joao" finds "João". Aliased `rp` inside the EXISTS below.
const ROSTER_SEARCH_HAYSTACK = foldedHaystack(
  'rp',
  PROFILE_NAME_SEARCH_COLUMNS,
);

// Postgres unique-violation SQLSTATE. TypeORM surfaces it either directly on
// the QueryFailedError or on the wrapped driverError depending on the path.
// Mirrors `EventsService`'s identical helper (file-local there too, not
// shared/exported — kept consistent with that precedent).
export interface CreateCommunityInput {
  name: string;
  purpose: string;
  type: CommunityType;
  whoFor: string;
  accessTier: AccessTier;
  // Only decides visibility for a `public` community. For every other tier
  // the tier itself closes the roster to a non-member outright (see
  // `isGatedTier` and `roster()`'s tier gate), so this flag is the `public`
  // tier's own roster switch, not a standalone gate.
  rosterVisible: boolean;
  features: string[];
  rules: string[];
  tagline: string;
  tags?: string[]; // curated ids from COMMUNITY_TAGS; defaults to [] when omitted
  coverImageUrl?: string | null; // storage key / https URL / '' to clear
  avatarImageUrl?: string | null; // same convention as coverImageUrl
  welcomeMessage?: string | null; // plain text, sanitized on write
  city?: string | null; // plain text, sanitized on write
  area?: string | null; // plain text, sanitized on write
  isOnline?: boolean; // defaults to false when omitted
  languages?: string[]; // codes from LANGUAGE_CODES; defaults to [] when omitted
  nowReading?: string | null; // a book club's current book, sanitized on write
  kind?: CommunityKind; // defaults to community
  // Owner-level opt-in to a signed-out teaser. Only ever true while
  // `accessTier` is `public` or `request`; see `assertPublicListingAllowed`.
  isPubliclyListed?: boolean;
  handle: string; // desired slug
  // Member slugs -> sent a CommunityInviteReceived notification carrying
  // `proposedRole: 'mod'`. NOT a roster add: nobody is made a moderator
  // without consent (see `resolveInvitees`).
  stewards?: string[];
  // Member slugs -> sent a CommunityInviteReceived notification, never
  // force-added to the roster (see `resolveInvitees`)
  invites?: string[];
}

// `handle` only ever applies at creation time (spec: "handle ignored on
// patch"). `stewards`/`invites` are creation-time invitations with no
// PATCH-time re-send semantics either. `kind` is fixed at creation too. All
// four are omitted from the input type AND from `UpdateCommunityDto`, so
// sending one is a 400 that names the field rather than a silent drop the
// client reads as success (BE-COM-22).
// `setupChecklistDismissed` is staff state handled outside the settings diff:
// it writes through `MARK_SETUP_CHECKLIST_DISMISSED_SQL` and logs nothing.
export type UpdateCommunityInput = Partial<
  Omit<CreateCommunityInput, 'handle' | 'stewards' | 'invites' | 'kind'>
> & { setupChecklistDismissed?: true };

// 'discover' lists every community the viewer may see (their own included),
// 'mine' lists only the ones they are on the roster of, and 'not_joined' lists
// the discover pool minus every community they are on the roster of.
export type CommunityListFilter = 'discover' | 'mine' | 'not_joined';

// 'active' used to be left out because ranking by liveliness meant an
// aggregate join/subquery across `community_posts` evaluated for the WHOLE
// filtered set before pagination, with no index to make it cheap. The
// denormalized counter that comment asked for now exists:
// `communities.active_this_week`, refreshed hourly by
// `CommunityActivityCounterService` and indexed
// (`IDX_communities_active_this_week`), so the sort is a plain indexed
// ORDER BY and the frontend can stop draining every page of the directory to
// the browser to compute it.
export type CommunityListSort = 'newest' | 'name' | 'active';

export interface CommunityListQuery {
  filter?: CommunityListFilter;
  // Which kind the listing returns. Absent lists communities only, so book
  // clubs stay out of every community grid; `any` keeps both kinds.
  kind?: CommunityKindFilter;
  type?: CommunityType;
  access?: AccessTier;
  page?: number;
  // Free-text search over name/tagline/purpose, ANDed with `type`/`access`/
  // `filter`. Mirrors `searchByText`'s accent-folded clause, applied inline so
  // it composes with the rest of `list()`'s query and reuses its
  // pagination/stats/role hydration path.
  q?: string;
  // Defaults to 'newest' (the pre-existing, unparametrized behavior) when
  // omitted — see `list()`'s `ORDER BY`.
  sort?: CommunityListSort;
  // Comma-separated curated tag ids, e.g. ?tags=trans-nonbinary,game-night.
  // Filters `communities.tags` via array overlap (`&&`), same shape as
  // `ProfilesService.searchMembers`'s `?tags=` filter over `profiles.tags`.
  // Unknown ids are dropped before the query runs; see COMMUNITY_TAGS.
  tags?: string;
  // Exact, case-insensitive match on `communities.city`.
  city?: string;
  // One code from LANGUAGE_CODES; matches when `communities.languages`
  // CONTAINS it (array overlap, the same operator `tags` uses).
  language?: string;
  // Matches `communities.is_online`. Undefined applies no filter, so both
  // `true` and `false` are real, expressible answers.
  online?: boolean;
  // `true` narrows to communities at or above `BUSY_THRESHOLD` active members
  // this week. One-way on purpose, unlike `online`: "quiet this week" is not a
  // thing anyone browses for, so `false` and absent are the same answer.
  //
  // Server-side because `communities.active_this_week` is a denormalised,
  // indexed counter — the frontend used to drain every remaining page into the
  // browser to apply this cut itself.
  busy?: boolean;
}

/** Body of `freeze`. `note` is the moderator's optional short PUBLIC line
 *  explaining the pause, stored in `communities.frozen_note` and cleared by
 *  `unfreeze`. Absent on a client that predates it, and on every automatic
 *  freeze (which has no human author to write one). */
export interface FreezeCommunityInput {
  note?: string | null;
}

export interface JoinCommunityInput {
  note?: string;
  involvement?: CommunityJoinRequestInvolvement;
  acceptedRulesVersion?: number;
}

export type JoinRequestAction = 'approve' | 'decline';

/** The decline half of a triage call. Both fields are absent on approve, and
 * both may be absent on a decline from a client that predates them. */
export interface TriageJoinRequestInput {
  action: JoinRequestAction;
  declineKind?: CommunityJoinRequestDeclineKind;
  declineReason?: string;
}

/** Options of `removeMember`. `allowReturn` opts OUT of the ban a removal
 * writes by default; it is ignored for a self-leave. `reason` is stored on
 * the ban row, shown on the mod panel, carried into the governance log, and
 * sent to the removed member.
 *
 * `banDays` makes the bar temporary. ABSENT MEANS "PERMANENT, PENDING A SECOND
 * SIGNATURE" (PRD-25): a 30-day bar takes effect at once and a hold opens for
 * a second owner, co-owner or moderator to make it permanent, or for a
 * community with no second eligible signatory, the 30-day bar is the whole of
 * it. `ruleIndex` cites one of the
 * community's own house rules, 0-based into `Community.rules`; the server
 * snapshots the version and wording alongside it so the citation survives a
 * later rules rewrite. Both are ignored when no ban is written at all. */
export interface RemoveMemberOptions {
  allowReturn?: boolean;
  reason?: string;
  banDays?: number;
  ruleIndex?: number;
}

/** The only roles `setMemberRole` can assign — `owner` is not grantable here
 * (ownership moves through an accepted `offerOwnership`; see `UpdateCommunityMemberRoleDto`).
 * `co_owner` is grantable, by the owner alone. */
export type AssignableRole =
  RosterRole.Member | RosterRole.Mod | RosterRole.CoOwner;

@Injectable()
export class CommunitiesService {
  constructor(
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunityMember)
    private readonly members: Repository<CommunityMember>,
    @InjectRepository(CommunityPost)
    private readonly posts: Repository<CommunityPost>,
    @InjectRepository(CommunityPostReply)
    private readonly replies: Repository<CommunityPostReply>,
    @InjectRepository(CommunityJoinRequest)
    private readonly joinRequests: Repository<CommunityJoinRequest>,
    @InjectRepository(CommunityTagRequest)
    private readonly tagRequests: Repository<CommunityTagRequest>,
    // Written by `removeMember` (a removal bars the return by default) and
    // read by `join` before any other gate. Only the WRITE and the enforcing
    // READ live here; listing and lifting bans is a separate surface.
    @InjectRepository(CommunityBan)
    private readonly bans: Repository<CommunityBan>,
    // The DOOR GATE for the `private` and `invite` tiers (PRD-140, PRD-141).
    // `getBySlug` reads it to decide whether a non-member may see a private
    // community at all, and `join` reads it to decide whether they may come
    // in. Written by `CommunityInvitesService` and, at founding time, by
    // `create` below. Never a roster add: see `CommunityInvite`'s docstring.
    @InjectRepository(CommunityInvite)
    private readonly invites: Repository<CommunityInvite>,
    // Counted by `buildDetail` for `CommunityDetailDTO.givingMethodCount`.
    @InjectRepository(CommunityGivingMethod)
    private readonly givingMethods: Repository<CommunityGivingMethod>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    // For the house-account guardrail on `offerOwnership` (a `User.isSystem`
    // account can never be handed a community). The repo is available via
    // `UsersModule`'s exported `TypeOrmModule` (no extra `forFeature` needed).
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly contentModeration: ContentModerationService,
    private readonly notifications: NotificationsService,
    // `suggestedCommunities`'s social-graph signal: the viewer's accepted
    // connections. See that method's doc comment for why connections (not
    // tags) is the real signal here.
    private readonly connectionsService: ConnectionsService,
    // Batched crop lookup (`MediaCropService.getMany`) for `coverImageUrl`'s
    // sibling `coverCrop`.
    private readonly mediaCropService: MediaCropService,
    // Governance audit trail (`community_governance_log`) — every roster/
    // lifecycle action this service performs (role change, removal,
    // ownership transfer, archive, freeze/unfreeze) writes one entry.
    private readonly governanceLog: CommunityGovernanceLogService,
    // The freeze side of `unfreeze`'s gate: an AUTOMATIC freeze may only be
    // lifted once this service's own open-report count for the community
    // reaches zero (BE-COM-04). Same provider, same module — no cycle
    // (`CommunityAutoFreezeService` depends only on repos, the governance log
    // and notifications).
    private readonly autoFreeze: CommunityAutoFreezeService,
    // Fires `COMMUNITY_MEMBER_JOINED`/`COMMUNITY_MEMBER_LEFT` off every roster
    // add/remove path below, for `MembershipCardListener` (membership cards)
    // to keep a community's card programme in step with who is actually on
    // the roster. Same fire-and-forget `emit` idiom as `COMMUNITY_POST_CREATED`
    // in `CommunityPostsService`.
    private readonly eventEmitter: EventEmitter2,
    // PRD-25. A removal that bars the return FOREVER now opens a hold for a
    // second owner, co-owner or moderator to sign. Same provider, same module,
    // no cycle: `CommunityBanRatificationService` depends only on repositories,
    // the governance log and notifications, and never on this service.
    private readonly banRatifications: CommunityBanRatificationService,
    // Tells whoever works the community-tag-request queue that a new
    // suggestion landed (`createTagRequest` below).
    private readonly adminQueueNotifications: AdminQueueNotificationsService,
    // Effective roles: a space's role is resolved against its parent's roster
    // too (parent staff inherit standing inside every space of the parent).
    // Every role gate in this service reads through it.
    private readonly membership: CommunityMembershipService,
    // Writes a parent's leave, ban, freeze, archive and tier change onto its
    // spaces inside the caller's transaction.
    private readonly subcommunityCascade: SubcommunityCascadeService,
    // ENG-428. The one-bit "does this joiner correlate with somebody THIS
    // community banned" answer `join` reads before an instant admission.
    // Never throws: a correlation outage answers false and the door behaves
    // as it did before the check existed.
    private readonly communityBanEvasion: CommunityBanEvasionService,
    // `roster` hides members blocked either way from a viewer who is not on
    // the community's staff. Exported by `SocialModule`, which this module
    // already imports for the post feeds.
    private readonly blockFilter: BlockFilterService,
    // Flair and the recent-gift mark for roster rows, read in one query per
    // page.
    private readonly nameMarks: CommunityNameMarksService,
    // Members-only images: the signed-out teaser emits public copies of the
    // cover and avatar. `update` drops a copy once its source is replaced or
    // the community stops being publicly listed, so it goes before the
    // nightly prune. Hygiene only: the files route already stops serving it.
    private readonly publicCopies: PublicCopiesService,
  ) {}

  private readonly logger = new Logger(CommunitiesService.name);

  // A community is taken down under the `community` taxonomy code, keyed by its
  // slug (matching the report `subjectId`).
  private static readonly SUBJECT_TYPE = 'community';

  /**
   * THE COMMUNITY PERMISSION MODEL, in one place, so the next reader does not
   * have to re-derive it from a dozen role comparisons.
   *
   * There are three tiers, and every check in this file is one of them:
   *
   *  1. `isStaffRole` (owner, co-owner, mod) is the MODERATION gate. It is
   *     what lets someone see an archived or moderated community, freeze and
   *     unfreeze it, edit its settings, triage join requests, and remove a
   *     plain member.
   *  2. `isOwnerLevelRole` (owner, co-owner) is the GOVERNANCE gate. It is
   *     what the owner alone used to hold: changing `accessTier` and
   *     `rosterVisible` (the community's privacy promise), and acting on a
   *     moderator (removing one, or changing their role). Handing those to a
   *     trusted second person is the entire point of the co-owner role.
   *  3. `isCommunityOwnerOfRecord` (`community-act-gate.ts`, which reads
   *     `Community.ownerId`, the owner of record) is the one OWNER-ONLY
   *     check; `assertOwner` throws on it. Roster roles never decide it.
   *     Exactly three powers stay here and a co-owner never reaches them:
   *     transferring ownership, archiving the community, and changing or
   *     removing an owner or a co-owner. Those three are the ones that decide
   *     who the owner is or whether the community continues to exist, so a
   *     co-owner can neither promote themselves out of the owner's reach nor
   *     unseat the person who granted them the role.
   *
   * `Community.ownerId` still holds exactly one accountable owner of record.
   * A co-owner is never the community's owner, and promoting one is still an
   * explicit ownership transfer.
   *
   * Tiers 1 and 2 read their roles from `community-act-gate.ts`.
   */
  private static isStaffRole(role: RosterRole | null): boolean {
    return isRoleInTier(role, 'staff');
  }

  /** Tier 2 of the model above: owner-level powers, held by the owner and by
   *  a co-owner. See `isStaffRole`'s comment for the full matrix. */
  private static isOwnerLevelRole(role: RosterRole | null): boolean {
    return isRoleInTier(role, 'ownerLevel');
  }

  /**
   * Whether a community at this access tier may be publicly listed at all
   * (`Community.isPubliclyListed`, the signed-out teaser).
   *
   * Only `public` and `request` qualify. An `invite` or `private` community
   * is one whose very existence is not meant to be findable by a stranger, so
   * "listed but invite-only" is a contradiction rather than a configuration.
   * Both write paths lean on this: `create`/`update` refuse to set the flag
   * true at a disqualifying tier, and `update` forces it back to false when
   * the tier itself moves to one.
   */
  private static isPublicListingAllowedAtTier(tier: AccessTier): boolean {
    return tier === AccessTier.Public || tier === AccessTier.Request;
  }

  /** 400 rather than a silent drop: a client that asked to be listed and was
   *  quietly left unlisted would show the owner a switch that lies. */
  private static assertPublicListingAllowed(tier: AccessTier): void {
    if (!CommunitiesService.isPublicListingAllowedAtTier(tier)) {
      throw communityRefusal('COMMUNITY_LISTING_NEEDS_OPEN_TIER');
    }
  }

  // Excludes moderator-taken-down communities from a browse/search query, in
  // the query itself so the paginated `total` stays consistent with the rows
  // returned. A community's own owner/mod (`m.role`) still sees it — the
  // moderated-away card is withheld from members and non-members only. Assumes
  // the querybuilder has joined `CommunityMember` as `m` on the viewer (both
  // `list` and `searchByText` do).
  private excludeModeratedCommunities(
    communitiesQuery: SelectQueryBuilder<Community>,
  ): void {
    communitiesQuery.andWhere(
      `(NOT EXISTS (
          SELECT 1 FROM "content_moderation" "cm"
          WHERE "cm"."subject_type" = :communitySubjectType
            AND "cm"."subject_id" = c.slug
            AND ("cm"."hidden_at" IS NOT NULL OR "cm"."removed_at" IS NOT NULL)
        ) OR m.role IN (:...communityStaffRoles))`,
      {
        communitySubjectType: CommunitiesService.SUBJECT_TYPE,
        communityStaffRoles: ROSTER_TIER_ROLES.staff,
      },
    );
  }

  async create(
    ownerId: string,
    dto: CreateCommunityInput,
  ): Promise<CommunityDetailDTO> {
    // Refused before anything is written: a community created `invite` or
    // `private` can never be publicly listed, exactly as `update` enforces.
    if (dto.isPubliclyListed) {
      CommunitiesService.assertPublicListingAllowed(dto.accessTier);
    }
    // The cover and avatar are served by public photo reference, which 404s
    // any key outside `isPublicPhotoKey`. Nothing is stored yet, so every
    // such key is refused with its reason code before anything is written
    // (`public-photo-unchecked-owner`: the interceptor already ran the strict
    // ownership rule on this request).
    checkImageSlot(
      ownerId,
      dto.coverImageUrl,
      [],
      IMAGE_SLOT_POLICIES['public-photo-unchecked-owner'],
    );
    checkImageSlot(
      ownerId,
      dto.avatarImageUrl,
      [],
      IMAGE_SLOT_POLICIES['public-photo-unchecked-owner'],
    );

    // A book club exists for its book, so one saved with no book (or only
    // markup) is refused with its reason code before anything is written.
    if (
      (dto.kind ?? CommunityKind.Community) === CommunityKind.BookClub &&
      toStoredPlainTextOrNull(dto.nowReading) === null
    ) {
      throw bookClubNowReadingRequiredError();
    }

    // Resolved BEFORE the create transaction opens: neither list writes
    // anything any more (see `resolveInvitees`), so there is no reason to
    // re-resolve them on each retry of that transaction.
    const { stewardUserIds, invitedUserIds } = await this.resolveInvitees(
      ownerId,
      dto.stewards ?? [],
      dto.invites ?? [],
    );

    const saved = await this.createWithUniqueRef(ownerId, dto);

    // The owner's own roster row is written inside `createWithUniqueRef`'s
    // transaction (see that method) — this fires only after it has
    // committed, same "after the create transaction has committed" timing as
    // `notifyInvitees` below.
    this.eventEmitter.emit(COMMUNITY_MEMBER_JOINED, {
      communityId: saved.id,
      userId: ownerId,
    } satisfies CommunityMemberJoinedEvent);

    // The durable half of every founding-time invitation, written BEFORE the
    // bells that announce them (PRD-140). Without these rows a community
    // founded `private` could never gain a second member: its invitees tapped
    // a notification, `getBySlug` 404ed them, and the room stayed a roster of
    // one. Stewards are invited on the same footing, since being asked to
    // moderate is no use to somebody who cannot reach the community. Neither
    // list is a roster add: see `resolveInvitees`.
    await this.recordInvites(saved.id, ownerId, [
      ...invitedUserIds,
      ...stewardUserIds,
    ]);

    // Best-effort, after the create transaction has committed — see
    // `notifyInvitees`.
    await this.notifyInvitees(saved, ownerId, invitedUserIds, stewardUserIds);

    // The creator is always 'owner' right after creation — skip the extra
    // roster lookup `buildDetail` would otherwise do.
    return this.buildDetail(saved, ownerId, RosterRole.Owner);
  }

  // The slug pre-check can lose a race to a concurrent create landing between
  // the read and this INSERT; the unique index on `slug` is the real backstop
  // and turns that race into a 23505. A 23505 aborts the whole transaction
  // (Postgres poisons it on any statement error), so the retry has to re-run
  // the *entire* transaction with a freshly allocated slug, not just the
  // failed insert. Mirrors `EventsService.saveWithUniqueSlug`'s retry loop,
  // generalized from a single `.save()` to the whole create transaction.
  //
  // `ref` no longer participates in that race at all: it comes from the
  // `communities_ref_seq` sequence (BE-COM-23), which is concurrency-safe by
  // construction.
  private async createWithUniqueRef(
    ownerId: string,
    dto: CreateCommunityInput,
  ): Promise<Community> {
    const MAX_ATTEMPTS = 5;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const slug = await allocateUniqueSlug(
        slugify(dto.handle, 'community'),
        (s) => this.communities.exists({ where: { slug: s } }),
      );

      try {
        return await this.dataSource.transaction(async (manager) => {
          const communitiesRepo = manager.getRepository(Community);
          const membersRepo = manager.getRepository(CommunityMember);

          // Sequential ref (`QP-C-0004`, ...), per the brief — allocated from
          // `communities_ref_seq`
          // (`1793620200000-AddCommunitiesRefSequence`) rather than
          // `COUNT(*) + 1` (BE-COM-23). `nextval` never hands the same number
          // to two concurrent creates, and it is independent of how many rows
          // exist, so a hard-deleted community can no longer make every future
          // create collide on `UQ_communities_ref`.
          //
          // The trade-off is gaps: sequence advancement is deliberately not
          // rolled back, so a create that fails after this point burns its
          // number. A ref is an opaque handle, not a count of communities.
          //
          // `nextval` returns bigint, which the pg driver hands back as a
          // string — `padStart` takes it as-is, no Number round-trip.
          const [refRow] = await manager.query<{ refNumber: string }[]>(
            `SELECT nextval('communities_ref_seq') AS "refNumber"`,
          );
          // `nextval` always returns exactly one row, but the destructure is
          // typed as possibly-undefined, and silently falling back to a
          // hardcoded ref would reintroduce the collision this sequence
          // exists to prevent. Fail instead.
          if (!refRow) {
            throw new Error('communities_ref_seq returned no row');
          }
          const ref = `QP-C-${refRow.refNumber.padStart(4, '0')}`;

          const community = await communitiesRepo.save(
            communitiesRepo.create({
              slug,
              name: dto.name,
              purpose: dto.purpose,
              type: dto.type,
              whoFor: dto.whoFor,
              tagline: dto.tagline,
              accessTier: dto.accessTier,
              rosterVisible: dto.rosterVisible,
              features: dto.features,
              rules: dto.rules,
              tags: dto.tags ?? [],
              coverImageUrl: dto.coverImageUrl ?? null,
              avatarImageUrl: dto.avatarImageUrl || null,
              // Free text from a member-facing form: stripped of markup once,
              // here at the write boundary, so no render site has to. An
              // empty result stores as NULL rather than an empty string.
              welcomeMessage: toStoredPlainTextOrNull(dto.welcomeMessage),
              city: toStoredPlainTextOrNull(dto.city),
              area: toStoredPlainTextOrNull(dto.area),
              isOnline: dto.isOnline ?? false,
              languages: dto.languages ?? [],
              nowReading: toStoredPlainTextOrNull(dto.nowReading),
              kind: dto.kind ?? CommunityKind.Community,
              // A book club never hosts spaces, so every create stores the
              // switch off and the admin space-request queue has nothing to
              // approve for one.
              allowsSubcommunities: false,
              // Guarded against the tier above (see
              // `assertPublicListingAllowed`), and off unless the creator
              // deliberately asked for it.
              isPubliclyListed: dto.isPubliclyListed ?? false,
              ownerId,
              ref,
            }),
          );

          // The creator's own roster row is the ONLY membership this
          // transaction writes. `stewards`/`invites` are both invitations now
          // (see `resolveInvitees`), never consent-less roster adds.
          await membersRepo.save(
            membersRepo.create({
              communityId: community.id,
              userId: ownerId,
              role: RosterRole.Owner,
            }),
          );

          // The four starter badges ride the create transaction. Spaces are
          // created by `SubcommunitiesService` and never seeded.
          await seedCommunityBadgeStarters(manager, community.id);

          return community;
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          if (attempt < MAX_ATTEMPTS) {
            // Lost the ref/slug race — recompute both and retry a fresh
            // transaction (the aborted one can't be resumed).
            continue;
          }
          throw communityRefusal('COMMUNITY_REF_UNAVAILABLE');
        }
        throw err;
      }
    }
    // Unreachable: the loop either returns a saved community or throws above.
    throw communityRefusal('COMMUNITY_REF_UNAVAILABLE');
  }

  /**
   * The browse WHERE clause: the viewer's visibility gates plus every
   * `GET /communities` filter, as a query builder with no ordering and no
   * pagination.
   *
   * Returns a FRESH builder every call — the page read and the facet read both
   * mutate what they are handed, so they cannot share one.
   *
   * `skip` lifts one filter group so that group's own availability counts can
   * be taken from everything else (the member directory's
   * `directoryBaseQuery(q, viewer, skip)` is the same contract).
   */
  private browseBaseQuery(
    viewerId: string,
    query: CommunityListQuery,
    // Which filter group's own predicate to leave OFF, so this query can be
    // reused to count that group's facets. 'toggles' lifts BOTH scalar toggles
    // (`access` and `busy`) at once — `countCommunityToggleFacets` re-applies
    // the other one inline, which costs one scan for two numbers rather than a
    // lifted base and a scan per toggle. 'type' lifts the category filter for
    // `countCommunityTypeFacets`.
    skip?: 'tags' | 'toggles' | 'type',
  ): SelectQueryBuilder<Community> {
    const filter = query.filter ?? 'discover';

    const communitiesQuery = this.communities.createQueryBuilder('c');

    if (filter === 'mine') {
      communitiesQuery.innerJoin(
        CommunityMember,
        'm',
        'm.community_id = c.id AND m.user_id = :viewerId',
        { viewerId },
      );
    } else if (filter === 'not_joined') {
      // 'not_joined' is the discover pool minus the viewer's own roster rows.
      // The same LEFT JOIN as discover keeps the `m.community_id = c.id AND
      // m.user_id = :viewerId` condition the membership indexes serve, and
      // `m.user_id IS NULL` keeps only the communities with no match. A
      // non-member never sees a private community, so the tier gate is plain.
      communitiesQuery
        .leftJoin(
          CommunityMember,
          'm',
          'm.community_id = c.id AND m.user_id = :viewerId',
          { viewerId },
        )
        .andWhere('m.user_id IS NULL')
        .andWhere('c.access_tier != :privateTier', {
          privateTier: AccessTier.Private,
        });
    } else {
      // 'discover' — a LEFT JOIN so a non-member row still surfaces (as long
      // as it isn't private); a member always sees their own communities
      // regardless of tier.
      communitiesQuery
        .leftJoin(
          CommunityMember,
          'm',
          'm.community_id = c.id AND m.user_id = :viewerId',
          { viewerId },
        )
        .andWhere('(c.access_tier != :privateTier OR m.user_id = :viewerId)', {
          privateTier: AccessTier.Private,
          viewerId,
        });
    }

    if (skip !== 'type' && query.type) {
      communitiesQuery.andWhere('c.type = :type', { type: query.type });
    }
    if (skip !== 'toggles' && query.access) {
      communitiesQuery.andWhere('c.access_tier = :access', {
        access: query.access,
      });
    }
    if (query.q) {
      // ANDed onto the existing filters (not a replacement) — mirrors
      // `searchByText`'s accent-folded clause over the same three columns.
      const pattern = `%${escapeLikeTerm(query.q)}%`;
      communitiesQuery.andWhere(
        `${COMMUNITY_SEARCH_HAYSTACK} LIKE ${foldedSearchTerm('qPattern')} ESCAPE '\\'`,
        { qPattern: pattern },
      );
    }
    // Exact city match, case-insensitively, so "Lisbon" and "lisbon" are the
    // same place. `LOWER()` on both sides means the plain btree
    // `IDX_communities_city` cannot serve this predicate; a functional index
    // on `LOWER(city)` is the follow-up if the filter ever gets hot, and that
    // needs a migration this task does not own.
    if (query.city) {
      communitiesQuery.andWhere('LOWER(c.city) = LOWER(:city)', {
        city: query.city,
      });
    }
    // Language filter: the community's `languages` array must CONTAIN the
    // requested code. Array overlap (`&&`) against the GIN-indexed column
    // (`IDX_communities_languages`), the same operator and shape the tag
    // filter below uses. An unknown code cannot match anything, so it matches
    // nothing rather than quietly returning the unfiltered list.
    if (query.language) {
      const languages = knownLanguages([query.language]);
      if (!languages.length) {
        communitiesQuery.andWhere('1 = 0');
      } else {
        communitiesQuery.andWhere('c.languages && :languages', { languages });
      }
    }
    // Both directions are real answers here: `false` narrows to communities
    // that meet in person, it does not mean "no filter" (see
    // `ListCommunitiesQuery.online`).
    if (query.online !== undefined) {
      communitiesQuery.andWhere('c.is_online = :isOnline', {
        isOnline: query.online,
      });
    }
    // "Busy this week", straight off the indexed `active_this_week` counter
    // (`IDX_communities_active_this_week`). Lifted with the access filter when
    // this query is the one counting the toggle facets.
    if (skip !== 'toggles' && query.busy) {
      communitiesQuery.andWhere('c.activeThisWeek >= :busyThreshold', {
        busyThreshold: BUSY_THRESHOLD,
      });
    }
    // Curated tag filter. Plain array-overlap against the GIN-indexed
    // `communities.tags` (see `AddCommunityTags`), same shape as
    // `ProfilesService.searchMembers`'s `?tags=`/`?disciplines=` filters.
    // Unknown ids are dropped; if EVERY id was unknown the caller asked for a
    // tag that cannot exist, so match nothing rather than silently returning
    // the unfiltered list.
    // Lifted entirely when this query is the one counting the tag facets —
    // see `countCommunityTagFacets` for why a tag's own count cannot be taken
    // through its own predicate.
    if (skip !== 'tags') {
      const tags = knownCommunityTags(csv(query.tags));
      if (csv(query.tags).length) {
        if (!tags.length) {
          communitiesQuery.andWhere('1 = 0');
        } else {
          communitiesQuery.andWhere('c.tags && :tags', { tags });
        }
      }
    }
    // An archived community leaves every listing (discover, mine AND not_joined).
    // Its owner took it down, so it should stop surfacing anywhere a card
    // is rendered, exactly like the moderated-away exclusion just below.
    communitiesQuery.andWhere('c.archived_at IS NULL');
    this.excludeModeratedCommunities(communitiesQuery);
    // Spaces never surface in a top-level listing: `list()`'s own grid, its
    // facet counters, 'mine' and 'not_joined' all render top-level communities only. A
    // space is reached through its parent's own subcommunities listing.
    topLevelOnly(communitiesQuery, 'c');
    // Kind rides on the base, so the page and all three facet counters list
    // the same kind. A request that names none lists communities only.
    ofKind(communitiesQuery, 'c', query.kind ?? CommunityKind.Community);

    return communitiesQuery;
  }

  async list(
    viewerId: string,
    query: CommunityListQuery,
  ): Promise<
    Paginated<CommunityCardDTO> & { facets: CommunityBrowseFacetCounts }
  > {
    const page = normalizePage(query.page);
    const communitiesQuery = this.browseBaseQuery(viewerId, query);
    // 'name' ties (names aren't unique) get a stable, deterministic
    // secondary key so pagination doesn't reshuffle rows across pages.
    if (query.sort === 'name') {
      communitiesQuery.orderBy('c.name', 'ASC').addOrderBy('c.id', 'ASC');
    } else if (query.sort === 'active') {
      // Liveliness first, served straight off the indexed
      // `communities.active_this_week` counter. Ties are dense here (every
      // quiet community sits at 0), so the tiebreak matters more than it does
      // for 'name': newest first, then `id`, which is unique and therefore
      // makes the total order deterministic across pages.
      communitiesQuery
        .orderBy('c.activeThisWeek', 'DESC')
        .addOrderBy('c.createdAt', 'DESC')
        .addOrderBy('c.id', 'ASC');
    } else {
      // `created_at` is NOT unique (seeded rows share one, and any two
      // communities founded inside the same transaction can too), so it is not
      // a total order on its own: an OFFSET page boundary that falls inside a
      // tie can repeat a community on page 2 or drop it entirely. `id` makes
      // the order total, the same tiebreak the 'name' and 'active' branches
      // above already carry, and the same defect `listJoinRequests` was fixed
      // for. `IDX_communities_created_at` still serves the leading key, so
      // this needs no new index.
      communitiesQuery.orderBy('c.createdAt', 'DESC').addOrderBy('c.id', 'ASC');
    }

    // The page and the three facet aggregates are independent reads of the
    // same committed snapshot, so they go out together in one Promise.all.
    // Three aggregates and not four: the toggles share a scan (see
    // `countCommunityToggleFacets`); the tags and the categories cannot join
    // them because each lifts a different filter, so each has its own base.
    const [pageOfCards, tags, toggles, typeFacets] = await Promise.all([
      paginate(communitiesQuery, page, async (rows) => {
        if (!rows.length) return [];
        const communityIds = rows.map((community) => community.id);
        const [stats, myRoles] = await Promise.all([
          this.statsForMany(communityIds),
          this.myRoleByCommunity(rows, viewerId),
        ]);
        return rows.map((community) =>
          toCommunityCard(
            community,
            stats.get(community.id) ?? EMPTY_STATS,
            myRoles.get(community.id) ?? null,
          ),
        );
      }),
      countCommunityTagFacets(this.browseBaseQuery(viewerId, query, 'tags')),
      countCommunityToggleFacets(
        this.browseBaseQuery(viewerId, query, 'toggles'),
        query,
      ),
      countCommunityTypeFacets(this.browseBaseQuery(viewerId, query, 'type')),
    ]);
    return {
      ...pageOfCards,
      facets: { tags, ...toggles, ...typeFacets },
    };
  }

  /**
   * `GET /communities/featured` — the single admin-chosen community the
   * Discover page's hero card shows (`AdminCommunitiesService.updateSettings`
   * is the only writer of `is_featured`, enforced as a singleton there).
   * `null` when no community is currently featured, or when the featured
   * community is archived/moderated-away/private-to-someone-else — this
   * reuses `list()`'s own visibility rule rather than a bare `findOne` so the
   * hero card never leaks a private community to a non-member.
   */
  async getFeatured(viewerId: string): Promise<CommunityCardDTO | null> {
    const featuredCommunityQuery = this.communities
      .createQueryBuilder('c')
      .leftJoin(
        CommunityMember,
        'm',
        'm.community_id = c.id AND m.user_id = :viewerId',
        { viewerId },
      )
      .andWhere('c.is_featured = true')
      .andWhere('c.archived_at IS NULL')
      .andWhere('(c.access_tier != :privateTier OR m.user_id = :viewerId)', {
        privateTier: AccessTier.Private,
        viewerId,
      });
    this.excludeModeratedCommunities(featuredCommunityQuery);
    // A space is never featured on the Discover hero: `is_featured` is a
    // top-level-only setting (`AdminCommunitiesService.updateSettings`).
    topLevelOnly(featuredCommunityQuery, 'c');
    // The hero lists communities only: a featured book club would blank it.
    ofKind(featuredCommunityQuery, 'c', CommunityKind.Community);

    const community = await featuredCommunityQuery.getOne();
    if (!community) return null;

    const [stats, myRoles] = await Promise.all([
      this.statsForMany([community.id]),
      this.myRoleByCommunity([community], viewerId),
    ]);
    return toCommunityCard(
      community,
      stats.get(community.id) ?? EMPTY_STATS,
      myRoles.get(community.id) ?? null,
    );
  }

  // Cross-entity global search (SearchService) — mirrors `list()`'s visibility
  // rule (private communities are only visible to their own members) and its
  // batched stats/role hydration. Accent-folded match over name / tagline /
  // purpose, so "saude" finds "Saúde".
  async searchByText(
    viewerId: string,
    term: string,
    limit: number,
  ): Promise<CommunityCardDTO[]> {
    const pattern = `%${escapeLikeTerm(term)}%`;
    const matchingCommunitiesQuery = this.communities
      .createQueryBuilder('c')
      .leftJoin(
        CommunityMember,
        'm',
        'm.community_id = c.id AND m.user_id = :viewerId',
        { viewerId },
      )
      .andWhere('(c.access_tier != :privateTier OR m.user_id = :viewerId)', {
        privateTier: AccessTier.Private,
        viewerId,
      })
      .andWhere(
        `${COMMUNITY_SEARCH_HAYSTACK} LIKE ${foldedSearchTerm('pattern')} ESCAPE '\\'`,
        { pattern },
      )
      .andWhere('c.archived_at IS NULL');
    this.excludeModeratedCommunities(matchingCommunitiesQuery);
    // Global search never surfaces a space directly: it is reached through
    // its parent, same as every other top-level-only listing here.
    topLevelOnly(matchingCommunitiesQuery, 'c');
    // Global search lists both kinds; each card carries `kind`.
    const rows = await matchingCommunitiesQuery
      .orderBy('c.name', 'ASC')
      .take(limit)
      .getMany();

    if (!rows.length) return [];
    const communityIds = rows.map((community) => community.id);
    const [stats, myRoles] = await Promise.all([
      this.statsForMany(communityIds),
      this.myRoleByCommunity(rows, viewerId),
    ]);
    return rows.map((community) =>
      toCommunityCard(
        community,
        stats.get(community.id) ?? EMPTY_STATS,
        myRoles.get(community.id) ?? null,
      ),
    );
  }

  /**
   * `GET /communities/:slug/related` — up to 4 OTHER communities sharing at
   * least one curated tag with this one, ranked by overlap count (highest
   * first). If the source community has no tags at all, returns `[]` rather
   * than falling back to some other ranking — an untagged community has no
   * tag-based notion of "related" to compute.
   *
   * Same visibility posture as `list()`/`searchByText`: a private community
   * only surfaces to its own members, archived/moderated-away communities
   * never surface. `viewerId` also drives `myRole` on each returned card,
   * same as every other card-producing method here.
   *
   * The SOURCE community is gated like `roster` gates its own read (R3-09):
   * the private 404 for a caller with no effective role, then
   * `assertCommunityInteriorReadable`, so a taken-down slug 404s for
   * everyone but its staff, an archived slug 404s for a caller off its
   * roster, and a space under a gone, archived or taken-down parent 404s for
   * a caller with no role in it.
   *
   * The overlap count is computed with `cardinality(ARRAY(... INTERSECT
   * ...))` rather than a bespoke intersection operator — Postgres has no
   * built-in array-intersection operator (`&&` only tests *whether* two
   * arrays overlap, not by how much), so the exact count needs this
   * unnest/INTERSECT idiom. The `c.tags && :tags` filter runs first and can
   * use the existing GIN index (`AddCommunityTags`) to narrow candidates
   * before the per-row cardinality is computed and sorted on.
   */
  async relatedCommunities(
    slug: string,
    viewerId: string,
  ): Promise<CommunityCardDTO[]> {
    const community = await this.loadOr404(slug);
    const viewerRole = await this.myRole(community, viewerId);
    if (community.accessTier === AccessTier.Private && !viewerRole) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    await assertCommunityInteriorReadable({
      community,
      viewerRole,
      communities: this.communities,
      contentModeration: this.contentModeration,
    });
    if (!community.tags.length) return [];

    const relatedCommunitiesQuery = this.communities
      .createQueryBuilder('c')
      .leftJoin(
        CommunityMember,
        'm',
        'm.community_id = c.id AND m.user_id = :viewerId',
        { viewerId },
      )
      .where('c.id != :id', { id: community.id })
      .andWhere('c.tags && :tags', { tags: community.tags })
      .andWhere('c.archived_at IS NULL')
      .andWhere('(c.access_tier != :privateTier OR m.user_id = :viewerId)', {
        privateTier: AccessTier.Private,
        viewerId,
      });
    this.excludeModeratedCommunities(relatedCommunitiesQuery);
    // Tag-overlap suggestions stay top-level only, same posture as the rest
    // of this file's card-producing listings.
    topLevelOnly(relatedCommunitiesQuery, 'c');
    // A book club relates to other book clubs, a community to communities.
    ofKind(relatedCommunitiesQuery, 'c', community.kind);

    relatedCommunitiesQuery
      .addSelect(
        'cardinality(ARRAY(SELECT unnest(c.tags) INTERSECT SELECT unnest(CAST(:tags AS text[]))))',
        'overlap',
      )
      .orderBy('overlap', 'DESC')
      .addOrderBy('c.createdAt', 'DESC')
      .take(4);

    const rows = await relatedCommunitiesQuery.getMany();
    if (!rows.length) return [];

    const communityIds = rows.map((community) => community.id);
    const [stats, myRoles] = await Promise.all([
      this.statsForMany(communityIds),
      this.myRoleByCommunity(rows, viewerId),
    ]);
    return rows.map((community) =>
      toCommunityCard(
        community,
        stats.get(community.id) ?? EMPTY_STATS,
        myRoles.get(community.id) ?? null,
      ),
    );
  }

  /**
   * `GET /communities/suggested` — up to `SUGGESTED_COMMUNITIES_LIMIT`
   * communities the viewer hasn't joined that people in their SOCIAL GRAPH
   * have joined, ranked by how many of those connections are on each
   * community's roster (most-connected-in first).
   *
   * The signal is the viewer's ACCEPTED `connections` graph — not
   * `Community.tags`/`Profile.tags` (a tag-based version was investigated and
   * rejected: there's no real vocabulary bridge between free-text profile
   * tags and curated community tags). "Who is this member connected to" is
   * `ConnectionsService.allAcceptedConnectionUserIds`, the same uncapped,
   * id-only accepted-connection read `EventsService`'s `network`-visibility
   * gate reuses — uncapped (unlike the 200-capped
   * `getAcceptedConnectionUserIds`, fine for a rendered list but wrong here:
   * truncating a viewer's own connections would silently under-rank or drop a
   * community their 201st+ connection is in).
   *
   * If the viewer has no accepted connections, or none of those connections
   * belong to any community the viewer hasn't already joined, this returns
   * `[]` — no fallback ranking. Same "no signal = empty, don't guess" posture
   * as `relatedCommunities`.
   *
   * Visibility mirrors `list()`/`relatedCommunities()`: archived and
   * moderator-taken-down communities never surface (`excludeModeratedCommunities`),
   * and since every candidate here is, by construction, a community the
   * viewer has NOT joined (`m.user_id IS NULL`), the private-tier exclusion
   * `list()` expresses as "`private` OR I'm a member" collapses to a flat
   * `access_tier != private` — a private community the viewer isn't in can
   * never be a legitimate suggestion.
   *
   * The connection-overlap count is a correlated-subquery `COUNT(DISTINCT
   * ...)` over `community_members`, mirroring `relatedCommunities`'s own
   * addSelect-a-raw-expression-then-ORDER-BY-its-alias shape (there it's
   * `cardinality(ARRAY(... INTERSECT ...))` for tag overlap; here it's a
   * membership-count subquery). `community_members` already carries a unique
   * composite index on `(community_id, user_id)` (`UQ_community_members`),
   * which backs both the `EXISTS` candidate filter and the `COUNT` — no new
   * index needed.
   */
  async suggestedCommunities(userId: string): Promise<CommunityCardDTO[]> {
    const connectionIds =
      await this.connectionsService.allAcceptedConnectionUserIds(userId);
    if (!connectionIds.length) return [];

    const suggestedCommunitiesQuery = this.communities
      .createQueryBuilder('c')
      .leftJoin(
        CommunityMember,
        'm',
        'm.community_id = c.id AND m.user_id = :userId',
        { userId },
      )
      .where('m.user_id IS NULL') // the viewer hasn't joined this one
      .andWhere('c.archived_at IS NULL')
      .andWhere('c.access_tier != :privateTier', {
        privateTier: AccessTier.Private,
      })
      .andWhere(
        `EXISTS (
          SELECT 1 FROM "community_members" "cm"
          WHERE "cm"."community_id" = c.id AND "cm"."user_id" IN (:...connectionIds)
        )`,
        { connectionIds },
      );
    this.excludeModeratedCommunities(suggestedCommunitiesQuery);
    // Social-graph suggestions stay top-level only, same posture as the rest
    // of this file's card-producing listings.
    topLevelOnly(suggestedCommunitiesQuery, 'c');
    ofKind(suggestedCommunitiesQuery, 'c', CommunityKind.Community);

    // The alias MUST be lower-case and the `orderBy` criteria MUST be the bare
    // alias with no quotes of its own, exactly as `relatedCommunities` does
    // with `overlap`. `.take()` + a join sends TypeORM down its two-query
    // "distinct ids" path, which rebuilds the ORDER BY by looking the criteria
    // string up against the registered select ALIASES. A quoted
    // `'"connectionCount"'` matches no alias, so that lookup yields an empty
    // select entry and the outer query is emitted as
    // `SELECT DISTINCT ...ids_c_id, , "distinctAlias"."c_created_at"`: a
    // doubled comma, i.e. `syntax error at or near ","`. Unquoted camelCase
    // would clear that hurdle and then fail in the second query, where
    // Postgres folds the bare identifier to `connectioncount` and never finds
    // the `"connectionCount"` output alias. Lower-case + unquoted is the only
    // spelling that survives both.
    suggestedCommunitiesQuery
      .addSelect(
        `(SELECT COUNT(DISTINCT "cm2"."user_id") FROM "community_members" "cm2"
        WHERE "cm2"."community_id" = c.id AND "cm2"."user_id" IN (:...connectionIds))`,
        'connection_count',
      )
      .orderBy('connection_count', 'DESC')
      .addOrderBy('c.createdAt', 'DESC')
      .take(SUGGESTED_COMMUNITIES_LIMIT);

    const rows = await suggestedCommunitiesQuery.getMany();
    if (!rows.length) return [];

    const communityIds = rows.map((community) => community.id);
    const [stats, myRoles] = await Promise.all([
      this.statsForMany(communityIds),
      this.myRoleByCommunity(rows, userId),
    ]);
    return rows.map((community) =>
      toCommunityCard(
        community,
        stats.get(community.id) ?? EMPTY_STATS,
        myRoles.get(community.id) ?? null,
      ),
    );
  }

  async getBySlug(slug: string, viewerId: string): Promise<CommunityDetailDTO> {
    const community = await this.loadOr404(slug);
    const role = await this.myRole(community, viewerId);
    // PRD-140. A non-member's standing invitation, loaded once and carried
    // into `buildDetail` for `invitedAt`. Only a non-member can hold one that
    // still means anything, so a member costs no query here.
    const pendingInvite = role
      ? null
      : await this.pendingInviteFor(community.id, viewerId);
    // Private + non-member -> 404, not 403, so existence isn't leaked. An
    // INVITED non-member is the one exception, and it is the whole point of
    // the invitation: without this the invitee tapped their notification and
    // was bounced to `/communities` with no explanation, so a private
    // community could never grow past its founder. What they receive is
    // `buildDetail` unchanged, which is exactly what a non-member of a
    // `request`-tier community already gets from this same function. Being
    // invited opens the door; it does not hand anyone more of the room than
    // an uninvited passer-by would see on the tier next door.
    if (
      community.accessTier === AccessTier.Private &&
      !role &&
      !pendingInvite
    ) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    // A space sits behind its parent's view gate. A parent taken down or
    // archived hides its spaces from everyone without an effective role in
    // the space, with the same 404 the parent itself answers.
    if (community.parentId && !role) {
      await this.assertParentViewable(community.parentId);
    }
    // A moderator takedown 404s the detail for everyone but the community's own
    // owner/mod — same "don't leak existence" posture as the private-tier gate.
    const moderation = await this.contentModeration.stateFor(
      CommunitiesService.SUBJECT_TYPE,
      community.slug,
    );
    if (
      (moderation.hidden || moderation.removed) &&
      !CommunitiesService.isStaffRole(role)
    ) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    // An archived community 404s for everyone but its own ROSTER — same
    // "don't leak existence" posture as the private-tier and takedown gates,
    // drawn at membership rather than at staff (PRD-143). The owner-facing
    // archive copy promises the community "stays visible as read-only", and
    // the archive notification every member receives deep-links straight to
    // this detail: gating it on `isStaffRole` made both of those a lie and
    // took every post and resource a member wrote there away from them the
    // moment an owner archived it. Read-only is enforced on the write paths
    // (the act gate's 409 `COMMUNITY_ARCHIVED`), and the people who built the
    // community keep seeing it. A non-member still gets nothing.
    if (community.archivedAt != null && role == null) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    // THE TIER GATE. Every tier but `public` is closed to anyone off the
    // roster, and closed to their DETAILS as well as their contents: the house
    // rules, the owner's identity, `whoFor`, the feature toggles and the
    // activity stats all ride on `buildDetail` below, and posts being
    // member-only never withheld any of them.
    //
    // 403 and not 404, unlike every gate above: a `request` or `invite`
    // community is listed in discover and already carries its tier on its card,
    // so refusing to confirm it exists would be a pretence. `private` is the
    // exception and it never reaches here uninvited, because its own 404 gate
    // fires first. An INVITED private non-member does reach here and does get
    // the 403, which is what lets their notification deep-link somewhere: the
    // client turns it into the gate card and offers them Accept.
    //
    // What the client shows instead is `GET /communities/:slug/gate`
    // (`CommunityPublicService.getGateCard`), the same closed field list the
    // anonymous teaser serves.
    if (isGatedTier(community.accessTier) && !role) {
      throw membersOnlyException();
    }
    return this.buildDetail(
      community,
      viewerId,
      role,
      moderation,
      pendingInvite,
    );
  }

  /** 404 unless the parent of a space is present, unarchived and not taken
   *  down by moderation. Called for viewers with no effective role only. */
  private async assertParentViewable(parentId: string): Promise<void> {
    const parent = await this.communities.findOne({ where: { id: parentId } });
    if (!parent || parent.archivedAt != null) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    const parentModeration = await this.contentModeration.stateFor(
      CommunitiesService.SUBJECT_TYPE,
      parent.slug,
    );
    if (parentModeration.hidden || parentModeration.removed) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
  }

  /**
   * `PATCH /communities/:slug` — edit the community's settings.
   *
   * Owner/mod for most fields, OWNER-LEVEL (owner or co-owner) for
   * `accessTier`, `rosterVisible` and `isPubliclyListed` (BE-COM-22). Those
   * three are the community's privacy promise: flipping `private` to `public`
   * exposes the roster and every post at once, and listing it publicly makes
   * it findable by people who are not on this platform. That is the same
   * class of act as archiving or transferring it, and those are already
   * owner-only. An archived community takes no edits at all: the
   * `moderateCommunity` act answers it with 409 `COMMUNITY_ARCHIVED` after
   * the role checks, and a taken-down one with 403 `COMMUNITY_TAKEN_DOWN`
   * for staff (404 for anyone else).
   *
   * Every effective change is written to `community_governance_log` with its
   * before/after diff. This was the only mutating community route with no
   * audit entry, so an access-tier change left nothing behind for a member
   * asking "who made this public?".
   */
  async update(
    slug: string,
    userId: string,
    dto: UpdateCommunityInput,
  ): Promise<CommunityDetailDTO> {
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, userId);
    const actorRole = await this.assertOwnerOrMod(community, userId);

    // Spaces never show the setup checklist, so a dismissal sent to one is
    // refused with its reason code before anything in the patch is written.
    if (dto.setupChecklistDismissed === true && community.parentId) {
      throw setupChecklistUnavailableForSpacesError();
    }
    // Only the first dismissal writes; a repeat answers as dismissed.
    const shouldDismissSetupChecklist =
      dto.setupChecklistDismissed === true &&
      community.setupChecklistDismissedAt == null;

    // A book club always names its book, so a patch that blanks it (or sends
    // only markup) is refused with its reason code before anything is written.
    if (
      isBookClub(community) &&
      dto.nowReading !== undefined &&
      toStoredPlainTextOrNull(dto.nowReading) === null
    ) {
      throw bookClubNowReadingRequiredError();
    }

    // The `public-photo` slot policy, run BEFORE any mutation for the cover
    // and then for the avatar. Its ownership step is the shared-upload
    // backstop: this community is edited by every owner/moderator, so the
    // interceptor exempts it and lets a co-editor re-save the currently
    // stored cover whoever uploaded it. The backstop draws the line the
    // interceptor cannot: a foreign value is allowed only when it is already
    // the stored one, so a co-editor cannot point either field at a new
    // foreign upload. The public photo step follows for both fields: both
    // slots are served by public photo reference, which 404s any key outside
    // `isPublicPhotoKey`, so a new value of another kind is refused with its
    // reason code. The stored value passes as it is, so a community already
    // holding such a photo can still save its other fields. Both ownership
    // checks run before either public photo check, as they always have.
    checkImageSlot(
      userId,
      dto.coverImageUrl,
      [community.coverImageUrl],
      IMAGE_SLOT_POLICIES['shared-image'],
    );
    checkImageSlot(
      userId,
      dto.avatarImageUrl,
      [community.avatarImageUrl],
      IMAGE_SLOT_POLICIES['shared-image'],
    );
    checkImageSlot(
      userId,
      dto.coverImageUrl,
      [community.coverImageUrl],
      IMAGE_SLOT_POLICIES['public-photo-unchecked-owner'],
    );
    checkImageSlot(
      userId,
      dto.avatarImageUrl,
      [community.avatarImageUrl],
      IMAGE_SLOT_POLICIES['public-photo-unchecked-owner'],
    );

    // Tier 2 of the permission model (see `isStaffRole`): `accessTier` and
    // `rosterVisible` are the community's privacy promise, so a plain mod
    // still cannot touch them, but a CO-OWNER can. Handing exactly this to a
    // trusted second person is what the co-owner role is for.
    const hasOwnerLevelPowers = CommunitiesService.isOwnerLevelRole(actorRole);
    if (
      !hasOwnerLevelPowers &&
      ((dto.accessTier !== undefined &&
        dto.accessTier !== community.accessTier) ||
        (dto.rosterVisible !== undefined &&
          dto.rosterVisible !== community.rosterVisible) ||
        // `isPubliclyListed` sits on this side of the line for the same
        // reason: it decides whether a stranger who is not on this platform
        // can see the community exists at all. That is a privacy decision on
        // an invite-only platform, so a plain moderator cannot make it.
        (dto.isPubliclyListed !== undefined &&
          dto.isPubliclyListed !== community.isPubliclyListed))
    ) {
      throw communityRefusal('COMMUNITY_ACCESS_CHANGE_OWNER_LEVEL_ONLY');
    }

    // Tier rules for spaces. A space is never more open than its parent and
    // never publicly listed: its parent's teaser is the only public face.
    if (community.parentId) {
      if (dto.isPubliclyListed === true) {
        throw communityRefusal('COMMUNITY_SPACE_CANNOT_BE_LISTED');
      }
      if (dto.accessTier !== undefined) {
        const parent = await this.loadParent(community);
        if (
          parent &&
          !isTierAtLeastAsStrict(dto.accessTier, parent.accessTier)
        ) {
          throw new BadRequestException({
            message: 'A space cannot be more open than its parent',
            code: SUBCOMMUNITY_TIER_TOO_OPEN_CODE,
          });
        }
      }
    }
    // A parent moving to a stricter tier raises every space now more open
    // than it, in the same transaction as its own save (see below).
    const previousAccessTier = community.accessTier;
    const shouldRaiseSpaceTiers =
      !community.parentId &&
      dto.accessTier !== undefined &&
      TIER_STRICTNESS[dto.accessTier] > TIER_STRICTNESS[previousAccessTier];

    // THE PUBLIC-LISTING INVARIANT, in one place.
    //
    // A community may only be publicly listed while its access tier is
    // `public` or `request`. Two things follow, and both are enforced here:
    //
    //  1. Asking to be listed at a disqualifying tier is a 400, never a
    //     silently-dropped field.
    //  2. A TIER CHANGE MUST NEVER LEAVE A PRIVATE COMMUNITY PUBLICLY LISTED.
    //     Moving to `invite` or `private` forces `isPubliclyListed` back to
    //     false IN THE SAME UPDATE, whether or not the client mentioned the
    //     flag. Anything else would leave the teaser standing for a community
    //     that just closed its doors, which is the exact failure this
    //     invariant exists to prevent.
    const nextAccessTier = dto.accessTier ?? community.accessTier;
    const isListingAllowed =
      CommunitiesService.isPublicListingAllowedAtTier(nextAccessTier);
    if (dto.isPubliclyListed === true) {
      CommunitiesService.assertPublicListingAllowed(nextAccessTier);
    }
    const requestedPubliclyListed =
      dto.isPubliclyListed ?? community.isPubliclyListed;
    const nextPubliclyListed = isListingAllowed
      ? requestedPubliclyListed
      : false;

    // A rules edit that actually changes the text bumps `rulesVersion`, and
    // that bump is what re-prompts the existing roster: every member's
    // `rulesVersionAccepted` then trails the community's, which the detail
    // response surfaces as `rulesAcceptedVersion`. Compared by contents so
    // re-saving the same array (the common case when a form echoes every
    // field back) leaves the version alone and nobody is asked to re-agree to
    // rules that did not move. Reordering the list DOES count as a change: the
    // order rules are read in is part of what a member agreed to.
    const shouldBumpRulesVersion =
      dto.rules !== undefined &&
      !CommunitiesService.sameStringList(community.rules, dto.rules);

    const next = {
      ...(dto.name !== undefined ? { name: dto.name } : {}),
      ...(dto.purpose !== undefined ? { purpose: dto.purpose } : {}),
      ...(dto.type !== undefined ? { type: dto.type } : {}),
      ...(dto.whoFor !== undefined ? { whoFor: dto.whoFor } : {}),
      ...(dto.tagline !== undefined ? { tagline: dto.tagline } : {}),
      ...(dto.accessTier !== undefined ? { accessTier: dto.accessTier } : {}),
      ...(dto.rosterVisible !== undefined
        ? { rosterVisible: dto.rosterVisible }
        : {}),
      ...(dto.features !== undefined ? { features: dto.features } : {}),
      ...(dto.rules !== undefined ? { rules: dto.rules } : {}),
      ...(shouldBumpRulesVersion
        ? { rulesVersion: community.rulesVersion + 1 }
        : {}),
      ...(dto.tags !== undefined ? { tags: dto.tags } : {}),
      // '' from the client (cleared field) normalizes to NULL so an empty
      // cover reads back as "no cover", not an empty string.
      ...(dto.coverImageUrl !== undefined
        ? { coverImageUrl: dto.coverImageUrl || null }
        : {}),
      ...(dto.avatarImageUrl !== undefined
        ? { avatarImageUrl: dto.avatarImageUrl || null }
        : {}),
      // Plain-text fields: markup is stripped once here at the write
      // boundary, and a value that strips down to nothing stores as NULL.
      ...(dto.welcomeMessage !== undefined
        ? { welcomeMessage: toStoredPlainTextOrNull(dto.welcomeMessage) }
        : {}),
      ...(dto.city !== undefined
        ? { city: toStoredPlainTextOrNull(dto.city) }
        : {}),
      ...(dto.area !== undefined
        ? { area: toStoredPlainTextOrNull(dto.area) }
        : {}),
      ...(dto.isOnline !== undefined ? { isOnline: dto.isOnline } : {}),
      ...(dto.languages !== undefined ? { languages: dto.languages } : {}),
      ...(dto.nowReading !== undefined
        ? { nowReading: toStoredPlainTextOrNull(dto.nowReading) }
        : {}),
      // Included whenever the effective value moves, which covers both an
      // explicit toggle and the forced unlisting a tier change causes. Being
      // in `next` is also what puts it in the `settings_changed` diff: who
      // made this community visible to the whole internet, and when, is at
      // least as consequential as the access tier the log already singles
      // out.
      ...(nextPubliclyListed !== community.isPubliclyListed
        ? { isPubliclyListed: nextPubliclyListed }
        : {}),
    };
    // Diffed BEFORE the assign, against the loaded row, so the log records
    // what actually changed rather than every field the client happened to
    // echo back unchanged.
    const changes = CommunitiesService.diffSettings(community, next);

    Object.assign(community, next);
    const { saved, raisedSpaces } = await this.dataSource.transaction(
      async (manager) => {
        const savedCommunity = await manager
          .getRepository(Community)
          .save(community);
        // The guarded UPDATE is the column's only writer, so a stale settings
        // save from another staff member can never clear the dismissal.
        if (shouldDismissSetupChecklist) {
          await manager.query(MARK_SETUP_CHECKLIST_DISMISSED_SQL, [
            community.id,
          ]);
        }
        const raisedSpaceTiers =
          shouldRaiseSpaceTiers && dto.accessTier !== undefined
            ? await this.subcommunityCascade.raiseSpaceTiers(
                manager,
                community.id,
                dto.accessTier,
              )
            : [];
        return { saved: savedCommunity, raisedSpaces: raisedSpaceTiers };
      },
    );

    if (Object.keys(changes).length) {
      await this.logGovernanceAction(
        community.id,
        userId,
        GovernanceLogAction.SettingsChanged,
        null,
        { changes },
      );
    }
    for (const raisedSpace of raisedSpaces) {
      await this.logGovernanceAction(
        raisedSpace.id,
        userId,
        GovernanceLogAction.SubcommunityTierRaised,
        null,
        { from: raisedSpace.from, to: dto.accessTier, parentId: community.id },
      );
    }
    // The response reads only `isDismissed`; the stored stamp is the
    // database's own `now()`.
    if (shouldDismissSetupChecklist) {
      saved.setupChecklistDismissedAt = new Date();
    }
    await this.discardOutdatedTeaserCopies(community, changes);
    return this.buildDetail(saved, userId, actorRole);
  }

  /**
   * Post-commit hygiene for the signed-out teaser's public copies: both go
   * when the community stops being publicly listed (an explicit toggle or the
   * forced unlisting a tier change causes), and a replaced or cleared cover
   * or avatar drops its outdated copy. `GET /files/*` already stops serving
   * either the moment the row changed (`community.eligibility.ts`), so this
   * only frees the objects early. Best effort: a failure is reported and
   * never fails the saved edit; the nightly prune catches what is left.
   */
  private async discardOutdatedTeaserCopies(
    community: Community,
    changes: Record<string, { from: unknown; to: unknown }>,
  ): Promise<void> {
    const coverTarget = {
      surface: PublicCopySurface.CommunityCover,
      communityId: community.id,
    };
    const avatarTarget = {
      surface: PublicCopySurface.CommunityAvatar,
      communityId: community.id,
    };
    try {
      if (changes.isPubliclyListed && !community.isPubliclyListed) {
        await this.publicCopies.discard(coverTarget);
        await this.publicCopies.discard(avatarTarget);
        return;
      }
      if (changes.coverImageUrl) {
        await this.publicCopies.discardStale(
          coverTarget,
          community.coverImageUrl,
        );
      }
      if (changes.avatarImageUrl) {
        await this.publicCopies.discardStale(
          avatarTarget,
          community.avatarImageUrl,
        );
      }
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'community-public-copy-discard',
        error,
        {
          logErrorClassOnly: true,
        },
      );
    }
  }

  /**
   * Field-by-field `{ from, to }` diff of a settings patch against the row it
   * is about to be applied to — the `metadata` body of the
   * `settings_changed` governance-log entry. Array fields (`features`,
   * `rules`, `tags`) compare by contents, in order, which is how they are
   * stored and sent.
   */
  /** Contents-and-order equality for the string arrays this service diffs
   *  (`rules`, and any list compared the same way). Same comparison
   *  `diffSettings` applies, factored out because `update`'s `rulesVersion`
   *  bump has to make the identical call before the diff runs. */
  private static sameStringList(left: string[], right: string[]): boolean {
    return (
      left.length === right.length &&
      left.every((value, index) => value === right[index])
    );
  }

  private static diffSettings(
    community: Community,
    next: Record<string, unknown>,
  ): Record<string, { from: unknown; to: unknown }> {
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    for (const [field, to] of Object.entries(next)) {
      const from = (community as unknown as Record<string, unknown>)[field];
      const unchanged = Array.isArray(from)
        ? Array.isArray(to) &&
          from.length === to.length &&
          from.every((value, index) => value === to[index])
        : from === to;
      if (!unchanged) changes[field] = { from, to };
    }
    return changes;
  }

  /**
   * `POST /communities/:slug/archive` — take the community down from the mod
   * panel's danger zone.
   *
   * OWNER-ONLY, deliberately stricter than the `owner/mod` gate `update` and
   * the roster routes use. Archiving takes the *whole community* down for every
   * member at once; letting a single moderator do that would be a takeover-by-
   * destruction — the same class of escalation the owner-immutability rules in
   * `removeMember`/`setMemberRole` exist to prevent. Ownership
   * (`Community.ownerId`) is the root of authority, so only the owner may pull
   * this lever.
   *
   * Idempotent: archiving an already-archived community is a no-op 200 (the
   * first `archivedAt` timestamp stands), matching this module's posture on
   * `join`, reaction-add and approve-triage. The owner is still staff, so the
   * returned detail carries `archived: true` rather than 404ing.
   *
   * D11: a community that moderators took down cannot be archived. The
   * takedown answer comes first, before the private-tier 404 and the owner
   * check: its owner, its staff and (on a space) the parent's owner hear 403
   * `COMMUNITY_TAKEN_DOWN`, and everyone else hears the 404
   * `COMMUNITY_NOT_FOUND` an unknown slug answers. The idempotent no-op
   * above applies to an archived community that is live.
   */
  async archive(slug: string, userId: string): Promise<CommunityDetailDTO> {
    const community = await this.loadOr404(slug);
    // On a space the parent's owner holds this power as well.
    const parent = await this.loadParent(community);
    if (await communityTakedownProbe(this.contentModeration, community)()) {
      const isStaffOfTakenDownCommunity =
        isCommunityOwnerOfRecord(community, userId, parent) ||
        CommunitiesService.isStaffRole(await this.myRole(community, userId));
      throw communityRefusal(
        isStaffOfTakenDownCommunity
          ? 'COMMUNITY_TAKEN_DOWN'
          : 'COMMUNITY_NOT_FOUND',
      );
    }
    await this.assert404IfPrivateOutsider(community, userId);
    this.assertOwner(community, userId, parent);

    if (community.archivedAt == null) {
      const archivedAt = new Date();
      community.archivedAt = archivedAt;
      // Archiving a parent archives every live space with it, in the same
      // transaction, stamped so an admin unarchive restores exactly those.
      const archivedSpaceIds = await this.dataSource.transaction(
        async (manager) => {
          await manager.getRepository(Community).save(community);
          return community.parentId
            ? []
            : this.subcommunityCascade.archiveSpaces(
                manager,
                community.id,
                archivedAt,
              );
        },
      );
      await this.logGovernanceAction(
        community.id,
        userId,
        GovernanceLogAction.Archived,
      );
      for (const spaceId of archivedSpaceIds) {
        await this.logGovernanceAction(
          spaceId,
          userId,
          GovernanceLogAction.Archived,
          null,
          { reason: 'parent_archived', parentId: community.id },
        );
      }
      await this.notifyRosterArchived(community, userId);
    }
    const actorRole =
      community.ownerId === userId
        ? RosterRole.Owner
        : await this.myRole(community, userId);
    return this.buildDetail(community, userId, actorRole);
  }

  /**
   * `POST /communities/:slug/freeze` — an owner or mod manually freezes a
   * community (e.g. ahead of a moderation review), symmetric to `unfreeze`.
   * Unlike `unfreeze`'s automatic-only counterpart (`CommunityAutoFreezeService`),
   * this action has a real human actor, so it's logged with `actorUserId`
   * set rather than `null`. Idempotent: freezing an already-frozen community
   * is a no-op 200. Uses the same atomic conditional-UPDATE guard (`frozen_at
   * IS NULL`) as `CommunityAutoFreezeService.maybeFreeze`, so a manual freeze
   * racing an automatic one (or a second manual call) can't double-log or
   * double-notify.
   *
   * The optional `note` is the moderator's short PUBLIC explanation, stored
   * in `frozenNote` and read back by every member off the community detail.
   * It exists because one generic sentence covered all three freeze reasons,
   * so a deliberate pause ("closed while we rewrite the rules") was announced
   * to members as a moderation review that was not happening. `frozenByUserId`
   * records who pulled the lever; an automatic freeze leaves it NULL, which is
   * how the two are told apart beyond `frozenReason`.
   */
  async freeze(
    slug: string,
    userId: string,
    input: FreezeCommunityInput = {},
  ): Promise<CommunityDetailDTO> {
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, userId);
    const role = await this.myRole(community, userId);
    await enforceCommunityAct('freezeCommunity', {
      community,
      role,
      isTakenDown: communityTakedownProbe(this.contentModeration, community),
    });

    // Members read this, so it is stripped to plain text on the way in like
    // every other member-facing free-text field in this module.
    const frozenNote = toStoredPlainTextOrNull(input.note);

    if (community.frozenAt == null) {
      // A parent's freeze and its spaces' freeze commit together: a space
      // left open under a paused parent would be the one door still taking
      // posts and members.
      const { result, frozenSpaceIds } = await this.dataSource.transaction(
        async (manager) => {
          const freezeResult = await manager
            .getRepository(Community)
            .createQueryBuilder()
            .update(Community)
            .set({
              frozenAt: () => 'now()',
              // Stamped with the marker so `unfreeze` can let the owner/mod lift
              // THEIR OWN freeze freely, while an automatic one stays gated on the
              // reports actually being handled (BE-COM-04).
              frozenReason: CommunityFrozenReason.Manual,
              frozenNote,
              frozenByUserId: userId,
            })
            .where('id = :id AND frozen_at IS NULL', { id: community.id })
            .execute();
          const spaceIds =
            freezeResult.affected && !community.parentId
              ? await this.subcommunityCascade.freezeSpaces(
                  manager,
                  community.id,
                  userId,
                )
              : [];
          return { result: freezeResult, frozenSpaceIds: spaceIds };
        },
      );
      if (result.affected) {
        community.frozenAt = new Date();
        community.frozenReason = CommunityFrozenReason.Manual;
        community.frozenNote = frozenNote;
        community.frozenByUserId = userId;
        await this.logGovernanceAction(
          community.id,
          userId,
          GovernanceLogAction.Frozen,
          null,
          { reason: 'manual', note: frozenNote },
        );
        for (const spaceId of frozenSpaceIds) {
          await this.logGovernanceAction(
            spaceId,
            userId,
            GovernanceLogAction.Frozen,
            null,
            { reason: 'parent_frozen' },
          );
        }
        await this.notifyStaffFreezeChange(
          community,
          NotificationType.CommunityFrozen,
          userId,
          { reason: 'manual' },
        );
      }
    }
    return this.buildDetail(community, userId, role);
  }

  /**
   * `POST /communities/:slug/unfreeze` — an owner or mod lifts a freeze.
   * Idempotent — unfreezing a community that isn't frozen is a no-op 200
   * that just returns the current detail.
   *
   * The role check alone is not the whole gate (BE-COM-04). A freeze set by
   * `CommunityAutoFreezeService` is the platform's response to an
   * outing/doxxing report or a pile-up of open ones; letting the community's
   * own owner clear it in the next request made that control advisory, which
   * is the opposite of what it is for. So:
   *
   *  - `manual` — the owner/mod set it themselves; they may lift it whenever
   *    they like, no further condition.
   *  - `emergency_report` / `report_pileup` (and any legacy freeze with no
   *    recorded reason, treated as automatic — the conservative direction) —
   *    lifting requires the community's open reports to actually be at zero,
   *    which is what the Swagger text has always claimed ("once reports are
   *    handled") without anything enforcing it. Otherwise 409, and the freeze
   *    stands until a moderator resolves the reports or platform staff lifts
   *    it through `AdminCommunitiesService`.
   *
   * The count is `CommunityAutoFreezeService.openMemberReportCount`: the
   * freeze's own report scope, limited to reports signed-in members filed,
   * the only reports SEC-32 lets start a freeze. A signed-out report filed
   * after the members' reports were resolved holds nothing frozen.
   */
  async unfreeze(slug: string, userId: string): Promise<CommunityDetailDTO> {
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, userId);
    const role = await this.myRole(community, userId);
    await enforceCommunityAct('unfreezeCommunity', {
      community,
      role,
      isTakenDown: communityTakedownProbe(this.contentModeration, community),
    });
    // A freeze inherited from the parent lifts only with the parent's own
    // unfreeze. No staff role inside the space reaches past it.
    if (community.frozenReason === CommunityFrozenReason.ParentFrozen) {
      throw communityRefusal('COMMUNITY_PARENT_PAUSED');
    }
    if (community.frozenAt != null) {
      if (community.frozenReason !== CommunityFrozenReason.Manual) {
        const openReports =
          await this.autoFreeze.openMemberReportCount(community);
        if (openReports > 0) {
          throw communityRefusal('COMMUNITY_FROZEN_BY_MODERATION');
        }
      }
      community.frozenAt = null;
      community.frozenReason = null;
      // The note and the actor belong to the freeze that just ended. Leaving
      // them behind would show members a stale explanation for a community
      // that is no longer paused.
      community.frozenNote = null;
      community.frozenByUserId = null;
      // Lifting a parent's freeze lifts only the spaces it froze
      // (`parent_frozen`); a space frozen on its own stays frozen.
      const unfrozenSpaceIds = await this.dataSource.transaction(
        async (manager) => {
          await manager.getRepository(Community).save(community);
          return community.parentId
            ? []
            : this.subcommunityCascade.unfreezeSpaces(manager, community.id);
        },
      );
      await this.logGovernanceAction(
        community.id,
        userId,
        GovernanceLogAction.Unfrozen,
      );
      for (const spaceId of unfrozenSpaceIds) {
        await this.logGovernanceAction(
          spaceId,
          userId,
          GovernanceLogAction.Unfrozen,
          null,
          { reason: 'parent_unfrozen' },
        );
      }
      await this.notifyStaffFreezeChange(
        community,
        NotificationType.CommunityUnfrozen,
        userId,
      );
    }
    return this.buildDetail(community, userId, role);
  }

  /**
   * `POST /communities/:slug/ownership-offer` (PRD-514): the owner offers the
   * community to another member of its roster. Nothing moves until that
   * member accepts through `respondToOwnershipOffer`, so nobody becomes the
   * face of a community without agreeing to it. The offer lapses after
   * `COMMUNITY_OWNERSHIP_OFFER_TTL_DAYS` days, and the owner can cancel it
   * with `cancelOwnershipOffer` until it is answered.
   *
   * Guardrails, in the order enforced below (mirrors `AdminMembersService
   * .updateRole`'s house-account and self-action posture, and this module's
   * own owner invariants):
   *
   *  1. **Actor must be the CURRENT owner.** Handing the community on is the
   *     single most consequential act on it, and only its root of authority
   *     (`Community.ownerId`) may start it. A mod gets Forbidden. On a space
   *     the parent's owner holds this power too.
   *  2. **Target must be a member of this community.** An unknown slug and a
   *     member of some other community both 404 with
   *     `OWNERSHIP_OFFER_MEMBER_NOT_FOUND`, and so does a member with a block
   *     either way between them and the offering owner (masked).
   *  3. **No self-offer**, and no offer to the member who already owns it.
   *  4. **No offer to the house account.** A `User.isSystem` account never
   *     signs in, so a community handed to it would be stranded.
   *  5. **One open offer per community**, enforced by the partial unique
   *     index on `community_ownership_offers`: 409 `OWNERSHIP_OFFER_OPEN`.
   */
  async offerOwnership(
    slug: string,
    actorId: string,
    memberSlug: string,
  ): Promise<CommunityOwnershipOfferDTO> {
    // D11: the hand-over stays open in an archived or taken-down community,
    // so its owner can still pass responsibility for it to somebody else.
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, actorId);

    // 1. actor is the current owner (on a space, the parent's owner too)
    const parent = await this.loadParent(community);
    this.assertOwner(community, actorId, parent);

    // 2. target is on this roster
    const targetUserId = await new MemberLookup(this.profiles).userIdForSlug(
      memberSlug,
    );
    if (!targetUserId) {
      throw CommunitiesService.ownershipOfferMemberNotFound();
    }

    // 3. not a self-offer (checked before the roster lookup below since the
    //    owner is trivially their own member)
    if (targetUserId === actorId) {
      throw new BadRequestException({
        code: COMMUNITY_OWNERSHIP_OFFER_CODES.selfOffer,
        message: 'You already own this community',
      });
    }
    if (targetUserId === community.ownerId) {
      throw new BadRequestException({
        code: COMMUNITY_OWNERSHIP_OFFER_CODES.alreadyOwner,
        message: 'That member already owns this community',
      });
    }

    const targetMembership = await this.members.findOne({
      where: { communityId: community.id, userId: targetUserId },
    });
    if (!targetMembership) {
      throw CommunitiesService.ownershipOfferMemberNotFound();
    }

    // A block either way between the offering owner and the member answers
    // exactly like a member who is not on the roster, so the refusal never
    // reveals that a block exists.
    if (await this.blockFilter.isBlockedEitherWay(actorId, targetUserId)) {
      throw CommunitiesService.ownershipOfferMemberNotFound();
    }

    // 4. not the house account
    const targetUser = await this.users.findOne({
      where: { id: targetUserId },
      select: { id: true, isSystem: true },
    });
    if (targetUser?.isSystem) {
      throw new BadRequestException({
        code: COMMUNITY_OWNERSHIP_OFFER_CODES.houseAccount,
        message: 'A community cannot be offered to the house account',
      });
    }

    // 5. one open offer per community, decided under the community row lock
    const offer = await this.insertOwnershipOffer(
      community,
      targetUserId,
      actorId,
    );

    // Post-commit and best effort: the offer stands and shows on the member's
    // own list (`listMyOwnershipOffers`) whether or not the bell rang.
    await this.notifyOwnershipOfferBestEffort(
      targetUserId,
      NotificationType.CommunityOwnershipOffered,
      community,
      actorId,
    );

    return this.toOwnershipOfferDTO(offer, community);
  }

  /**
   * `GET /communities/:slug/ownership-offer`: the open offer on a community,
   * or `null` when it has none. Owner-only, the same gate as making one, so
   * the owner's panel can show a pending offer on a cold open. An offer past
   * its `expiresAt` reads as no offer.
   */
  async getOpenOwnershipOffer(
    slug: string,
    actorId: string,
  ): Promise<CommunityOwnershipOfferDTO | null> {
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, actorId);
    const parent = await this.loadParent(community);
    this.assertOwner(community, actorId, parent);

    const openOffer = await this.ownershipOffers().findOne({
      where: {
        communityId: community.id,
        status: CommunityOwnershipOfferStatus.Offered,
      },
    });
    if (
      !openOffer ||
      effectiveOfferStatus(openOffer, new Date()) !==
        CommunityOwnershipOfferStatus.Offered
    ) {
      return null;
    }
    return this.toOwnershipOfferDTO(openOffer, community);
  }

  /**
   * `DELETE /communities/:slug/ownership-offer`: the owner withdraws the
   * open offer. Conditional on the row still being `offered`, so a cancel
   * that races the member's answer loses cleanly and the answer that already
   * landed stands.
   *
   * Each refusal names its cause. A cancel that loses the race above to the
   * member's accept or decline hears `OWNERSHIP_OFFER_ANSWERED` (409). The
   * same 409 answers the owner who made an offer the member then accepted:
   * ownership has moved, so the owner gate would refuse them, and the
   * accepted offer is the real reason. A community with no open offer to
   * cancel answers `OWNERSHIP_OFFER_NOT_FOUND` (404), whatever older offers
   * it has on file.
   *
   * No notification. An offer withdrawn before it was answered is not news,
   * and telling somebody they have just lost something they had not taken
   * up yet is worse than silence (the listings offer `revoke` reads the same
   * way).
   */
  async cancelOwnershipOffer(
    slug: string,
    actorId: string,
  ): Promise<CommunityOwnershipOfferDTO> {
    // D11: the hand-over stays open in an archived or taken-down community,
    // so a pending offer can still be withdrawn there.
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, actorId);
    const parent = await this.loadParent(community);
    const isOwner =
      community.ownerId === actorId ||
      (parent !== null && parent.ownerId === actorId);
    if (!isOwner) {
      const latestOffer = await this.latestOwnershipOffer(community.id);
      if (
        latestOffer?.status === CommunityOwnershipOfferStatus.Accepted &&
        latestOffer.fromOwnerId === actorId
      ) {
        throw CommunitiesService.ownershipOfferAlreadyAnswered();
      }
    }
    this.assertOwner(community, actorId, parent);

    const offersRepo = this.ownershipOffers();
    const openOffer = await offersRepo.findOne({
      where: {
        communityId: community.id,
        status: CommunityOwnershipOfferStatus.Offered,
      },
    });
    if (!openOffer) {
      throw CommunitiesService.noOpenOwnershipOffer();
    }

    const respondedAt = new Date();
    const updated = await offersRepo.update(
      { id: openOffer.id, status: CommunityOwnershipOfferStatus.Offered },
      { status: CommunityOwnershipOfferStatus.Cancelled, respondedAt },
    );
    if (updated.affected !== 1) {
      throw await this.lostCancelRaceRefusal(openOffer.id);
    }
    openOffer.status = CommunityOwnershipOfferStatus.Cancelled;
    openOffer.respondedAt = respondedAt;
    return this.toOwnershipOfferDTO(openOffer, community);
  }

  /**
   * `GET /me/community-ownership-offers`: every open, unexpired ownership
   * offer addressed to this member, newest first. Batched reads cover the
   * communities, the caller's roster rows and the member refs, whatever the
   * number of offers.
   *
   * Only offers the member could still accept are listed, the same checks
   * `respondToOwnershipOffer` runs on an accept: ownership still sits with
   * the owner of record who made the offer (an admin reassignment, an orphan
   * promotion or an erased owner each change or clear it), and the member is
   * still on the community's roster (leaving and a ban each take the row).
   */
  async listMyOwnershipOffers(
    userId: string,
  ): Promise<CommunityOwnershipOfferDTO[]> {
    const now = new Date();
    const offers = await this.ownershipOffers().find({
      where: {
        offereeId: userId,
        status: CommunityOwnershipOfferStatus.Offered,
        expiresAt: MoreThan(now),
      },
      order: { offeredAt: 'DESC' },
    });
    if (!offers.length) return [];

    const offeredCommunityIds = offers.map((offer) => offer.communityId);
    const [offeredCommunities, offereeRosterRows] = await Promise.all([
      this.communities.find({ where: { id: In(offeredCommunityIds) } }),
      this.members.find({
        where: { userId, communityId: In(offeredCommunityIds) },
        select: { communityId: true },
      }),
    ]);
    const communityById = new Map(
      offeredCommunities.map((community) => [community.id, community]),
    );
    const rosterCommunityIds = new Set(
      offereeRosterRows.map((row) => row.communityId),
    );
    const refs = await new MemberLookup(this.profiles).byUserIds([
      userId,
      ...offers
        .map((offer) => offer.offeredByUserId)
        .filter(
          (offeredByUserId): offeredByUserId is string =>
            offeredByUserId !== null,
        ),
    ]);

    return offers
      .map((offer): CommunityOwnershipOfferDTO | null => {
        const community = communityById.get(offer.communityId);
        if (!community) return null;
        const isStillAcceptable =
          offer.fromOwnerId !== null &&
          community.ownerId === offer.fromOwnerId &&
          rosterCommunityIds.has(offer.communityId);
        if (!isStillAcceptable) return null;
        return toCommunityOwnershipOfferDTO(
          offer,
          community,
          refs.get(offer.offereeId) ?? null,
          offer.offeredByUserId
            ? (refs.get(offer.offeredByUserId) ?? null)
            : null,
          now,
        );
      })
      .filter((dto): dto is CommunityOwnershipOfferDTO => dto !== null);
  }

  /**
   * `POST /me/community-ownership-offers/:offerId/accept` and `/decline`:
   * the offered member answers. Only an accept moves ownership.
   *
   * Scoped by `{ id, offereeId }`, so an offer addressed to somebody else
   * 404s and an offer id is no oracle for "who is being handed what".
   *
   * An ACCEPT is checked again against the community row as it stands now,
   * under a lock: ownership must still sit with the owner who made the offer
   * (`OWNERSHIP_OFFER_OWNER_CHANGED` otherwise), and the member must still be
   * on the roster (`OWNERSHIP_OFFER_RECIPIENT_NOT_MEMBER`). A DECLINE stays
   * allowed in both cases: closing a stale offer takes nothing from anybody.
   *
   * ONE TRANSACTION covers the status flip and the owner swap. The flip is
   * conditional on the row still being `offered` and runs right after the
   * community lock, ahead of the owner and roster checks, which settles a
   * double tap, two simultaneous answers and a race with the owner's cancel:
   * exactly one side sees `affected === 1`, the others get
   * `OWNERSHIP_OFFER_ANSWERED`, and a refused accept rolls its flip back.
   *
   * The swap: `Community.ownerId` moves to the member, their roster row
   * becomes `owner`, and the outgoing owner is demoted to `mod` (they keep
   * moderator reach and stay on the roster).
   */
  async respondToOwnershipOffer(
    offerId: string,
    userId: string,
    isAccepted: boolean,
  ): Promise<CommunityOwnershipOfferDTO> {
    // D11: the hand-over stays open in an archived or taken-down community,
    // so the member offered it can still take responsibility for it.
    const respondedAt = new Date();

    const { offer, community } = await this.dataSource.transaction(
      async (manager) => {
        const offersRepo = manager.getRepository(CommunityOwnershipOffer);
        const current = await offersRepo.findOne({
          where: { id: offerId, offereeId: userId },
        });
        if (!current) {
          throw new NotFoundException({
            code: COMMUNITY_OWNERSHIP_OFFER_CODES.notFound,
            message: 'Offer not found',
          });
        }
        if (current.status !== CommunityOwnershipOfferStatus.Offered) {
          throw CommunitiesService.closedOwnershipOfferRefusal(current);
        }
        if (
          effectiveOfferStatus(current, respondedAt) ===
          CommunityOwnershipOfferStatus.Expired
        ) {
          throw CommunitiesService.ownershipOfferExpired(current);
        }

        const lockedCommunity = await manager.getRepository(Community).findOne({
          where: { id: current.communityId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!lockedCommunity) {
          throw communityRefusal('COMMUNITY_NOT_FOUND');
        }

        // The conditional flip runs FIRST under the lock, so of two
        // simultaneous answers the second one waits on the lock, then finds
        // the row no longer `offered`. The row is read again to name what
        // closed it: the owner's cancel, a newer offer expiring it, or the
        // other answer (`OWNERSHIP_OFFER_ANSWERED`).
        // A refusal below throws, which rolls this flip back with it.
        const answeredStatus = isAccepted
          ? CommunityOwnershipOfferStatus.Accepted
          : CommunityOwnershipOfferStatus.Declined;
        const updated = await offersRepo.update(
          { id: offerId, status: CommunityOwnershipOfferStatus.Offered },
          { status: answeredStatus, respondedAt },
        );
        if (updated.affected !== 1) {
          const closedOffer = await offersRepo.findOne({
            where: { id: offerId },
          });
          throw CommunitiesService.closedOwnershipOfferRefusal(
            closedOffer ?? current,
          );
        }
        current.status = answeredStatus;
        current.respondedAt = respondedAt;

        let targetMembership: CommunityMember | null = null;
        if (isAccepted) {
          // An owner erased since the offer was made leaves `fromOwnerId`
          // null (ON DELETE SET NULL), and an ownerless community reads null
          // too, so a null owner of record refuses on its own.
          if (
            current.fromOwnerId === null ||
            lockedCommunity.ownerId !== current.fromOwnerId
          ) {
            throw new ConflictException({
              code: COMMUNITY_OWNERSHIP_OFFER_CODES.ownerChanged,
              message:
                'This community has changed hands since the offer was made, so it can no longer be accepted',
            });
          }
          targetMembership = await manager
            .getRepository(CommunityMember)
            .findOne({
              where: { communityId: lockedCommunity.id, userId },
            });
          if (!targetMembership) {
            throw new ConflictException({
              code: COMMUNITY_OWNERSHIP_OFFER_CODES.recipientNotMember,
              message:
                'You are no longer a member of this community, so the offer can no longer be accepted',
            });
          }
        }

        if (targetMembership) {
          await this.swapOwnerWithin(
            manager,
            lockedCommunity,
            current.fromOwnerId,
            targetMembership,
          );
        }
        return { offer: current, community: lockedCommunity };
      },
    );

    // The person who handed the community on is the actor of record in the
    // governance history; the accepting member is its target.
    const handedOnBy = offer.offeredByUserId ?? userId;
    if (offer.status === CommunityOwnershipOfferStatus.Accepted) {
      await this.logGovernanceAction(
        community.id,
        handedOnBy,
        GovernanceLogAction.OwnershipTransferred,
        userId,
        { fromOwnerId: offer.fromOwnerId, ownershipOfferId: offer.id },
      );
      await this.notifyOwnershipTransferred(community, offer, userId);
    } else if (offer.offeredByUserId) {
      await this.notifyOwnershipOfferBestEffort(
        offer.offeredByUserId,
        NotificationType.CommunityOwnershipOfferDeclined,
        community,
        userId,
      );
    }

    return this.toOwnershipOfferDTO(offer, community);
  }

  /**
   * Writes the `offered` row under a lock on the community row, so two
   * offers on the same community are decided one after the other. An offer
   * still at `offered` but past its `expiresAt` is closed to `expired` here,
   * since it would otherwise hold the single open slot forever. A lost race
   * for the slot surfaces as the partial unique index's violation, which
   * becomes the same 409.
   *
   * `fromOwnerId` is read off the LOCKED row: it is the owner of record the
   * accept is later checked against.
   */
  private async insertOwnershipOffer(
    community: Community,
    offereeId: string,
    actorId: string,
  ): Promise<CommunityOwnershipOffer> {
    const offeredAt = new Date();
    const expiresAt = new Date(
      offeredAt.getTime() +
        COMMUNITY_OWNERSHIP_OFFER_TTL_DAYS * 24 * 60 * 60 * 1000,
    );
    try {
      return await this.dataSource.transaction(async (manager) => {
        const offersRepo = manager.getRepository(CommunityOwnershipOffer);
        const lockedCommunity = await manager.getRepository(Community).findOne({
          where: { id: community.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!lockedCommunity) {
          throw communityRefusal('COMMUNITY_NOT_FOUND');
        }
        if (lockedCommunity.ownerId !== community.ownerId) {
          throw new ConflictException({
            code: COMMUNITY_OWNERSHIP_OFFER_CODES.ownerChanged,
            message: 'This community has changed hands in the meantime',
          });
        }

        const openOffer = await offersRepo.findOne({
          where: {
            communityId: community.id,
            status: CommunityOwnershipOfferStatus.Offered,
          },
        });
        if (openOffer) {
          if (
            effectiveOfferStatus(openOffer, offeredAt) ===
            CommunityOwnershipOfferStatus.Offered
          ) {
            throw CommunitiesService.ownershipOfferOpen();
          }
          await offersRepo.update(
            { id: openOffer.id, status: CommunityOwnershipOfferStatus.Offered },
            { status: CommunityOwnershipOfferStatus.Expired },
          );
        }

        return offersRepo.save(
          offersRepo.create({
            communityId: community.id,
            offereeId,
            offeredByUserId: actorId,
            fromOwnerId: lockedCommunity.ownerId,
            status: CommunityOwnershipOfferStatus.Offered,
            offeredAt,
            expiresAt,
            respondedAt: null,
          }),
        );
      });
    } catch (error) {
      if (isUniqueViolation(error, 'UQ_community_ownership_offers_open')) {
        throw CommunitiesService.ownershipOfferOpen();
      }
      throw error;
    }
  }

  /**
   * The owner swap an accepted offer performs, inside the caller's
   * transaction. The outgoing owner of record stays on the roster, demoted
   * to mod, BEFORE the promotion, so the one-owner partial unique index
   * (`UQ_community_members_one_owner`) never sees two owner rows. Guarded on
   * the row still reading `owner` so a retry cannot double-demote.
   *
   * The community has an owner again, so any open "owner unreachable" flag
   * (`needsOwnerReviewAt`) is cleared with the swap, as the admin
   * reassignment and the orphan promotion clear it.
   */
  private async swapOwnerWithin(
    manager: EntityManager,
    community: Community,
    previousOwnerId: string | null,
    targetMembership: CommunityMember,
  ): Promise<void> {
    const communitiesRepo = manager.getRepository(Community);
    const membersRepo = manager.getRepository(CommunityMember);

    community.ownerId = targetMembership.userId;
    community.needsOwnerReviewAt = null;
    await communitiesRepo.save(community);

    if (previousOwnerId !== null) {
      const previousOwnerMembership = await membersRepo.findOne({
        where: { communityId: community.id, userId: previousOwnerId },
      });
      if (
        previousOwnerMembership &&
        previousOwnerMembership.role === RosterRole.Owner
      ) {
        previousOwnerMembership.role = RosterRole.Mod;
        await membersRepo.save(previousOwnerMembership);
      }
    }

    targetMembership.role = RosterRole.Owner;
    await membersRepo.save(targetMembership);
  }

  /** The offer repository, read through the data source so the transaction
   * paths and the plain reads share one entity registration. */
  private ownershipOffers(): Repository<CommunityOwnershipOffer> {
    return this.dataSource.getRepository(CommunityOwnershipOffer);
  }

  /** One offer plus the two member refs it displays. The list path batches
   * its own refs and calls the mapper directly. */
  private async toOwnershipOfferDTO(
    offer: CommunityOwnershipOffer,
    community: Pick<Community, 'slug' | 'name'>,
  ): Promise<CommunityOwnershipOfferDTO> {
    const userIds = [offer.offereeId];
    if (offer.offeredByUserId) userIds.push(offer.offeredByUserId);
    const refs = await new MemberLookup(this.profiles).byUserIds(userIds);
    return toCommunityOwnershipOfferDTO(
      offer,
      community,
      refs.get(offer.offereeId) ?? null,
      offer.offeredByUserId ? (refs.get(offer.offeredByUserId) ?? null) : null,
    );
  }

  private static ownershipOfferMemberNotFound(): NotFoundException {
    return new NotFoundException({
      code: COMMUNITY_OWNERSHIP_OFFER_CODES.memberNotFound,
      message: 'Member not found',
    });
  }

  private static noOpenOwnershipOffer(): NotFoundException {
    return new NotFoundException({
      code: COMMUNITY_OWNERSHIP_OFFER_CODES.notFound,
      message: 'This community has no open ownership offer',
    });
  }

  private static ownershipOfferOpen(): ConflictException {
    return new ConflictException({
      code: COMMUNITY_OWNERSHIP_OFFER_CODES.openOfferExists,
      message:
        'This community already has an open ownership offer. Cancel it before offering it to somebody else.',
    });
  }

  private static ownershipOfferAlreadyAnswered(): ConflictException {
    return new ConflictException({
      code: COMMUNITY_OWNERSHIP_OFFER_CODES.alreadyAnswered,
      message: 'This offer has already been answered',
    });
  }

  private static ownershipOfferExpired(
    offer: Pick<CommunityOwnershipOffer, 'expiresAt'>,
  ): ConflictException {
    return new ConflictException({
      code: COMMUNITY_OWNERSHIP_OFFER_CODES.expired,
      message: 'This offer has expired',
      expiresAt: offer.expiresAt.toISOString(),
    });
  }

  /**
   * The refusal for answering an offer that is no longer `offered`, named by
   * what closed it: the owner withdrew it (`OWNERSHIP_OFFER_CANCELLED`), it
   * lapsed or a newer offer closed it as expired (`OWNERSHIP_OFFER_EXPIRED`),
   * or the member already accepted or declined it (`OWNERSHIP_OFFER_ANSWERED`).
   */
  private static closedOwnershipOfferRefusal(
    offer: Pick<CommunityOwnershipOffer, 'status' | 'expiresAt'>,
  ): ConflictException {
    if (offer.status === CommunityOwnershipOfferStatus.Cancelled) {
      return new ConflictException({
        code: COMMUNITY_OWNERSHIP_OFFER_CODES.cancelled,
        message: 'The owner withdrew this offer',
      });
    }
    if (offer.status === CommunityOwnershipOfferStatus.Expired) {
      return CommunitiesService.ownershipOfferExpired(offer);
    }
    return CommunitiesService.ownershipOfferAlreadyAnswered();
  }

  /** The newest offer on file for a community, whatever its status. */
  private async latestOwnershipOffer(
    communityId: string,
  ): Promise<CommunityOwnershipOffer | null> {
    return this.ownershipOffers().findOne({
      where: { communityId },
      order: { offeredAt: 'DESC' },
    });
  }

  /**
   * The owner-side refusal when the cancel's conditional flip finds the
   * offer it just read already closed: 409 `OWNERSHIP_OFFER_ANSWERED` when
   * the member accepted or declined it in between, 404
   * `OWNERSHIP_OFFER_NOT_FOUND` for any other close.
   */
  private async lostCancelRaceRefusal(
    offerId: string,
  ): Promise<ConflictException | NotFoundException> {
    const closedOffer = await this.ownershipOffers().findOne({
      where: { id: offerId },
    });
    if (
      closedOffer?.status === CommunityOwnershipOfferStatus.Accepted ||
      closedOffer?.status === CommunityOwnershipOfferStatus.Declined
    ) {
      return CommunitiesService.ownershipOfferAlreadyAnswered();
    }
    return CommunitiesService.noOpenOwnershipOffer();
  }

  // `public` joins land on the roster instantly. On every other tier a live
  // pending `CommunityInvite` admits its holder at once and flips to
  // `accepted` (PRD-140, PRD-141), so an invitee to a `request` community is
  // let in by the invitation its staff sent. Without one, `request` creates a
  // pending `CommunityJoinRequest` for an owner/mod to triage, and the two
  // invitation tiers refuse: 404 for `private` (which never confirms it
  // exists) and `invite_required` for `invite` (which is publicly listed, so
  // refusing loudly leaks nothing). Idempotent throughout: already being on
  // the roster short-circuits to `joined` regardless of tier, so a repeat call
  // (or a UI double-click) never 500s.
  async join(
    slug: string,
    userId: string,
    dto: JoinCommunityInput,
  ): Promise<JoinResultDTO> {
    const community = await this.loadOr404(slug);

    // Bans are checked FIRST, before the roster short-circuit and before every
    // tier gate, because a ban applies to every access tier: the loop it exists
    // to close is exactly "removed from a public community, re-joins in one
    // tap". `community_bans` outlives the roster row that was deleted, which
    // is why it is a separate table (see `CommunityBan`).
    await this.assertNotBanned(community, userId);

    const existingMembership = await this.members.findOne({
      where: { communityId: community.id, userId },
    });
    if (existingMembership) {
      return { outcome: 'joined', role: RosterRole.Member, request: null };
    }

    // Everything `getBySlug` 404s, this route must 404 too (BE-COM-17). It
    // used to check `frozenAt` and nothing else, so a caller could confirm a
    // private community exists purely from the status code (201 here vs 404
    // there), and staff of a private or archived community received
    // join-request notifications from people who should never have known it
    // was there. Existing members short-circuit above, so none of this
    // touches someone already on the roster.
    if (community.archivedAt != null) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    // The caller's standing invitation, read once for every tier with a door
    // to open: `private`, `invite` and `request`. A `public` community admits
    // everyone already, so an invitation there has nothing to add. Loaded
    // here, after the gates above, because each of them is cheaper and
    // refuses more people, and an invitation overrides none of them: it opens
    // the door those gates leave shut and leaves a ban, a takedown, a freeze
    // and the house rules exactly where they were.
    const pendingInvite =
      community.accessTier !== AccessTier.Public
        ? await this.pendingInviteFor(community.id, userId)
        : null;
    if (community.accessTier === AccessTier.Private && !pendingInvite) {
      // No membership (checked above), no invitation, and the tier is
      // invitation-only — exactly the case `getBySlug` refuses to confirm the
      // existence of. Refused HERE, before the moderation/freeze gates below,
      // so that a private community can never be inferred from a 403 either.
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    // A space admits only people its parent already admitted, and a bar in
    // the parent bars every space under it. Checked after the private 404
    // above, so a private space is never confirmed by this 403. The parent's
    // view gate runs first, with the same 404 `getBySlug` answers, so a space
    // under a taken-down or archived parent is never confirmed either.
    if (community.parentId) {
      await this.assertParentViewable(community.parentId);
    }
    await this.assertMayJoinUnderParent(community, userId);
    const moderation = await this.contentModeration.stateFor(
      CommunitiesService.SUBJECT_TYPE,
      community.slug,
    );
    if (moderation.hidden || moderation.removed) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }

    // A frozen community stays visible but takes no new members until an
    // owner/mod lifts the freeze (see `Community.frozenAt`). Existing members
    // short-circuit above, so this only blocks a genuinely new join.
    //
    // DES-407. Coded, with the reason, so the join panel can say why the
    // community is paused (a manual pause, an emergency report, a pile-up of
    // reports, or a paused parent) in the member's own language.
    if (community.frozenAt) {
      throw new ForbiddenException({
        code: 'COMMUNITY_FROZEN',
        message:
          'This community is paused and is taking no new members right now.',
        frozenReason: community.frozenReason ?? null,
      });
    }

    // A `not_now` (or `not_a_fit`) decline sets a date before which this
    // applicant may not apply again. Checked after the existence gates above,
    // so a wait period can never confirm a community the caller should not
    // know about.
    await this.assertReapplyWindowPassed(community, userId);

    // House rules are agreed to at the door, per version. A community with no
    // rules has nothing to accept and this is a no-op.
    CommunitiesService.assertRulesAccepted(community, dto.acceptedRulesVersion);

    // The invitation is spent here, and it admits its holder straight to the
    // roster. Deliberately placed AFTER every gate above: the invitation is
    // the community's answer to "may this person come in", and it says
    // nothing about the ban, the takedown, the freeze, the reapply window or
    // the house rules, all of which still bind an invitee exactly as they
    // bind anybody else.
    //
    // A `requiresSecondVouch` community admits an invitee without a platform
    // vouch, and that is deliberate. The gate asks for one current member to
    // stand behind the applicant; an invitation can only have been sent by an
    // owner, co-owner or moderator of this community, each of them a member
    // by definition, and each of them naming this person on purpose. That is
    // the assurance the gate is asking for, given by somebody the community
    // trusts more than an arbitrary member. Routing an invitee into a review
    // queue the same staff would then approve would only add a wait.
    //
    // The ENG-428 ban-evasion hold below runs only on an instant public
    // admission, so an invitee on any tier returns from here without that
    // correlation check.
    if (pendingInvite) {
      const wasAccepted = await this.acceptInvite(pendingInvite, community);
      if (wasAccepted) {
        this.eventEmitter.emit(COMMUNITY_MEMBER_JOINED, {
          communityId: community.id,
          userId,
        } satisfies CommunityMemberJoinedEvent);
        return { outcome: 'joined', role: RosterRole.Member, request: null };
      }
      // The invitation was revoked or declined between the read above and the
      // write. Fall through and answer exactly as an uninvited caller would
      // have been answered, so a withdrawn invitation is not quietly honoured:
      // a 404 on `private`, `invite_required` on `invite`, and an ordinary
      // request on `request`.
      if (community.accessTier === AccessTier.Private) {
        throw communityRefusal('COMMUNITY_NOT_FOUND');
      }
    }

    // The `invite` tier's refusal (PRD-141). Until now this tier created an
    // ordinary pending request from anyone, so "only people you've invited can
    // get in" behaved exactly like `request` and the setting gated nothing.
    // The community is publicly listed, so naming the reason leaks nothing and
    // saves the caller waiting on a review that was never coming.
    if (community.accessTier === AccessTier.Invite) {
      return { outcome: 'invite_required', role: null, request: null };
    }

    // Second-vouch gate: a community that requires a vouch to join can only
    // instant-admit an applicant a current member has vouched for. An un-vouched
    // applicant to an otherwise-public community is routed to a reviewable
    // request rather than silently turned away — a mod (themselves a member)
    // can vouch, then approve. The `request` tier already creates a request;
    // the same gate is enforced again at approval in `triageJoinRequest`.
    // A space skips it: the parent already admitted this person, which is
    // the assurance the gate asks for.
    const instantJoinAllowed =
      community.accessTier === AccessTier.Public &&
      (Boolean(community.parentId) ||
        !community.requiresSecondVouch ||
        (await this.hasMemberVouch(community.id, userId)));

    // ENG-428. An open door admitted a returning banned member in one tap, and
    // the correlation ran only on queued requests. A joiner who correlates with
    // somebody THIS community banned is routed to the same reviewable request
    // the second-vouch gate uses, where `flagJoinRequests` badges them for the
    // moderators who issued the ban. The applicant is told only that a request
    // is with the mods, which is what every reviewed join says.
    const isHeldForBanEvasionReview =
      instantJoinAllowed &&
      (await this.communityBanEvasion.isMatchingCommunityBan(
        community.id,
        userId,
      ));

    if (instantJoinAllowed && !isHeldForBanEvasionReview) {
      // ON CONFLICT DO NOTHING absorbs a race between two concurrent joins
      // without a pre-check + 23505 — mirrors `CommunityPostsService
      // .addReaction`/`EventsService.addCohost`'s insert idiom.
      await this.members
        .createQueryBuilder()
        .insert()
        .into(CommunityMember)
        .values({
          communityId: community.id,
          userId,
          role: RosterRole.Member,
          // Recorded only when there were rules to agree to. Stamping an
          // acceptance for a community with no rules would write down a
          // consent nobody was asked for, and a later rules edit bumps
          // `rulesVersion` anyway, so this member is prompted then.
          ...CommunitiesService.rulesAcceptanceStamp(community),
        })
        .orIgnore()
        .execute();
      this.eventEmitter.emit(COMMUNITY_MEMBER_JOINED, {
        communityId: community.id,
        userId,
      } satisfies CommunityMemberJoinedEvent);
      return { outcome: 'joined', role: RosterRole.Member, request: null };
    }

    // A request-tier caller holding no live invitation, a second-vouch-gated
    // public join, or a public join held for ban-evasion review -> pending.
    // The two invitation tiers never reach here, and neither does a
    // request-tier invitee: each was answered above.
    return this.createJoinRequest(community, slug, userId, dto);
  }

  /**
   * Create a pending join request. Used by the request/invite/private tiers and
   * by a public community whose second-vouch gate the applicant hasn't met. The
   * partial-unique index on (community_id, user_id) WHERE status='pending' is
   * the real backstop against a double-request race; a hit surfaces here as
   * 23505 and converges on a 409.
   */
  private async createJoinRequest(
    community: Community,
    slug: string,
    userId: string,
    dto: JoinCommunityInput,
  ): Promise<JoinResultDTO> {
    try {
      const saved = await this.joinRequests.save(
        this.joinRequests.create({
          communityId: community.id,
          userId,
          note: dto.note ?? null,
          // A real column now, so a reviewer can read a queue by involvement
          // instead of parsing it back out of the free-text note. `note` is
          // untouched and keeps carrying whatever the client sends.
          involvement: dto.involvement ?? null,
        }),
      );
      const memberRef = await this.memberRefFor(userId);
      // Tell the owner + mods a request is waiting. Best-effort: a notification
      // failure must not fail the request itself. `createForRecipients` applies
      // the actor block/mute filter per recipient and drops the requester
      // themselves, so no self-notification is possible.
      await this.notifyStaffOfJoinRequest(community, slug, userId);
      return {
        outcome: 'requested',
        role: null,
        request: toJoinRequestDTO(saved, memberRef),
      };
    } catch (err) {
      if (isUniqueViolation(err)) {
        // PRD-411. Coded, so the join panel can tell the applicant their
        // request is already with the moderators.
        throw new ConflictException({
          code: 'COMMUNITY_JOIN_REQUEST_PENDING',
          message: 'A join request is already pending',
        });
      }
      throw err;
    }
  }

  /**
   * `DELETE /communities/:slug/join-requests/mine`: the applicant takes their
   * own pending request back (PRD-148).
   *
   * APPLICANT-SIDE ONLY. The row is found by the CALLER'S own user id, so a
   * moderator cannot reach anybody else's request through this route: giving
   * a request an answer is `triageJoinRequest`'s job, and taking one back is
   * the applicant's own act, which is why the two are separate doors.
   *
   * ## The row is deleted, not moved to a fourth status
   *
   * `JoinRequestStatus` has exactly three values, and a `withdrawn` fourth
   * would need an `ALTER TYPE ... ADD VALUE` migration plus a new state that
   * every reader of the enum has to learn (`myJoinRequestStatus` on the
   * detail, the triage queue, the invite skip check, the admin surfaces),
   * all to record that nothing happened. A withdrawn request IS the absence
   * of a request: no moderator acted on it, so there is no decision being
   * erased and no audit trail being lost. The only history a kept row would
   * carry is "this person changed their mind", which is precisely the thing
   * this endpoint exists to keep out of the community's view.
   *
   * Deleting is also what makes the member whole immediately, which is the
   * whole point of the row:
   *  - `UQ_community_join_requests_pending` is free the moment the row goes,
   *    so they can apply again in the same breath.
   *  - `assertReapplyWindowPassed` reads the most recent DECLINED request's
   *    `reapplyAfter`. A withdrawal touches no declined row, so it can neither
   *    leave a 30/180 day lock behind nor launder one away: only a `pending`
   *    row is ever deleted here, so a declined request (the row that carries a
   *    lock) cannot be withdrawn at all.
   *  - `buildDetail` reads the newest request of any status, so with the
   *    pending row gone the hero falls back to offering "Ask to join" again.
   *
   * ## Nobody is told
   *
   * No notification, deliberately. `notifyStaffOfJoinRequest` rang the
   * community's staff when the request was filed and the queue is read live,
   * so a withdrawn request simply stops appearing there: there is no decision
   * to retract and no work to undo. A second bell saying a member changed her
   * mind about a survivors' or coming-out group tells moderators something
   * about her they have no use for and she never offered. Same posture as
   * `CommunityInvitesService.revoke` and `declineMine`. Please do not "fix"
   * this by adding one.
   */
  async withdrawMyJoinRequest(slug: string, userId: string): Promise<void> {
    const community = await this.loadOr404(slug);

    // Existence posture, drawn exactly where `getBySlug` draws it: a `private`
    // community is confirmed only to somebody on its roster or holding a
    // request here. Anyone else gets the same 404 an unknown slug returns, so
    // this route can never be used to probe for one. Read only at that tier,
    // because every other tier's existence is already served by `getBySlug`
    // to any authenticated caller.
    if (community.accessTier === AccessTier.Private) {
      const [membership, anyRequest] = await Promise.all([
        this.members.findOne({ where: { communityId: community.id, userId } }),
        this.joinRequests.findOne({
          where: { communityId: community.id, userId },
        }),
      ]);
      if (!membership && !anyRequest) {
        throw communityRefusal('COMMUNITY_NOT_FOUND');
      }
    }

    // NO archive check HERE, deliberately, and it is the same exception
    // `removeMember` already makes for a self-leave: walking out is always the
    // member's own to do, and a room that closed with them still queued
    // outside it is the very complaint this endpoint answers. Nothing the
    // archive protects is touched by taking back your own request: no roster
    // row moves, no governance entry is written, no notification is sent, and
    // the community sees only one fewer name in a queue nobody can work.
    // Blocking it would leave the request standing until the archive is
    // reversed, at which point a moderator could decline it and write the
    // 30/180 day lock this whole method exists to spare them.

    // One guarded DELETE does the whole job atomically: `status = 'pending'`
    // in the criteria is what makes an already-answered request unwithdrawable
    // without a read-modify-write, and what makes a double-tap safe.
    const withdrawal = await this.joinRequests.delete({
      communityId: community.id,
      userId,
      status: JoinRequestStatus.Pending,
    });
    if (withdrawal.affected) return;

    // Nothing pending. Two of those cases are materially different from a
    // withdrawal and must be said out loud rather than answered with a
    // cheerful 204:
    const [membership, liveDecline] = await Promise.all([
      this.members.findOne({ where: { communityId: community.id, userId } }),
      this.joinRequests.findOne({
        where: {
          communityId: community.id,
          userId,
          status: JoinRequestStatus.Declined,
          reapplyAfter: MoreThan(new Date()),
        },
        order: { createdAt: 'DESC' },
      }),
    ]);
    // 1. They are on the roster. A request approved between opening the
    //    dialog and confirming it put them in the room, and telling them they
    //    withdrew would hide a membership they now hold.
    if (membership) {
      throw communityRefusal('COMMUNITY_ALREADY_MEMBER');
    }
    // 2. A decline with a LIVE reapply window. `assertReapplyWindowPassed`
    //    refuses a new request while such a window stands, so a live lock
    //    cannot predate the request being withdrawn: it can only mean a
    //    moderator declined this very request first. The date is in the body
    //    for the same reason it is in that refusal, so the client can say when
    //    rather than an unexplained no.
    if (liveDecline) {
      throw new ConflictException({
        code: 'JOIN_REQUEST_ALREADY_ANSWERED',
        message: `This request was answered before you took it back. You can apply again on ${liveDecline.reapplyAfter?.toISOString().slice(0, 10)}.`,
        reapplyAfter: liveDecline.reapplyAfter?.toISOString() ?? null,
      });
    }
    // Everything else (a double-tap, a request already withdrawn in another
    // tab, an old decline whose window has lapsed, no request ever filed)
    // leaves the caller in exactly the state a successful withdrawal leaves
    // them in: no pending request and free to apply again. Answering 204 is
    // therefore the truth, and it is what keeps a double-click from raising an
    // error at somebody who did nothing wrong.
  }

  /**
   * This member's LIVE invitation to this community, or null. Live means
   * pending, unexpired, sent by somebody who still holds a staff role here
   * (or in the parent), and with no block between inviter and invitee
   * (ENG-429, ENG-425). A dead row answers null, so `getBySlug` and `join`
   * treat its holder exactly as they treat anybody uninvited.
   * `UQ_community_invites_pending` keeps it to one row per person.
   */
  private async pendingInviteFor(
    communityId: string,
    userId: string,
  ): Promise<CommunityInvite | null> {
    return findLivePendingInvite(this.invites, communityId, userId);
  }

  /**
   * Spend an invitation: flip it to `accepted` and put its holder on the
   * roster, or report that it was no longer there to spend.
   *
   * Both writes live in ONE transaction, and the flip goes first as a GUARDED
   * update (`... AND status = 'pending'`), the same shape
   * `triageJoinRequest`'s claim uses and for the same reason: the pre-read in
   * `join` is a fast path, and without the guard a revoke landing between that
   * read and this write would be overwritten and the caller admitted to a
   * community that had just withdrawn its invitation. `affected === 0` means
   * somebody else got there first (a revoke, a decline, or a second concurrent
   * join), and nothing is inserted. The roster insert then carries `orIgnore`
   * so an applicant who is somehow already a member cannot 500 on the roster's
   * unique constraint.
   */
  private async acceptInvite(
    invite: CommunityInvite,
    community: Community,
  ): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const invitesRepo = manager.getRepository(CommunityInvite);
      const membersRepo = manager.getRepository(CommunityMember);

      // Re-read inside the transaction: a parent leave landing between
      // `join`'s check and this write must not admit a non-member to a space.
      // Throwing rolls the claim below back, so the invitation stays unspent.
      if (community.parentId) {
        await CommunitiesService.assertParentMembership(
          membersRepo,
          community.parentId,
          invite.invitedUserId,
        );
      }

      // `expires_at > now()` in the guard too (ENG-429): an invitation that
      // lapsed between the read and this write stays unspent.
      const claim = await invitesRepo
        .createQueryBuilder()
        .update(CommunityInvite)
        .set({
          status: CommunityInviteStatus.Accepted,
          respondedAt: () => 'now()',
        })
        .where('id = :id AND status = :pending AND expires_at > now()', {
          id: invite.id,
          pending: CommunityInviteStatus.Pending,
        })
        .execute();
      if (claim.affected === 0) return false;

      await membersRepo
        .createQueryBuilder()
        .insert()
        .into(CommunityMember)
        .values({
          communityId: community.id,
          userId: invite.invitedUserId,
          role: RosterRole.Member,
          // The invitee agreed to the rules at the door like everyone else:
          // `join` ran `assertRulesAccepted` before this was reached. See
          // `rulesAcceptanceStamp`.
          ...CommunitiesService.rulesAcceptanceStamp(community),
        })
        .orIgnore()
        .execute();
      return true;
    });
  }

  /**
   * Whether a current member of the community holds an active platform vouch for
   * the applicant — the "second vouch" a `requiresSecondVouch` community needs
   * before admitting someone. An empty roster (nobody to have vouched) is
   * trivially unmet.
   */
  private async hasMemberVouch(
    communityId: string,
    applicantId: string,
  ): Promise<boolean> {
    // One bounded `EXISTS` rather than loading every roster user id into
    // memory and passing them to `VouchService.hasActiveVouchFrom` as an
    // `IN (...)` list (BE-COM-36): that second query's parameter list grew
    // with the community, and a large community made every join attempt read
    // its whole roster first. Postgres can stop at the first matching pair.
    const match = await this.members
      .createQueryBuilder('m')
      .select('1', 'one')
      .where('m.community_id = :communityId', { communityId })
      .andWhere(
        `EXISTS (
           SELECT 1 FROM "vouches" v
           WHERE v.voucher_id = m.user_id
             AND v.vouchee_id = :applicantId
             AND v.withdrawn_at IS NULL
         )`,
        { applicantId },
      )
      .limit(1)
      .getRawOne<{ one: number }>();
    return match !== undefined && match !== null;
  }

  /**
   * Refuses a join by someone this community currently bars. Applies to EVERY
   * access tier, and runs before every other gate in `join`.
   *
   * Expiry is enforced by QUERY, never by a sweep job: the predicate is
   * `expires_at IS NULL OR expires_at > now()`, so a timed ban stops biting
   * the instant it runs out whether or not anything has deleted the row. The
   * spent row is then deleted on the way past, which is lazy expiry with
   * write-through, the pattern `JwtStrategy.liftExpiredRestriction` uses for
   * `users.restricted_until`. The DELETE is guarded on the row still being
   * expired, so a moderator re-banning the member between the read and the
   * write is never clobbered by a stale decision.
   *
   * The refusal now carries the terms. It used to be a bare "you cannot join,
   * contact its moderators", which named a route the product does not offer:
   * there is no way to message a community's moderators, and the ban reached
   * the member as nothing at all. So the reason the moderator wrote, the rule
   * they cited, and the date the bar lifts all travel with the 403. A member
   * who can read the terms of a sanction can decide whether to wait it out or
   * appeal it; a member who cannot can do neither.
   */
  private async assertNotBanned(
    community: Pick<Community, 'id'>,
    userId: string,
  ): Promise<void> {
    const ban = await this.bans.findOne({
      where: { communityId: community.id, userId },
    });
    if (!ban) return;

    const now = new Date();
    if (ban.expiresAt !== null && ban.expiresAt.getTime() <= now.getTime()) {
      await this.bans
        .createQueryBuilder()
        .delete()
        .from(CommunityBan)
        .where('id = :id AND expires_at IS NOT NULL AND expires_at <= :now', {
          id: ban.id,
          now,
        })
        .execute();
      return;
    }

    throw new ForbiddenException({
      code: 'BANNED_FROM_COMMUNITY',
      message: ban.expiresAt
        ? `You cannot join this community until ${ban.expiresAt.toISOString().slice(0, 10)}.`
        : 'You cannot join this community.',
      reason: ban.reason,
      expiresAt: ban.expiresAt?.toISOString() ?? null,
      rule: ban.ruleText,
    });
  }

  /**
   * The two parent gates on entering a space: no live bar in the parent, then
   * a parent roster row. The ban check runs first so a member barred from the
   * parent (whose parent row the ban removed) is told about the bar. No-op
   * for a top-level community.
   */
  private async assertMayJoinUnderParent(
    community: Pick<Community, 'parentId'>,
    userId: string,
  ): Promise<void> {
    if (!community.parentId) return;
    await this.assertNotBanned({ id: community.parentId }, userId);
    await CommunitiesService.assertParentMembership(
      this.members,
      community.parentId,
      userId,
    );
  }

  /** 403 `PARENT_MEMBERSHIP_REQUIRED` unless `userId` holds a roster row in
   *  the parent. Takes the repository so it can run inside a transaction. */
  private static async assertParentMembership(
    membersRepo: Repository<CommunityMember>,
    parentId: string,
    userId: string,
  ): Promise<void> {
    const parentMembership = await membersRepo.findOne({
      where: { communityId: parentId, userId },
    });
    if (!parentMembership) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Join the parent community first',
        code: PARENT_MEMBERSHIP_REQUIRED_CODE,
      });
    }
  }

  /**
   * Refuses a join filed before the reapply date a previous decline set. The
   * date is in the response so the client can say "you can apply again on the
   * 3rd" rather than an unexplained no.
   *
   * Reads the most recent declined request for this pair, so a later decline
   * always supersedes an earlier one. A NULL `reapplyAfter` means no wait,
   * never a permanent bar (that is a ban, in a different table).
   */
  private async assertReapplyWindowPassed(
    community: Community,
    userId: string,
  ): Promise<void> {
    const lastDecline = await this.joinRequests.findOne({
      where: {
        communityId: community.id,
        userId,
        status: JoinRequestStatus.Declined,
      },
      order: { createdAt: 'DESC' },
    });
    const reapplyAfter = lastDecline?.reapplyAfter ?? null;
    if (reapplyAfter && reapplyAfter.getTime() > Date.now()) {
      throw new ForbiddenException({
        code: 'REAPPLY_TOO_SOON',
        message: `This community asked you to apply again later. You can apply again on ${reapplyAfter.toISOString().slice(0, 10)}.`,
        reapplyAfter: reapplyAfter.toISOString(),
      });
    }
  }

  /**
   * A community with house rules only admits someone who agreed to the
   * CURRENT version of them. The refusal is a distinct, machine-readable 400
   * (`code: 'RULES_ACCEPTANCE_REQUIRED'`, plus the version to agree to), so
   * the client can tell it apart from every other 400 on this route and
   * re-prompt with the rules rather than showing a generic validation error.
   *
   * Static: it is a pure function of the community and the submitted version.
   */
  private static assertRulesAccepted(
    community: Community,
    acceptedRulesVersion: number | undefined,
  ): void {
    if (!community.rules.length) return;
    if (acceptedRulesVersion === community.rulesVersion) return;
    throw new BadRequestException({
      code: 'RULES_ACCEPTANCE_REQUIRED',
      message:
        "Please read and accept this community's house rules before joining.",
      rulesVersion: community.rulesVersion,
    });
  }

  /**
   * The `rules_accepted_at` / `rules_version_accepted` pair to stamp on a
   * roster row being created, as a spreadable partial. Empty for a community
   * with no rules: there was nothing to agree to, and recording an acceptance
   * anyway would be a consent nobody gave.
   */
  private static rulesAcceptanceStamp(
    community: Community,
  ): Partial<
    Pick<CommunityMember, 'rulesAcceptedAt' | 'rulesVersionAccepted'>
  > {
    if (!community.rules.length) return {};
    return {
      rulesAcceptedAt: new Date(),
      rulesVersionAccepted: community.rulesVersion,
    };
  }

  // Private + non-member -> 404, not 403, so existence isn't leaked — mirrors
  // `getBySlug`/`CommunityPostsService.assertViewable`. Beyond that, the tier
  // gate closes the roster to a non-member outright for every tier but
  // `public`, and only then does `rosterVisible` decide for `public`.
  //
  // BLOCKS SHAPE THE ROSTER for everyone outside the community's staff
  // (Decision 8). A viewer whose effective role here is anything below mod
  // (a plain member, a signed-in visitor to a public roster, a parent member
  // browsing a space) sees nobody they blocked and nobody who blocked them,
  // in both directions, the same severance the post feeds apply. The filter
  // lives inside the query, so the paginated `total`, the page boundaries and
  // the search matches all count only the people this viewer can see, and no
  // gap in a count points at the person hidden.
  //
  // Staff (owner, co-owner, mod, resolved through the same effective role the
  // gates above use, so a parent's staff keep it inside every space) read the
  // full roster. Moderation needs the whole record: a mod who blocked someone
  // still has to be able to find them on the roster to act on a report.
  //
  // Mutes leave the roster as it is. A mute quiets someone's posts for the
  // muter, and the membership record stays whole.
  async roster(
    slug: string,
    viewerId: string,
    page?: number,
    q?: string,
  ): Promise<Paginated<RosterEntryDTO>> {
    const community = await this.loadOr404(slug);
    const role = await this.myRole(community, viewerId);

    if (community.accessTier === AccessTier.Private && !role) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }

    // ENG-426. The roster follows the same interior rule as posts and
    // replies: a takedown closes it to everyone but the community's staff, an
    // archive to everyone off the roster, and a space under a gone, archived
    // or taken-down parent to everyone with no role in the space. Placed after
    // the private 404 above, so a private community is still only ever
    // answered with that same 404.
    await assertCommunityInteriorReadable({
      community,
      viewerRole: role,
      communities: this.communities,
      contentModeration: this.contentModeration,
    });

    // THE TIER GATE, ahead of `rosterVisible`. Every tier but `public` closes
    // its roster to a non-member outright: a `request`-tier community that
    // left `rosterVisible` on used to hand its whole roster to any signed-in
    // stranger who opened its URL, which is exactly the disclosure the tier
    // was chosen to prevent.
    if (isGatedTier(community.accessTier) && !role) {
      throw membersOnlyException();
    }

    // `rosterVisible` is now the `public` tier's own roster switch, and it is
    // the only tier left where a non-member can legitimately ask. It keeps its
    // owner-level permission and its meaning for members; what it no longer
    // does is stand alone as the whole gate.
    if (!community.rosterVisible && !role) {
      throw communityRefusal('COMMUNITY_ROSTER_PRIVATE');
    }

    const normalizedPage = normalizePage(page);
    const rosterMembersQuery = this.members
      .createQueryBuilder('m')
      .where('m.community_id = :communityId', { communityId: community.id })
      .orderBy('m.joined_at', 'ASC');

    // Decision 8 (see the note above the method): a viewer below staff loses
    // every member blocked in either direction, inside the query so `total`
    // agrees with the rows. Staff keep the full roster.
    const isStaffViewer = CommunitiesService.isStaffRole(role);
    if (!isStaffViewer) {
      this.blockFilter.excludeBlocked(
        rosterMembersQuery,
        viewerId,
        '"m"."user_id"',
      );
    }

    // Server-side search across the WHOLE roster, so a big community is
    // searchable at all: filtering only the pages already fetched can never
    // find the member on page nine. Expressed as an EXISTS against `profiles`
    // rather than a join, which keeps `paginate`'s `.skip()/.take()` clear of
    // the distinct-alias pass a joined ORDER BY runs into, and keeps `total`
    // counting matches rather than the whole roster.
    const searchTerm = q?.trim().slice(0, ROSTER_SEARCH_MAX_LENGTH);
    if (searchTerm) {
      const pattern = `%${escapeLikeTerm(searchTerm)}%`;
      rosterMembersQuery.andWhere(
        `EXISTS (
           SELECT 1 FROM "profiles" "rp"
           WHERE "rp"."user_id" = m.user_id
             AND ${ROSTER_SEARCH_HAYSTACK} LIKE ${foldedSearchTerm('rosterPattern')} ESCAPE '\\'
         )`,
        { rosterPattern: pattern },
      );
    }

    // PRD-507 and PRD-508, for every viewer staff included. A member whose
    // account is paused, suspended or inside the deletion grace was promised
    // "Your name is removed from member lists", and a member who chose "Hide
    // me for 24h" is hidden from every profile surface the way
    // `ProfilesService` hides them (`hidden_until` still in the future). Both
    // leave the roster inside the query, so `total` and the page agree and no
    // gap in a count points at them. The one exception is a viewer reading
    // their own row while hidden, matching the owner exception on their
    // profile. Their roster row is untouched, so they are back the moment
    // the account is active or the 24 hours are up.
    rosterMembersQuery.andWhere(
      `EXISTS (
         SELECT 1 FROM "users" "roster_user"
         INNER JOIN "profiles" "roster_profile"
           ON "roster_profile"."user_id" = "roster_user"."id"
         WHERE "roster_user"."id" = m.user_id
           AND "roster_user"."status" = :rosterActiveStatus
           AND (
             "roster_profile"."hidden_until" IS NULL
             OR "roster_profile"."hidden_until" <= now()
             OR "roster_user"."id" = :rosterViewerId
           )
       )`,
      { rosterActiveStatus: UserStatus.Active, rosterViewerId: viewerId },
    );

    return paginate(rosterMembersQuery, normalizedPage, async (rows) => {
      if (!rows.length) return [];
      const rosterUserIds = rows.map((member) => member.userId);
      const [profilesByUserId, marksByUserId] = await Promise.all([
        // `drop`: an account that went inactive between the page query and
        // this read leaves the page with nothing in its place.
        new MemberLookup(this.profiles).byUserIds(rosterUserIds, {
          inactive: 'drop',
        }),
        this.nameMarks.marksFor(community.id, rosterUserIds),
      ]);
      return rows
        .filter((member) => profilesByUserId.has(member.userId))
        .map((member) =>
          toRosterEntry(
            member,
            profilesByUserId.get(member.userId)!,
            nameMarksFor(marksByUserId, member.userId),
          ),
        );
    });
  }

  // The join-request queue stays unfiltered by blocks and mutes, for the same
  // reason `roster` above keeps its full record for staff: it is a moderation
  // queue, read only by staff. Silently hiding a join request
  // because the reviewing mod happens to have blocked (or muted) the applicant
  // would strand that request as permanently pending, with no one aware it
  // exists — a block by one mod would become an invisible, unaccountable veto.
  // A mod who cannot fairly triage a specific applicant should recuse
  // themselves; the queue must still show the work.
  /**
   * `POST /communities/:slug/tag-requests` — an owner/mod's free-text
   * "I wish this tag existed" feedback. Same owner/mod gate as `update`.
   * INFORMATIONAL ONLY: this never touches `COMMUNITY_TAGS` or
   * `Community.tags` — see `CommunityTagRequest`'s docstring. An admin
   * reviews the resulting inbox from `AdminCommunityTagRequestsController`.
   */
  async createTagRequest(
    slug: string,
    actorId: string,
    dto: CreateCommunityTagRequestDto,
  ): Promise<CommunityTagRequestResponseDTO> {
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, actorId);
    // The gate also refuses an archived community (409): nothing is left to
    // tag on a closed room, and the queue that answers these is worked by
    // people, whose time it would spend on a community nobody can post in.
    await this.assertOwnerOrMod(community, actorId);

    const saved = await this.tagRequests.save(
      this.tagRequests.create({
        communityId: community.id,
        requestedByUserId: actorId,
        label: dto.label.trim(),
        note: dto.note?.trim() ? dto.note.trim() : null,
      }),
    );
    // Tell whoever works the community-tag-request queue that a suggestion
    // landed. Awaited, but safe to await: `announce` catches everything
    // internally, so a notification failure can never fail this write.
    await this.adminQueueNotifications.announce(
      AdminQueueKey.CommunityTagRequests,
      saved.id,
    );
    return toCommunityTagRequestResponse(saved);
  }

  /**
   * `GET /communities/:slug/tag-requests`: this community's own suggestion
   * log, newest first, for the owner, a co-owner or a moderator (PRD-150).
   *
   * Filing a suggestion used to be the end of it: the request went to the
   * admin inbox, an admin resolved it, and the owner who sent it had nowhere
   * to look and nothing to read. This is that missing half. It shows what was
   * asked for and where each ask stands, so nobody files the same tag three
   * times wondering whether the first one arrived.
   *
   * STILL INFORMATIONAL ONLY. Reading this changes nothing and resolving a
   * request adds nothing to `COMMUNITY_TAGS` or to `Community.tags`: the
   * vocabulary is a hardcoded, code-reviewed array by deliberate product
   * decision (see `CommunityTagRequest`'s docstring), and `resolved` means an
   * admin has read the suggestion, never that the tag now exists.
   *
   * Authorization is `resolveStaffCommunityForRead`, the staff read gate the
   * invites, resources and bans list routes use, so a CO-OWNER is admitted
   * here exactly as they are there. It 404s an archived community, and staff
   * keep reading a taken-down one.
   *
   * BOUNDED BY A CAP rather than paginated, the `DEFAULT_LIST_LIMIT` idiom
   * this codebase uses for whole-array responses. A suggestion is free text
   * typed by hand by one of a single community's handful of staff, so 200 of
   * them is far past anything real, and newest-first means the rows that would
   * fall off a full log are the oldest and longest-settled. This is why it is
   * safe here and was NOT safe on `listJoinRequests`, whose cap hid the newest
   * arrivals in an oldest-first work queue.
   */
  async listTagRequests(
    slug: string,
    actorId: string,
  ): Promise<CommunityTagRequestsResponseDTO> {
    const { community } = await resolveStaffCommunityForRead(
      this.communities,
      this.members,
      slug,
      actorId,
      this.contentModeration,
    );

    const requests = await this.tagRequests.find({
      where: { communityId: community.id },
      // `id` breaks a `created_at` tie deterministically, so two suggestions
      // filed in the same statement cannot swap places between two reads of
      // the same log.
      order: { createdAt: 'DESC', id: 'DESC' },
      take: DEFAULT_LIST_LIMIT,
    });
    if (!requests.length) return { items: [] };

    // One lookup for the whole log, never one per row.
    const requesterRefs = await new MemberLookup(this.profiles).byUserIds([
      ...new Set(requests.map((request) => request.requestedByUserId)),
    ]);
    return {
      items: requests.map((request) =>
        toCommunityTagRequest(
          request,
          requesterRefs.get(request.requestedByUserId) ?? null,
        ),
      ),
    };
  }

  /**
   * The community's PENDING join-request queue, oldest first, paginated
   * (ENG-41).
   *
   * Supersedes the earlier BE-COM-36 note here, which capped the queue at
   * `DEFAULT_LIST_LIMIT` and called the cap "invisible to today's callers".
   * Bounding it was right; leaving it invisible was not. Oldest-first plus a
   * hard 200-row cap means the requests that fall off the end are the NEWEST
   * arrivals, so a community with 201 pending requests hid the most recent one
   * from every moderator and said nothing about it. The envelope now carries
   * `total`, so the queue can state its real size, and `page`, so a moderator
   * can reach every request in it.
   *
   * ORDERING STAYS OLDEST-FIRST, deliberately: this is a work queue, and the
   * request that has waited longest is the one that most needs an answer.
   * Newest-first would be the wrong sort for a queue even now that nothing is
   * hidden, so please do not "fix" it.
   *
   * The `EXISTS` against `profiles` is what keeps `total` honest. Every row is
   * rendered through a `MemberRef`, so a request whose applicant has no profile
   * row cannot be rendered at all and used to be dropped AFTER the fetch: the
   * count would then have included rows no moderator could ever see or act on.
   * Filtering in the query instead means `total` is exactly the number of
   * requests reachable through these pages. Expressed as `EXISTS` rather than a
   * join, the same way `roster` does it, so `paginate`'s `.skip()/.take()`
   * stays clear of the distinct-alias pass a joined query runs into.
   */
  async listJoinRequests(
    slug: string,
    actorId: string,
    query: ListJoinRequestsQuery = {},
  ): Promise<Paginated<CommunityJoinRequestDTO>> {
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, actorId);
    // A READ: an archived community's queue stays readable to its staff, and
    // staff keep reading a taken-down one.
    await this.assertStaffForRead(community, actorId);

    const page = normalizePage(query.page);
    const joinRequestsQuery = this.joinRequests
      .createQueryBuilder('request')
      .where('request.community_id = :communityId', {
        communityId: community.id,
      })
      .andWhere('request.status = :pending', {
        pending: JoinRequestStatus.Pending,
      })
      .andWhere(
        `EXISTS (
           SELECT 1 FROM "profiles" "applicant_profile"
           WHERE "applicant_profile"."user_id" = request.user_id
         )`,
      )
      // `created_at` alone is not a total order, so it is not a safe sort key for
      // offset pagination: two rows written in the same transaction share a
      // statement timestamp, and Postgres is then free to return that tie in
      // either order per query, which is how a row appears on two pages and
      // another appears on none. `id` breaks the tie deterministically. Same
      // reasoning as `PlatformSettingsService.listChanges`.
      .orderBy('request.created_at', 'ASC')
      .addOrderBy('request.id', 'ASC');

    return paginate(joinRequestsQuery, page, async (rows) => {
      if (!rows.length) return [];

      const applicantIds = rows.map((row) => row.userId);
      // Both lookups are batched across the WHOLE page, never per row: this
      // list is rendered one card per request, and a per-request query here
      // would be the N+1 that `statsForMany` exists to avoid elsewhere in this
      // service. Pagination narrowed what "the whole set" means; it did not
      // turn either lookup into a per-row call.
      const [refs, contexts] = await Promise.all([
        new MemberLookup(this.profiles).byUserIds(applicantIds),
        this.applicantContexts(community, actorId, applicantIds),
      ]);
      // Unreachable given the `EXISTS` above, and kept as a type-level guard so
      // `refs.get(...)!` is not an unchecked assertion.
      return rows
        .filter((row) => refs.has(row.userId))
        .map((row) =>
          toJoinRequestDTO(
            row,
            refs.get(row.userId)!,
            contexts.get(row.userId),
          ),
        );
    });
  }

  /**
   * The reviewer-side context for a whole queue of applicants, in THREE
   * batched queries total regardless of queue length (see
   * `JoinRequestApplicantContext`). Same discipline as `statsForMany`: one
   * query per metric across the id set, never one per row.
   *
   *  - account age comes from `users.created_at`;
   *  - shared connections reuse `ConnectionsService.visibleMutualCountsByUserIds`,
   *    which answers this question in batch and leaves out the mutuals the
   *    reviewer may not see (SEC-164);
   *  - shared communities is one grouped query, counting the OTHER
   *    communities an applicant is in that somebody on this community's
   *    roster is also in. This community itself is excluded (the applicant is
   *    not in it yet, and it would be a constant anyway).
   *
   * An applicant with no rows in a given lane simply reads 0.
   */
  private async applicantContexts(
    community: Community,
    reviewerId: string,
    applicantIds: string[],
  ): Promise<Map<string, JoinRequestApplicantContext>> {
    const contexts = new Map<string, JoinRequestApplicantContext>();
    if (!applicantIds.length) return contexts;

    const [accounts, sharedConnectionCounts, sharedCommunityRows] =
      await Promise.all([
        this.users.find({
          where: { id: In(applicantIds) },
          select: { id: true, createdAt: true },
        }),
        this.connectionsService.visibleMutualCountsByUserIds(
          reviewerId,
          applicantIds,
        ),
        // Alias kept lowercase on purpose: TypeORM quotes the alias it
        // generates, and an unquoted camelCase reference inside the raw
        // `EXISTS` below would fold to lowercase in Postgres and fail to
        // match it. Every alias in this file is lowercase for the same
        // reason.
        this.members
          .createQueryBuilder('applicant')
          .select('applicant.user_id', 'applicantId')
          .addSelect('COUNT(DISTINCT applicant.community_id)', 'sharedCount')
          .where('applicant.user_id IN (:...applicantIds)', {
            applicantIds,
          })
          .andWhere('applicant.community_id != :communityId', {
            communityId: community.id,
          })
          .andWhere(
            `EXISTS (
               SELECT 1
               FROM "community_members" "shared_membership"
               INNER JOIN "community_members" "roster_membership"
                 ON "roster_membership"."user_id" = "shared_membership"."user_id"
                AND "roster_membership"."community_id" = :communityId
               WHERE "shared_membership"."community_id" = applicant.community_id
             )`,
          )
          .groupBy('applicant.user_id')
          .getRawMany<{ applicantId: string; sharedCount: string }>(),
      ]);

    const createdAtByUserId = new Map(
      accounts.map((account) => [account.id, account.createdAt]),
    );
    const sharedCommunityCountByUserId = new Map(
      sharedCommunityRows.map((row) => [
        row.applicantId,
        Number(row.sharedCount),
      ]),
    );

    for (const applicantId of applicantIds) {
      const accountCreatedAt = createdAtByUserId.get(applicantId);
      // No `users` row means the account is gone; there is no context to
      // report, and the caller renders the request without it.
      if (!accountCreatedAt) continue;
      contexts.set(applicantId, {
        accountCreatedAt,
        sharedConnectionCount: sharedConnectionCounts.get(applicantId) ?? 0,
        sharedCommunityCount:
          sharedCommunityCountByUserId.get(applicantId) ?? 0,
      });
    }
    return contexts;
  }

  async triageJoinRequest(
    slug: string,
    id: string,
    actorId: string,
    input: TriageJoinRequestInput,
  ): Promise<CommunityJoinRequestDTO> {
    const { action } = input;
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, actorId);
    // The gate refuses an archived community with 409 after the role checks.
    // Approving somebody into an archived community would walk them into a
    // room they cannot post in, and `join` has refused every new applicant
    // since it was archived. Declines are refused with it: a request left in
    // the queue when the room closed is answered by the archive itself, and a
    // decline would write a reapply window against a community nobody can
    // apply to.
    await this.assertOwnerOrMod(community, actorId);
    // D2: a frozen community admits nobody new, staff included, so an
    // approval waits for the unfreeze and nothing is written. Declining stays
    // open while frozen.
    if (action === 'approve' && community.frozenAt != null) {
      throw communityRefusal('COMMUNITY_FROZEN_NO_APPROVALS');
    }

    const request = await this.joinRequests.findOne({
      where: { id, communityId: community.id },
    });
    if (!request) {
      throw communityRefusal('COMMUNITY_JOIN_REQUEST_NOT_FOUND');
    }
    if (request.status !== JoinRequestStatus.Pending) {
      throw communityRefusal('COMMUNITY_JOIN_REQUEST_RESOLVED');
    }

    // A live ban bars admission through this door too. `join` has always
    // checked `community_bans` first, but approving a pending request skipped
    // the table entirely, so a barred member with a request already in flight
    // could be waved back in by a moderator who had no way of knowing. Checked
    // on approve only: declining a barred applicant's request is always fine,
    // and `assertNotBanned` treats an expired ban as no ban and clears it.
    if (action === 'approve') {
      await this.assertNotBanned(community, request.userId);
      // A space admits only a current parent member, and never someone the
      // parent has barred since they applied.
      await this.assertMayJoinUnderParent(community, request.userId);
    }

    // Second-vouch gate at admission: even a mod can't approve until a current
    // member holds a vouch for the applicant (a mod is a member, so they can
    // vouch first, then approve). Only enforced on approve — declining is always
    // allowed. A space skips it: the parent already admitted the applicant.
    if (
      action === 'approve' &&
      !community.parentId &&
      community.requiresSecondVouch &&
      !(await this.hasMemberVouch(community.id, request.userId))
    ) {
      throw communityRefusal('COMMUNITY_VOUCH_REQUIRED');
    }

    const newStatus =
      action === 'approve'
        ? JoinRequestStatus.Approved
        : JoinRequestStatus.Declined;

    // The decline half of the decision, resolved once so the guarded UPDATE,
    // the in-memory entity and the notification all describe the same thing.
    // A decline with no kind (an older client) records no kind and no wait,
    // which is how `CommunityJoinRequest.declineKind` tells readers to treat
    // an unqualified decline.
    const declineKind =
      action === 'decline' ? (input.declineKind ?? null) : null;
    const declineReason =
      action === 'decline' ? input.declineReason?.trim() || null : null;
    const reapplyAfter = CommunitiesService.reapplyAfterFor(declineKind);

    const saved = await this.dataSource.transaction(async (manager) => {
      const joinRequestsRepo = manager.getRepository(CommunityJoinRequest);
      const membersRepo = manager.getRepository(CommunityMember);

      // Atomic conditional claim: flip `pending -> newStatus` only if the row
      // is STILL pending. The pre-transaction status check above is just a
      // fast-path; without this guarded UPDATE an approve and a decline racing
      // (or a double-approve) could both pass that check as read-modify-write,
      // and the approve branch could leave a just-declined applicant on the
      // roster. `affected === 0` means another call already resolved it — the
      // roster insert below is then skipped and we abort with a 409.
      const claim = await joinRequestsRepo
        .createQueryBuilder()
        .update(CommunityJoinRequest)
        .set({ status: newStatus, declineKind, declineReason, reapplyAfter })
        .where('id = :id AND status = :pending', {
          id: request.id,
          pending: JoinRequestStatus.Pending,
        })
        .execute();
      if (claim.affected === 0) {
        // Rolls the transaction back (nothing was inserted, since the roster
        // insert is gated on this claim succeeding).
        throw communityRefusal('COMMUNITY_JOIN_REQUEST_RESOLVED');
      }

      if (action === 'approve') {
        // Idempotent upsert: approving a request whose applicant is somehow
        // already a member must not 500 on the roster's unique constraint.
        await membersRepo
          .createQueryBuilder()
          .insert()
          .into(CommunityMember)
          .values({
            communityId: community.id,
            userId: request.userId,
            role: RosterRole.Member,
            // The applicant agreed to the rules when they applied, and this
            // is the roster row that records it. See `rulesAcceptanceStamp`.
            // Known limitation: the version they actually agreed to at
            // request time is not persisted on the request itself, so an
            // approval that lands after an owner edits the rules records the
            // CURRENT version. Fixing that properly needs an
            // `accepted_rules_version` column on `community_join_requests`.
            ...CommunitiesService.rulesAcceptanceStamp(community),
          })
          .orIgnore()
          .execute();
      }

      // Reflect the claimed status and the decline fields on the in-memory
      // entity for the DTO — the guarded UPDATE doesn't hydrate it.
      request.status = newStatus;
      request.declineKind = declineKind;
      request.declineReason = declineReason;
      request.reapplyAfter = reapplyAfter;
      return request;
    });

    // Fired only after the transaction above has committed the roster
    // insert, and only on the branch that actually wrote one — mirrors the
    // `action === 'approve'` gate on the insert itself.
    if (action === 'approve') {
      this.eventEmitter.emit(COMMUNITY_MEMBER_JOINED, {
        communityId: community.id,
        userId: saved.userId,
      } satisfies CommunityMemberJoinedEvent);
    }

    // Tell the applicant the outcome — they always have an account (a
    // `CommunityJoinRequest.userId` is a real member), so this in-app
    // notification always reaches them. No actor: it's the community telling
    // you about your own status, not a member action to filter on. Best-effort.
    try {
      await this.notifications.create(
        saved.userId,
        action === 'approve'
          ? NotificationType.JoinRequestApproved
          : NotificationType.JoinRequestDeclined,
        {
          source: 'community',
          communitySlug: slug,
          // The decline payload carries the KIND so the client can word "not
          // right now, here is when you can apply again" and "not a fit"
          // differently, and the date so it can say when. It also carries the
          // reviewer's `declineReason`, which is the column's stated purpose:
          // it is written FOR the applicant. The moderators' private channel
          // is `internalNote`, which no notification and no response body
          // ever includes.
          ...(action === 'decline'
            ? {
                declineKind,
                declineReason,
                reapplyAfter: reapplyAfter ? reapplyAfter.toISOString() : null,
              }
            : {}),
        },
      );
    } catch {
      // Intentionally ignored — the triage decision already committed.
    }

    const memberRef = await this.memberRefFor(saved.userId);
    return toJoinRequestDTO(saved, memberRef);
  }

  /**
   * The date a declined applicant may apply again, from the kind of "no" they
   * were given. NULL for an approve and for a decline that carried no kind,
   * which means no waiting period at all rather than a permanent bar.
   */
  private static reapplyAfterFor(
    declineKind: CommunityJoinRequestDeclineKind | null,
  ): Date | null {
    if (declineKind === CommunityJoinRequestDeclineKind.NotNow) {
      return new Date(Date.now() + REAPPLY_WAIT_DAYS_NOT_NOW * DAY_MS);
    }
    if (declineKind === CommunityJoinRequestDeclineKind.NotAFit) {
      return new Date(Date.now() + REAPPLY_WAIT_DAYS_NOT_A_FIT * DAY_MS);
    }
    return null;
  }

  /**
   * Fan the "someone wants to join" notification out to the owner and every
   * mod. Own try/catch so a notification failure never surfaces as a failed
   * join request. Deep-links to the community (where the triage queue lives).
   */
  private async notifyStaffOfJoinRequest(
    community: Community,
    slug: string,
    requesterId: string,
  ): Promise<void> {
    try {
      const recipientIds = await this.staffRecipientIds(community);
      await this.notifications.createForRecipients(
        recipientIds,
        NotificationType.JoinRequestReceived,
        { actorId: requesterId, source: 'community', communitySlug: slug },
        requesterId,
      );
    } catch {
      // Intentionally ignored — best-effort, same contract as the reply fan-out.
    }
  }

  /**
   * Self-leave or staff-remove.
   *
   * Guardrails, in the order enforced below:
   *  1. Anyone may remove THEMSELVES (leaving); removing anyone else requires
   *     owner/mod. On that staff branch authorization runs before anything
   *     reads the target's roster row (R3-01), so a caller off the staff tier
   *     gets the same 403 whether or not the slug names somebody on the
   *     roster, and learns nothing about who owns the community. The gate
   *     also refuses a staff removal in an archived community (409) and in a
   *     taken-down one.
   *  2. Only an OWNER-LEVEL actor (owner or co-owner) may remove another
   *     moderator. `setMemberRole` already refuses to let a mod demote a peer
   *     ("only the owner can change a moderator's role"), but `removeMember`
   *     used to block only the owner — so a mod could simply kick a peer mod
   *     off the roster instead, which is strictly stronger than the demotion
   *     the other rule forbids (BE-COM-07). The two agree: a mod's standing in
   *     a community can only be taken away from above, whichever route is
   *     used. A mod removing THEMSELVES is still a self-leave and stays
   *     allowed.
   *  3. Only the OWNER may remove a CO-OWNER. A co-owner holds owner-level
   *     powers, so letting one remove another would make the role
   *     self-consuming: two co-owners could race to unseat each other, and the
   *     owner would find their governance team dismantled by someone they
   *     appointed. This is one of the three powers the owner keeps alone (see
   *     the permission model at `isStaffRole`), read from the owner of record
   *     (`isCommunityOwnerOfRecord`).
   *  4. The owner is never removable — they'd orphan the community.
   *
   * REMOVAL BARS RETURN BY DEFAULT. Deleting the roster row alone means a
   * removed member re-joins a public-tier community in one tap, so a removal
   * also writes a `community_bans` row unless the caller explicitly passes
   * `allowReturn`. A member removing THEMSELVES never writes one, whatever
   * the caller sent: leaving is not a moderation act, and a member who leaves
   * must be able to come back.
   *
   * A PERMANENT BAR NEEDS A SECOND SIGNATURE (PRD-25). Omitting `banDays` used
   * to bar someone from this community forever on one person's say-so, while
   * the platform-level equivalent had required a second moderator since TS-12.
   * It now applies a 30-day bar at once and opens a hold
   * (`community_ban_ratifications`) for a second owner, co-owner or moderator
   * to sign inside 72 hours. The member is off the roster immediately either
   * way: only the permanence waits. A community with no second eligible
   * signatory opens no hold and the bar stands at 30 days, which the returned
   * outcome says out loud rather than leaving the caller to believe they did
   * something they did not.
   */
  async removeMember(
    slug: string,
    actorId: string,
    memberSlug: string,
    options: RemoveMemberOptions = {},
  ): Promise<CommunityRemovalOutcomeDTO> {
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, actorId);

    const targetUserId = await new MemberLookup(this.profiles).userIdForSlug(
      memberSlug,
    );
    // A slug with no profile is never a self-leave, so it takes the staff
    // branch and its role check below.
    const isSelfLeave = targetUserId !== null && targetUserId === actorId;
    // R3-01: on the staff branch the role check runs before anything below
    // reveals whether the slug is on this roster. A staff removal is a write
    // over somebody else, and the gate refuses it in an archived community
    // (409, PRD-143): it would cost that member the read-only history they
    // are entitled to and write a bar against a room nobody can enter. A
    // SELF-LEAVE skips the gate and stays open at every stage of a
    // community's life. Walking out is always the member's own to do, and an
    // archived community they can no longer leave would be a room that
    // closed with them still listed in it.
    const actorRole = isSelfLeave
      ? null
      : await this.assertOwnerOrMod(community, actorId);

    if (!targetUserId) {
      throw communityMemberNotOnRosterError();
    }
    const targetMembership = await this.members.findOne({
      where: { communityId: community.id, userId: targetUserId },
    });
    if (!targetMembership) {
      throw communityMemberNotOnRosterError();
    }

    if (!isSelfLeave) {
      // Rule 3, checked before rule 2 because it is the stricter of the two:
      // removing a co-owner is owner-only, read from the owner of record.
      if (
        targetMembership.role === RosterRole.CoOwner &&
        !isCommunityOwnerOfRecord(community, actorId)
      ) {
        throw communityRefusal('COMMUNITY_CO_OWNER_REMOVAL_OWNER_ONLY');
      }
      // Rule 2, mirroring `setMemberRole`'s rule 5 — see this method's doc
      // comment. Owner-level, so a co-owner may remove a mod.
      if (
        targetMembership.role === RosterRole.Mod &&
        !CommunitiesService.isOwnerLevelRole(actorRole)
      ) {
        throw communityRefusal('COMMUNITY_MOD_REMOVAL_OWNER_LEVEL_ONLY');
      }
    }

    if (targetMembership.role === RosterRole.Owner) {
      throw communityRefusal('COMMUNITY_OWNER_NOT_REMOVABLE');
    }

    // Leaving, removal and a ban in a parent all end the member's place in
    // every space of that parent, in the same transaction as the parent row.
    // A space they owned passes to the parent's owner, so every space keeps
    // an accountable owner.
    const { removedSpaceIds, reassignedSpaceIds } =
      await this.dataSource.transaction(async (manager) => {
        await manager
          .getRepository(CommunityMember)
          .delete({ id: targetMembership.id });
        if (community.parentId) {
          return { removedSpaceIds: [], reassignedSpaceIds: [] };
        }
        return this.subcommunityCascade.removeParentMemberFromSpaces(
          manager,
          community,
          targetUserId,
        );
      });
    for (const spaceId of reassignedSpaceIds) {
      await this.logGovernanceAction(
        spaceId,
        actorId,
        GovernanceLogAction.OwnershipTransferred,
        community.ownerId,
        { reason: 'parent_cascade', previousOwnerId: targetUserId },
      );
    }
    // Self-leave or staff-removal, either way the roster row is gone — the
    // card programme must not keep a former member's card working.
    // The cascade took them out of every space of this parent too, and each
    // of those rows is gone just the same.
    for (const communityId of [community.id, ...removedSpaceIds]) {
      this.eventEmitter.emit(COMMUNITY_MEMBER_LEFT, {
        communityId,
        userId: targetUserId,
      } satisfies CommunityMemberLeftEvent);
    }

    // A self-leave never bars the return, whatever `allowReturn` said: this
    // guard is explicit rather than relying on the caller, because the query
    // param is client-supplied and "leaving banned me from my own community"
    // is the worst possible way to be wrong here.
    //
    // The reason the actor typed, if any. It is the ban's reason when the
    // return is barred, and the note on the removal's audit row either way, so
    // it is named for what it is rather than for one of the two branches.
    const statedReason = options.reason?.trim() || null;
    const barOutcome =
      !isSelfLeave && !options.allowReturn
        ? await this.barReturn(community, actorId, targetUserId, statedReason, {
            banDays: options.banDays,
            ruleIndex: options.ruleIndex,
          })
        : null;
    const ban = barOutcome?.ban ?? null;
    const ratification = barOutcome?.ratification ?? null;
    const hasBarredReturn = ban !== null;

    // One entry, under the action that describes what actually happened. A
    // removal that bars the return and one that does not differ in whether the
    // person can come back, so the audit trail records them as different
    // actions rather than one action with a flag (see `MemberBanned`).
    await this.logGovernanceAction(
      community.id,
      actorId,
      hasBarredReturn
        ? GovernanceLogAction.MemberBanned
        : GovernanceLogAction.MemberRemoved,
      targetUserId,
      {
        removedBySelf: isSelfLeave,
        ...(hasBarredReturn && statedReason ? { reason: statedReason } : {}),
        // The terms of the bar, so the community's own governance log answers
        // "for how long, and under which rule" without a join onto
        // `community_bans` (a lifted ban deletes that row; this entry stays).
        ...(ban
          ? {
              banExpiresAt: ban.expiresAt?.toISOString() ?? null,
              ...(ban.ruleText !== null
                ? {
                    ruleIndex: ban.ruleIndex,
                    ruleVersion: ban.ruleVersion,
                    ruleText: ban.ruleText,
                  }
                : {}),
            }
          : {}),
      },
    );
    // A community ban is now written into `mod_audit_logs` as well (TS-10).
    // That table is what `POST /appeals` resolves an appeal's target from, so
    // until this row existed a community ban was the one sanction on the
    // platform that could not be argued with. Best effort inside the helper:
    // the removal has already committed.
    if (ban) {
      await this.governanceLog.logModerationAudit({
        actorUserId: actorId,
        action: COMMUNITY_BAN_AUDIT_ACTION,
        targetUserId,
        note: statedReason,
        duration: ban.expiresAt ? ban.expiresAt.toISOString() : null,
      });
    } else if (!isSelfLeave) {
      // PRD-28. The mirror the branch above writes used to be the ban's alone,
      // so a removal that let the member come back wrote `governance_log` and
      // nothing else, and the appeal machinery reading `mod_audit_logs` could
      // not see it. Being able to rejoin is not the same as being able to
      // contest the decision, and the decision was the part with no record.
      //
      // A SELF-LEAVE WRITES NOTHING HERE, for the same reason it writes no ban
      // and sends no notification: leaving is not a moderation act, and
      // "you appealed leaving your own community" is the worst possible way to
      // be wrong. Same guard, deliberately spelled out rather than inferred.
      //
      // Its own action string, so the appeals queue can tell a removal from a
      // bar (`COMMUNITY_REMOVAL_AUDIT_ACTION`). Best effort inside the helper,
      // exactly like the ban: the removal has already committed, so a mirror
      // that cannot be written must never fail the request.
      await this.governanceLog.logModerationAudit({
        actorUserId: actorId,
        action: COMMUNITY_REMOVAL_AUDIT_ACTION,
        targetUserId,
        note: statedReason,
        // A removal serves no term. The member may come back the same minute,
        // so there is no end date to record and none to display.
        duration: null,
      });
    }
    // A self-leave doesn't need a "you were removed" notification telling the
    // member the thing they themselves just did. One notification per
    // removal: `CommunityBanned` when the return was barred, the plain
    // `CommunityMemberRemoved` for the tidy-up case, never both.
    if (!isSelfLeave) {
      if (ban) {
        await this.notifyMemberBanned(community, actorId, ban);
      } else {
        await this.notifyMemberRemoved(community, actorId, targetUserId);
      }
    }

    // PRD-25. The route used to answer 204, which was honest while a removal
    // had one possible outcome. Asking for a permanent bar now lands in three
    // different places, and a moderator told nothing would believe they got
    // the one they asked for.
    return toCommunityRemovalOutcomeDTO({
      isSelfLeave,
      hasBarredReturn,
      barExpiresAt: ban?.expiresAt ?? null,
      ratificationId: ratification?.id ?? null,
      ratificationExpiresAt: ratification?.expiresAt ?? null,
      hasNoSecondSignatory: barOutcome?.hasNoSecondSignatory ?? false,
    });
  }

  /**
   * Writes the `community_bans` row a removal leaves behind, and hands the
   * caller the row that is now in force. `ON CONFLICT DO NOTHING` against the
   * unique (community, user) index, so re-removing someone already banned is
   * a no-op rather than a 23505; the ban already on file is what stands, and
   * that is the row returned.
   *
   * `banDays` is the lighter rung (TS-10): with it the bar ends by the clock,
   * without it the bar is permanent, which is what every community ban was
   * until now. `ruleIndex` cites one of the community's house rules (TS-15);
   * the version and the rule's exact wording are snapshotted with it, so the
   * record still reads correctly after the rules are rewritten. An index that
   * falls outside the current rules is dropped rather than stored.
   *
   * NO `banDays` MEANS "PERMANENT", AND PERMANENT NEEDS TWO PEOPLE (PRD-25).
   * What that writes now is a 30-day bar plus a hold for a second owner,
   * co-owner or moderator to sign, so the member is out of the room at once and
   * only the permanence waits. If this community has nobody else who could
   * sign, no hold is opened and the 30-day bar is the whole sanction: a solo
   * owner does not get to bar someone for life on their own signature, and
   * that is the case the finding was most worried about. The caller is handed
   * `hasNoSecondSignatory` so it can say so.
   *
   * Only the WRITE lives here. Listing, revising and lifting bans is a
   * separate surface with its own service.
   */
  private async barReturn(
    community: Community,
    actorId: string,
    targetUserId: string,
    reason: string | null,
    terms: { banDays?: number; ruleIndex?: number },
  ): Promise<{
    ban: CommunityBan | null;
    ratification: CommunityBanRatification | null;
    hasNoSecondSignatory: boolean;
  }> {
    const isPermanentRequested = terms.banDays === undefined;
    // A permanent request lands as the fallback term first. Everything after
    // this point treats it as an ordinary timed bar, and the hold below is the
    // only thing that can turn it back into a permanent one.
    const expiresAt = banExpiryFromDays(
      terms.banDays ?? COMMUNITY_BAN_UNRATIFIED_FALLBACK_DAYS,
    );
    const rule = resolveRuleSnapshot(
      community.rules,
      community.rulesVersion,
      terms.ruleIndex,
    );

    await this.bans
      .createQueryBuilder()
      .insert()
      .into(CommunityBan)
      .values({
        communityId: community.id,
        userId: targetUserId,
        bannedByUserId: actorId,
        reason,
        expiresAt,
        ruleIndex: rule?.ruleIndex ?? null,
        ruleVersion: rule?.ruleVersion ?? null,
        ruleText: rule?.ruleText ?? null,
      })
      .orIgnore()
      .execute();

    // Ban evasion (TS-05). The bar is in place; record the correlation
    // material for the invite review queue. Emitted after the insert, never
    // awaited into it.
    const removed: AccountRemovedEvent = {
      userId: targetUserId,
      removalKind: RemovalKind.CommunityBan,
      communityId: community.id,
      removedAt: new Date(),
    };
    this.eventEmitter.emit(ACCOUNT_REMOVED, removed);

    // Read back rather than trusting the values just sent: on the conflict
    // path nothing was written and the ban already on file is the one whose
    // terms the member is actually serving, so it is the one the notification
    // and the audit rows have to describe.
    const ban = await this.bans.findOne({
      where: { communityId: community.id, userId: targetUserId },
    });

    // Nothing to ratify unless a permanent bar was asked for AND the bar now
    // in force has an end date to remove. A conflict-path row that is already
    // permanent needs no second signature: it got one, or it predates this
    // control, and re-proposing it would ask somebody to sign a decision that
    // has already been made.
    if (!isPermanentRequested || !ban || ban.expiresAt === null) {
      return { ban, ratification: null, hasNoSecondSignatory: false };
    }

    const ratification = await this.banRatifications.proposePermanentBar({
      community,
      ban,
      proposerUserId: actorId,
      reason,
    });
    return {
      ban,
      ratification,
      hasNoSecondSignatory: ratification === null,
    };
  }

  /**
   * `GET /me/communities` — every community the caller is actually *on the
   * roster of*, as a flat `{ slug, name, role, joinedAt }[]`.
   *
   * DELIBERATELY NOT PAGINATED, unlike `list()`. This is a membership index
   * the client needs *whole* (it keys a slug -> role map used to decide, for
   * any community it renders from any other source, whether the viewer is a
   * member). Serving it a page at a time is precisely the defect this
   * endpoint exists to fix: the previous workaround — filtering
   * `myRole !== null` across `GET /communities` — is incomplete by
   * construction, because that route is paginated and there is no guarantee
   * the caller's memberships fall on the pages fetched. A member's community
   * count is inherently small and bounded by deliberate human action (you
   * join communities one at a time), so the whole set is a safe response
   * size; if that ever stops being true the fix is a cap plus an explicit
   * signal, not silent truncation.
   *
   * Only `community_members` rows count. A *pending* `CommunityJoinRequest`
   * is not a membership and never appears here — it has no roster row at all,
   * so it is excluded structurally rather than by a filter. (`myJoinRequestStatus`
   * on the community card/detail is where a pending request surfaces.)
   *
   * NOT block-filtered, and there is nothing here to filter: every row
   * describes the caller's own relationship to a community, so no other
   * member's identity or content is exposed. (`BlockFilterService` shapes the
   * post feeds by author, and `roster` for a viewer below staff; see the
   * notes on `roster` and `listJoinRequests` for where the full record stays
   * with staff.)
   */
  async myCommunities(userId: string): Promise<MyCommunityDTO[]> {
    const rows = await this.members
      .createQueryBuilder('m')
      .innerJoin(Community, 'c', 'c.id = m.community_id')
      // Whether this community runs a live membership-card programme, carried
      // on the membership map itself so a cardless member's wallet can name
      // the communities a card could come from in ONE request. Resolved here
      // rather than by the client asking `GET /communities/:slug/card` once
      // per community, which is N requests to render one empty state.
      //
      // A LEFT JOIN over `IDX_community_cards_issuer_id`, and at most one row
      // can match (`UQ_community_cards_issuer`), so it cannot multiply the
      // membership rows. `is_enabled` is part of the ON clause on purpose: a
      // paused programme issues nothing today, and putting it in a WHERE
      // would turn the outer join into an inner one and drop communities.
      .leftJoin(
        CommunityCard,
        'card',
        'card.issuer_type = :cardIssuerType AND card.issuer_id = c.id AND card.is_enabled = TRUE',
        { cardIssuerType: CardIssuerType.Community },
      )
      .select('c.slug', 'slug')
      .addSelect('c.name', 'name')
      // `community` or `book_club`, so the client links the right path prefix.
      .addSelect('c.kind', 'kind')
      .addSelect('m.role', 'role')
      .addSelect('m.joined_at', 'joinedAt')
      // The id rather than a boolean expression: every driver agrees on
      // "there was a row or there was not", and `getRawMany` hands booleans
      // back inconsistently across pg versions.
      .addSelect('card.id', 'cardProgramId')
      // A space's parent id, resolved to `parentSlug` below in one batched
      // lookup. Null for a top-level community. Spaces are deliberately KEPT
      // in this listing (unlike the top-level-only browse/search/related
      // listings): a caller's own space memberships are as real as their
      // top-level ones, and this endpoint is the whole-set membership index
      // every other surface keys off.
      .addSelect('c.parent_id', 'parentId')
      .where('m.user_id = :userId', { userId })
      // An archived community drops out of the caller's membership map too, so
      // the client stops treating it as a live community they belong to.
      .andWhere('c.archived_at IS NULL')
      .orderBy('m.joined_at', 'DESC')
      .limit(DEFAULT_LIST_LIMIT)
      .getRawMany<{
        slug: string;
        name: string;
        kind: CommunityKind;
        role: RosterRole;
        joinedAt: Date;
        cardProgramId: string | null;
        parentId: string | null;
      }>();

    const distinctParentIds = [
      ...new Set(
        rows
          .map((row) => row.parentId)
          .filter((parentId): parentId is string => parentId !== null),
      ),
    ];
    const parents = distinctParentIds.length
      ? await this.communities.find({ where: { id: In(distinctParentIds) } })
      : [];
    const parentSlugById = new Map(
      parents.map((parent) => [parent.id, parent.slug]),
    );

    return rows.map((row) => ({
      slug: row.slug,
      name: row.name,
      kind: row.kind,
      role: row.role,
      joinedAt: new Date(row.joinedAt).toISOString(),
      hasCardProgram: row.cardProgramId !== null,
      parentSlug: row.parentId
        ? (parentSlugById.get(row.parentId) ?? null)
        : null,
    }));
  }

  /**
   * `PATCH /communities/:slug/members/:memberSlug` — promote a member to
   * moderator, or demote a moderator back to member.
   *
   * Authorization rules, in the order enforced below:
   *
   *  1. **Actor must be owner or mod**: the same `assertOwnerOrMod` gate
   *     `triageJoinRequest`, `update` and the staff branch of `removeMember`
   *     use. Checked *first*, before the target is even resolved, so an
   *     unauthorized caller learns nothing about who is on the roster. The
   *     gate also answers an archived community with 409
   *     `COMMUNITY_ARCHIVED` after the role checks, and a taken-down one
   *     with 403 `COMMUNITY_TAKEN_DOWN` for staff. This route has no self
   *     path at all (see rule 4).
   *  2. **Target must be on this roster** — unknown/inactive member slug, or
   *     a real member of some *other* community, both 404 `Member not found`,
   *     mirroring `removeMember`.
   *  3. **The owner's role is immutable.** Mirrors `removeMember`'s "the
   *     owner cannot be removed": the owner is the community's root of
   *     authority and `Community.ownerId` is the source of truth for it, so a
   *     roster row can't contradict it. Without this a *mod* could demote the
   *     owner and take over the community — the escalation this route most
   *     obviously invites. 400, not 403: the actor is allowed to be here, the
   *     requested change is the impossible part.
   *  4. **Nobody changes their own role.** Redundant in today's role set
   *     (an owner acting on themselves is caught by rule 3, a mod acting on
   *     themselves by rule 5) but stated explicitly so the invariant survives
   *     any future rule change — self-mutation is the classic escalation
   *     vector. Stepping down is done by leaving (`DELETE .../members/:me`),
   *     which is the self-service path that already exists.
   *  5. **Only an owner-level actor may change an existing moderator's
   *     role.** A mod may therefore only promote a plain `member` to `mod`;
   *     they may not demote a peer. Otherwise any single mod could
   *     unilaterally dismantle the rest of the mod team and become the sole
   *     moderator — a takeover from inside the mod tier, quietly and with
   *     nothing on the roster to show for it. `removeMember` enforces the same
   *     rule (BE-COM-07). It used to let a mod remove a peer mod outright, on
   *     the reasoning that removal is loud where a demotion is quiet — but
   *     loud does not make it weaker, and it left the exact takeover this rule
   *     forbids reachable through the next endpoint over. Both routes agree.
   *  6. **Only the OWNER may grant or revoke `co_owner`, or change the role
   *     of someone who already holds it.** Both directions of the same rule:
   *     a co-owner who could appoint another co-owner, or demote one, could
   *     rebuild the community's governance around themselves without the
   *     owner. This is one of the three owner-only powers in the permission
   *     model (see `isStaffRole`), read from the owner of record
   *     (`isCommunityOwnerOfRecord`). 403, since the actor's standing is the
   *     reason the change is refused.
   *
   * The rules are evaluated against the *current* roles only, never against
   * the role being requested, so authorization can't be steered by the body.
   * The requested value is consulted afterwards, and only to skip a no-op
   * write — the call is idempotent (re-promoting an existing mod, as the
   * owner, is a 200 with no UPDATE), matching this module's posture on
   * `join`, reaction-add and approve-triage.
   */
  async setMemberRole(
    slug: string,
    actorId: string,
    memberSlug: string,
    role: AssignableRole,
  ): Promise<MemberRoleDTO> {
    const community = await this.loadOr404(slug);
    await this.assert404IfPrivateOutsider(community, actorId);

    // 1. actor is owner/mod. The gate then refuses an archived community
    //    with 409: its roster is a record of who was there, and handing
    //    somebody moderator standing over a room that takes no writes changes
    //    nothing anybody can act on.
    const actorRole = await this.assertOwnerOrMod(community, actorId);

    // 2. target is on this roster
    const targetUserId = await new MemberLookup(this.profiles).userIdForSlug(
      memberSlug,
    );
    if (!targetUserId) {
      throw communityMemberNotOnRosterError();
    }
    const targetMembership = await this.members.findOne({
      where: { communityId: community.id, userId: targetUserId },
    });
    if (!targetMembership) {
      throw communityMemberNotOnRosterError();
    }

    // 3. the owner's role can never change
    if (targetMembership.role === RosterRole.Owner) {
      throw communityRefusal('COMMUNITY_OWNER_ROLE_FIXED');
    }

    // 4. no self role change
    if (targetUserId === actorId) {
      throw communityRefusal('COMMUNITY_OWN_ROLE_FIXED');
    }

    // 6a. only the owner of record may change a co-owner's role (checked
    //     before rule 5, being the stricter of the two)
    const isActorOwnerOfRecord = isCommunityOwnerOfRecord(community, actorId);
    if (targetMembership.role === RosterRole.CoOwner && !isActorOwnerOfRecord) {
      throw communityRefusal('COMMUNITY_CO_OWNER_ROLE_CHANGE_OWNER_ONLY');
    }

    // 6b. only the owner of record may GRANT co-owner, whoever the target is
    if (role === RosterRole.CoOwner && !isActorOwnerOfRecord) {
      throw communityRefusal('COMMUNITY_CO_OWNER_APPOINT_OWNER_ONLY');
    }

    // 5. only an owner-level actor may change a moderator's role
    if (
      targetMembership.role === RosterRole.Mod &&
      !CommunitiesService.isOwnerLevelRole(actorRole)
    ) {
      throw communityRefusal('COMMUNITY_MOD_ROLE_CHANGE_OWNER_LEVEL_ONLY');
    }

    if (targetMembership.role !== role) {
      const fromRole = targetMembership.role;
      targetMembership.role = role;
      await this.members.save(targetMembership);
      await this.logGovernanceAction(
        community.id,
        actorId,
        GovernanceLogAction.RoleChanged,
        targetUserId,
        { fromRole, toRole: role },
      );
      await this.notifyRoleChanged(
        community,
        actorId,
        targetUserId,
        fromRole,
        role,
      );
    }

    return { slug: community.slug, memberSlug, role };
  }

  // --- internals ---

  private async loadOr404(slug: string): Promise<Community> {
    const community = await this.communities.findOne({ where: { slug } });
    if (!community) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
    return community;
  }

  /**
   * The shared existence-oracle guard for `loadOr404` call sites that go on
   * to assert some ROLE (owner, owner/mod, staff) rather than returning
   * content straight away. `private` + no roster row -> 404, never 403: a
   * 403 from a role check ("only an owner or mod can do that") still tells an
   * off-roster caller the slug resolved to a real community, which is exactly
   * the disclosure a `private` tier exists to prevent. Answering 404 here,
   * the same 404 an unknown slug produces, is what keeps a private
   * community's existence unconfirmable to anyone not on its roster.
   *
   * Deliberately narrower than `getBySlug`'s and `join`'s own inline private
   * checks: those two carry a PENDING-INVITATION exception (an invitee must
   * be able to follow their invitation notification to the community), and
   * this helper does not. It is for call sites with no such exception; do
   * not fold `getBySlug` or `join` onto it, and do not add an invitation
   * lookup to it for their sake.
   */
  private async assert404IfPrivateOutsider(
    community: Community,
    viewerId: string,
  ): Promise<void> {
    if (community.accessTier !== AccessTier.Private) return;
    // Effective role, so parent staff (who hold no roster row in a space) can
    // still reach a private space they moderate.
    const role = await this.myRole(community, viewerId);
    if (!role) {
      throw communityRefusal('COMMUNITY_NOT_FOUND');
    }
  }

  /** Tier 1 of the permission model (see `isStaffRole`): the moderation gate,
   * passed by an owner, a CO-OWNER and a mod alike. Reads the EFFECTIVE role,
   * so inside a space parent staff pass on the role they inherit. Returns that
   * role on success, so callers that need to tell those three apart
   * (`update`, `removeMember`, `setMemberRole`) don't re-query for it.
   * Callers that only need the gate can keep ignoring the value.
   * The `moderateCommunity` act also answers a private outsider with a 404;
   * every caller already ran `assert404IfPrivateOutsider` on the same role
   * read, so that branch only repeats a check that has passed.
   *
   * The act is a WRITE, so the gate also answers a taken-down community
   * (403 `COMMUNITY_TAKEN_DOWN` for staff, 404 for everyone else, D3) and,
   * after the role checks, an archived one (409 `COMMUNITY_ARCHIVED`, D1).
   * An archived community is read-only for its staff as much as for its
   * members (PRD-143): it still opens for everybody on its roster (see
   * `getBySlug`) and takes no writes from anybody. The two exceptions are
   * deliberate and live elsewhere: `archive` itself is idempotent, and a
   * platform admin can reverse the archive through
   * `AdminCommunitiesService.unarchive`. */
  private async assertOwnerOrMod(
    community: Pick<
      Community,
      'id' | 'parentId' | 'accessTier' | 'slug' | 'archivedAt'
    >,
    userId: string,
  ): Promise<RosterRole> {
    const role = await this.myRole(community, userId);
    return enforceCommunityAct('moderateCommunity', {
      community,
      role,
      isTakenDown: communityTakedownProbe(this.contentModeration, community),
    });
  }

  /** The staff READ twin of `assertOwnerOrMod` (the `readAsStaff` act):
   * owner, co-owner or mod, own or inherited. Staff keep reading a
   * taken-down community and an archived one; anyone else off the staff
   * tier hears 404 for a taken-down community and 403
   * `COMMUNITY_STAFF_ROLE_REQUIRED` otherwise. */
  private async assertStaffForRead(
    community: Pick<Community, 'id' | 'parentId' | 'accessTier' | 'slug'>,
    userId: string,
  ): Promise<RosterRole> {
    const role = await this.myRole(community, userId);
    return enforceCommunityAct('readAsStaff', {
      community,
      role,
      isTakenDown: communityTakedownProbe(this.contentModeration, community),
    });
  }

  /** Tier 3 of the permission model (see `isStaffRole`): the owner-only gate,
   * read from `Community.ownerId` through `isCommunityOwnerOfRecord` (the
   * source of truth for ownership; a roster row can never contradict it).
   * Used by the community-level actions no co-owner or mod may reach
   * (`archive`, `offerOwnership`). On a space, `parent` is passed where the
   * parent's owner holds the same power (`archive`). Throws Forbidden
   * otherwise. */
  private assertOwner(
    community: Community,
    userId: string,
    parent: Community | null = null,
  ): void {
    if (!isCommunityOwnerOfRecord(community, userId, parent)) {
      throw communityRefusal('COMMUNITY_OWNER_ONLY');
    }
  }

  /** The caller's EFFECTIVE role (see `resolveEffectiveRole`): their own
   *  roster role at top level, and inside a space the higher of their own
   *  space role and the one inherited from parent staff. */
  private async myRole(
    community: Pick<Community, 'id' | 'parentId'>,
    userId: string,
  ): Promise<RosterRole | null> {
    return this.membership.effectiveRole(community, userId);
  }

  /** The parent of a space, or null for a top-level community (and for a
   *  parent row that is somehow gone, which the caller treats as absent). */
  private async loadParent(community: Community): Promise<Community | null> {
    if (!community.parentId) return null;
    return this.communities.findOne({ where: { id: community.parentId } });
  }

  // Resolves a single userId to a MemberRef, for mapping a join-request /
  // roster row this service itself just created or mutated. A miss here
  // would mean a data-integrity bug (an authenticated actor without a
  // profile row), not a legitimate empty state, so it 404s rather than
  // silently mapping to `null` (unlike `toMemberRef`'s callers elsewhere,
  // which tolerate an optional/foreign profile being absent).
  private async memberRefFor(userId: string): Promise<MemberRef> {
    const refs = await new MemberLookup(this.profiles).byUserIds([userId]);
    const ref = refs.get(userId);
    if (!ref) {
      throw communityRefusal('COMMUNITY_MEMBER_PROFILE_NOT_FOUND');
    }
    return ref;
  }

  /**
   * Write one pending `CommunityInvite` per named member, ignoring anybody
   * who already holds one (`UQ_community_invites_pending`). The same
   * `ON CONFLICT DO NOTHING` idiom the roster insert in `join` uses, which is
   * what makes a double-submit and two moderators inviting the same person at
   * the same moment both harmless.
   */
  private async recordInvites(
    communityId: string,
    inviterUserId: string,
    invitedUserIds: string[],
  ): Promise<void> {
    if (!invitedUserIds.length) return;
    await this.invites
      .createQueryBuilder()
      .insert()
      .into(CommunityInvite)
      .values(
        invitedUserIds.map((invitedUserId) => ({
          communityId,
          invitedUserId,
          invitedByUserId: inviterUserId,
          status: CommunityInviteStatus.Pending,
        })),
      )
      .orIgnore()
      .execute();
  }

  /**
   * Community rows -> the ordinary `CommunityCardDTO` the discover grid
   * renders, keyed by community id, with the stats and the viewer's own role
   * resolved in two batched queries however many communities are passed.
   *
   * Public because `CommunityInvitesService` renders the same card on the
   * invitee's own invitations shelf (`GET /me/community-invites`) and must not
   * run a stats query per row to do it. Every other caller in this service
   * builds its cards the same way inline.
   */
  async cardsByCommunityId(
    communities: Community[],
    viewerId: string,
  ): Promise<Map<string, CommunityCardDTO>> {
    if (!communities.length) return new Map();
    const communityIds = communities.map((community) => community.id);
    const [stats, myRoles] = await Promise.all([
      this.statsForMany(communityIds),
      this.myRoleByCommunity(communities, viewerId),
    ]);
    return new Map(
      communities.map((community) => [
        community.id,
        toCommunityCard(
          community,
          stats.get(community.id) ?? EMPTY_STATS,
          myRoles.get(community.id) ?? null,
        ),
      ]),
    );
  }

  /** Batched `myRole`: one roster query over every community and parent. */
  private async myRoleByCommunity(
    communities: Pick<Community, 'id' | 'parentId'>[],
    userId: string,
  ): Promise<Map<string, RosterRole>> {
    return this.membership.effectiveRolesFor(communities, userId);
  }

  /**
   * Resolves the create form's `stewards` and `invites` slugs to user ids.
   * Writes NOTHING — both lists are invitations, and the only roster row
   * `create` writes is the creator's own `owner`.
   *
   * `stewards` used to be seeded straight into the roster as `mod` inside the
   * create transaction: no notification, no accept step, no way to decline
   * (BE-COM-06). Any member could therefore create a community under any name
   * and make up to 50 other members its moderators, who would then appear as
   * `mod` on the roster, in `myCommunities`, in the admin moderators list and
   * in admin trust-network derivation — a misattribution and harassment vector
   * on a safety platform. A steward is now told they were asked (the
   * notification carries `proposedRole: 'mod'`) and the owner promotes them
   * with `setMemberRole` once they have actually joined, which is the existing
   * consented path for handing someone moderator standing.
   *
   * Both lists are resolved in ONE batched lookup so an unknown/typo'd slug in
   * either behaves identically — it just resolves to nothing.
   *
   * System/house accounts (`User.isSystem`) are dropped: they are non-human
   * platform accounts nobody signs in as, so an invitation to one can never be
   * answered. Mirrors the house-account guardrail on `offerOwnership`.
   * `MemberLookup.userIdsForSlugs` already restricts to `active` users.
   *
   * Anyone without an accepted connection to the creator is dropped the same
   * silent way, from both lists: invitations travel along the inviter's own
   * connections only, the rule `CommunityInvitesService.invite` applies for
   * the rest of the community's life (`not_connected`).
   */
  private async resolveInvitees(
    ownerId: string,
    stewards: string[],
    invites: string[],
  ): Promise<{ stewardUserIds: string[]; invitedUserIds: string[] }> {
    const slugs = [...stewards, ...invites];
    if (!slugs.length) return { stewardUserIds: [], invitedUserIds: [] };

    const idBySlug = await new MemberLookup(this.profiles).userIdsForSlugs(
      slugs,
    );
    const resolvedIds = [...new Set(idBySlug.values())];
    const [systemUserIds, connectedUserIds] = resolvedIds.length
      ? await Promise.all([
          this.users
            .find({
              where: { id: In(resolvedIds), isSystem: true },
              select: { id: true },
            })
            .then((rows) => new Set(rows.map((user) => user.id))),
          this.connectionsService.acceptedConnectionsAmong(
            ownerId,
            resolvedIds,
          ),
        ])
      : [new Set<string>(), new Set<string>()];

    // The creator is trivially already on the roster, and nobody is invited
    // twice — a slug listed as BOTH a steward and an invite is only ever the
    // steward invitation (the stronger of the two).
    const seen = new Set<string>([ownerId]);
    const take = (slugList: string[]): string[] => {
      const out: string[] = [];
      for (const slug of slugList) {
        const userId = idBySlug.get(slug);
        if (
          !userId ||
          seen.has(userId) ||
          systemUserIds.has(userId) ||
          !connectedUserIds.has(userId)
        ) {
          continue;
        }
        seen.add(userId);
        out.push(userId);
      }
      return out;
    };

    const stewardUserIds = take(stewards);
    const invitedUserIds = take(invites);
    return { stewardUserIds, invitedUserIds };
  }

  /** The owner card's ref, `null` when the owner has no profile row. */
  private async ownerRefFor(ownerId: string): Promise<MemberRef | null> {
    const refs = await new MemberLookup(this.profiles).byUserIds([ownerId]);
    return refs.get(ownerId) ?? null;
  }

  private async buildDetail(
    community: Community,
    viewerId: string,
    myRole?: RosterRole | null,
    moderation?: ContentModerationState,
    // The viewer's standing invitation, when the caller already resolved one
    // (`getBySlug` does, to decide whether to serve a private community at
    // all). Omitted elsewhere, in which case it is looked up here for a
    // viewer with no known roster role and skipped entirely for a caller that
    // named one: only a non-member can hold an invitation that still means
    // anything.
    pendingInvite?: CommunityInvite | null,
  ): Promise<CommunityDetailDTO> {
    const [
      membership,
      stats,
      ownerRef,
      myJoinRequest,
      crops,
      invite,
      role,
      parent,
      parentMembership,
      givingMethodCount,
    ] = await Promise.all([
      // The viewer's own roster row, loaded even when the caller already
      // knows their role: `rulesVersionAccepted` lives on it, and it is what
      // lets the detail tell an existing member their agreement is out of
      // date after an owner edits the rules. One indexed lookup, the same
      // one `myRole` was doing.
      this.members.findOne({
        where: { communityId: community.id, userId: viewerId },
      }),
      this.statsFor(community.id),
      // `ownerId` is null for an ownerless (post-erasure, pre-promotion)
      // community, which has no profile to look up; the detail simply
      // renders no owner, with no throw and no `userId IS NULL` query.
      // Resolved through `MemberLookup` (PRD-507), so a paused or suspended
      // owner shows on the owner card as the "[deactivated member]" stand-in.
      community.ownerId
        ? this.ownerRefFor(community.ownerId)
        : Promise.resolve(null),
      this.joinRequests.findOne({
        where: { communityId: community.id, userId: viewerId },
        order: { createdAt: 'DESC' },
      }),
      this.mediaCropService.getMany(
        community.coverImageUrl ? [community.coverImageUrl] : [],
      ),
      pendingInvite !== undefined || myRole
        ? Promise.resolve(pendingInvite ?? null)
        : this.pendingInviteFor(community.id, viewerId),
      // The caller's `myRole` still wins when it passed one (it may describe
      // a role this request just wrote, which a fresh lookup would predate).
      // Absent one, the fallback resolves the EFFECTIVE role, so a parent
      // mod browsing a space with no roster row of their own still gets the
      // space's staff-only fields.
      myRole !== undefined
        ? Promise.resolve(myRole)
        : this.myRole(community, viewerId),
      this.loadParent(community),
      // Whether the viewer holds their OWN roster row in the parent (used
      // for the DTO's `parent.isMember`, which must not read as true off an
      // inherited role). Only meaningful, and only queried, when there is a
      // parent to check.
      community.parentId
        ? this.members.findOne({
            where: { communityId: community.parentId, userId: viewerId },
          })
        : Promise.resolve(null),
      // One indexed COUNT on `community_giving_methods.community_id`.
      this.givingMethods.count({ where: { communityId: community.id } }),
    ]);
    // The setup checklist counts load only for staff of a top-level
    // community, the same rule `toCommunityDetail` gates the block on.
    const shouldLoadSetupChecklist = isSetupChecklistViewer(role, community);
    const [subcommunityCount, setupChecklistCounts] = await Promise.all([
      // A space itself never hosts spaces, so its own count is always 0
      // without a query.
      community.parentId
        ? 0
        : this.visibleSubcommunityCount(community.id, viewerId),
      shouldLoadSetupChecklist
        ? this.setupChecklistCountsFor(community.id)
        : Promise.resolve(null),
    ]);
    const subcommunityContext: SubcommunityDetailContext = {
      parent,
      isParentMember: parentMembership != null,
      subcommunityCount,
      isRosterMember: membership != null,
    };
    return toCommunityDetail(
      community,
      stats,
      role,
      ownerRef,
      myJoinRequest?.status ?? null,
      moderation,
      crops,
      membership?.rulesVersionAccepted ?? null,
      invite?.createdAt ?? null,
      subcommunityContext,
      givingMethodCount,
      setupChecklistCounts,
    );
  }

  /**
   * How many live spaces under `parentId` the viewer can see, by the same
   * rule `SubcommunitiesService.list` filters with (`isSpaceVisibleTo`): a
   * private space counts only for viewers holding an effective role in it,
   * and a taken-down space only for its staff. A flat count leaked the
   * existence of private spaces through the Spaces tab badge.
   */
  private async visibleSubcommunityCount(
    parentId: string,
    viewerId: string,
  ): Promise<number> {
    const spaces = await this.communities.find({
      where: { parentId, archivedAt: IsNull() },
      select: { id: true, slug: true, accessTier: true, parentId: true },
    });
    if (!spaces.length) return 0;
    const [rolesBySpaceId, moderationBySlug] = await Promise.all([
      this.membership.effectiveRolesFor(spaces, viewerId),
      this.contentModeration.statesFor(
        CommunitiesService.SUBJECT_TYPE,
        spaces.map((space) => space.slug),
      ),
    ]);
    return spaces.filter((space) => {
      const moderation = moderationBySlug.get(space.slug);
      return isSpaceVisibleTo({
        accessTier: space.accessTier,
        viewerRole: rolesBySpaceId.get(space.id) ?? null,
        isTakenDown:
          moderation !== undefined && (moderation.hidden || moderation.removed),
      });
    }).length;
  }

  private async statsFor(communityId: string): Promise<CommunityStats> {
    const stats = await this.statsForMany([communityId]);
    return stats.get(communityId) ?? EMPTY_STATS;
  }

  /**
   * The two numbers the setup checklist reads. The staff count includes the
   * owner's own roster row. The post count covers Pulse and Discussion (one
   * table) and skips tombstones. One indexed count each.
   */
  private async setupChecklistCountsFor(
    communityId: string,
  ): Promise<CommunitySetupChecklistCounts> {
    const [staffCount, postCount] = await Promise.all([
      this.members.count({
        where: { communityId, role: In(ROSTER_TIER_ROLES.staff) },
      }),
      this.posts.count({ where: { communityId, deletedAt: IsNull() } }),
    ]);
    return { staffCount, postCount };
  }

  // Grouped-count pattern (mirrors `EventsService.summarize`): one query per
  // metric across the whole page/id-set instead of N+1 per-row lookups.
  private async statsForMany(
    communityIds: string[],
  ): Promise<Map<string, CommunityStats>> {
    const stats = new Map<string, CommunityStats>(
      communityIds.map((id) => [id, { ...EMPTY_STATS }]),
    );
    if (!communityIds.length) return stats;
    const since = new Date(Date.now() - WEEK_MS);

    // `memberCount` follows the roster rule (PRD-507, PRD-508): a paused,
    // suspended or deletion-grace account and a member hiding for 24 hours
    // are left out, so the number on the card agrees with the roster it
    // opens and a drop of one never points at who stepped away. The count
    // answers every viewer the same, so it carries no own-row exception.
    const memberRows = await this.members
      .createQueryBuilder('m')
      .select('m.community_id', 'communityId')
      .addSelect('COUNT(*)', 'count')
      .where('m.community_id IN (:...ids)', { ids: communityIds })
      .andWhere(
        `EXISTS (
           SELECT 1 FROM "users" "count_user"
           INNER JOIN "profiles" "count_profile"
             ON "count_profile"."user_id" = "count_user"."id"
           WHERE "count_user"."id" = m.user_id
             AND "count_user"."status" = :countActiveStatus
             AND (
               "count_profile"."hidden_until" IS NULL
               OR "count_profile"."hidden_until" <= now()
             )
         )`,
        { countActiveStatus: UserStatus.Active },
      )
      .groupBy('m.community_id')
      .getRawMany<{ communityId: string; count: string }>();
    for (const row of memberRows) {
      const s = stats.get(row.communityId);
      if (s) s.memberCount = Number(row.count);
    }

    const activeAuthors = new Map<string, Set<string>>(
      communityIds.map((id) => [id, new Set<string>()]),
    );

    const postRows = await this.posts
      .createQueryBuilder('p')
      .select('p.community_id', 'communityId')
      .addSelect('p.author_id', 'authorId')
      .where('p.community_id IN (:...ids)', { ids: communityIds })
      .andWhere('p.created_at >= :since', { since })
      .getRawMany<{ communityId: string; authorId: string }>();
    for (const row of postRows) {
      const s = stats.get(row.communityId);
      if (s) s.postsThisWeek += 1;
      activeAuthors.get(row.communityId)?.add(row.authorId);
    }

    const replyRows = await this.replies
      .createQueryBuilder('r')
      .innerJoin(CommunityPost, 'p', 'p.id = r.post_id')
      .select('p.community_id', 'communityId')
      .addSelect('r.author_id', 'authorId')
      .where('p.community_id IN (:...ids)', { ids: communityIds })
      .andWhere('r.created_at >= :since', { since })
      .getRawMany<{ communityId: string; authorId: string }>();
    for (const row of replyRows) {
      activeAuthors.get(row.communityId)?.add(row.authorId);
    }

    for (const [id, authors] of activeAuthors) {
      const s = stats.get(id);
      if (s) s.activeThisWeek = authors.size;
    }

    return stats;
  }

  // --- governance audit log + lifecycle notifications ---

  /**
   * Writes one `community_governance_log` entry. Best-effort: a logging
   * failure must never roll back the action it describes or surface to the
   * caller as a failed request — mirrors this module's existing posture on
   * notification failures (see `notifyStaffOfJoinRequest`).
   */
  private async logGovernanceAction(
    communityId: string,
    actorUserId: string | null,
    action: GovernanceLogAction,
    targetUserId?: string | null,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.governanceLog.log({
        communityId,
        actorUserId,
        action,
        targetUserId,
        metadata,
      });
    } catch (error) {
      this.logger.error(
        `Failed to write governance log (${action}) for community ${communityId}: ${
          error instanceof Error
            ? (error.stack ?? error.message)
            : String(error)
        }`,
      );
    }
  }

  /**
   * The owner + every mod on the roster, deduped and null-filtered — the
   * recipient set for staff-scoped notifications (join requests, freeze/
   * unfreeze). `Community.ownerId` can be null for an ownerless (post-
   * erasure, pre-promotion) community.
   */
  private async staffRecipientIds(community: Community): Promise<string[]> {
    const staff = await this.members.find({
      where: {
        communityId: community.id,
        role: In(ROSTER_TIER_ROLES.staff),
      },
      select: { userId: true },
    });
    return [
      ...new Set(
        [community.ownerId, ...staff.map((row) => row.userId)].filter(
          (id): id is string => id !== null,
        ),
      ),
    ];
  }

  /** Best-effort "your role changed" notification for `setMemberRole`. */
  private async notifyRoleChanged(
    community: Community,
    actorId: string,
    targetUserId: string,
    fromRole: RosterRole,
    toRole: RosterRole,
  ): Promise<void> {
    try {
      await this.notifications.create(
        targetUserId,
        NotificationType.CommunityRoleChanged,
        {
          actorId,
          source: 'community',
          communitySlug: community.slug,
          // `communityName` and `role` are what the bell allowlist forwards
          // for this kind; `fromRole`/`toRole` stay for any stored-row reader.
          communityName: community.name,
          role: toRole,
          fromRole,
          toRole,
        },
        actorId,
      );
    } catch {
      // Intentionally ignored — best-effort; the role change already committed.
    }
  }

  /** Best-effort "you were removed" notification for `removeMember` (never
   *  sent for a self-leave; see the caller). The payload names the community
   *  (PRD-413) and carries no actor, the same posture as `notifyMemberBanned`:
   *  the bell names the community and keeps the moderator who acted unnamed.
   *  `actorId` still travels as the block/mute argument. */
  private async notifyMemberRemoved(
    community: Community,
    actorId: string,
    targetUserId: string,
  ): Promise<void> {
    try {
      await this.notifications.create(
        targetUserId,
        NotificationType.CommunityMemberRemoved,
        {
          source: 'community',
          communitySlug: community.slug,
          communityName: community.name,
        },
        actorId,
      );
    } catch {
      // Intentionally ignored — best-effort; the removal already committed.
    }
  }

  /**
   * Best-effort "you were removed and cannot re-join" notification, sent in
   * place of `notifyMemberRemoved` when the removal barred the return. Own
   * try/catch, exactly like every other notify helper here: a notification
   * failure must never surface as a failed removal.
   *
   * The payload now carries the TERMS (TS-10): the reason the moderator
   * recorded, the rule they cited, and the date the bar lifts when it is a
   * timed one. A ban used to reach the member as a bare fact, which left them
   * unable to tell a week's timeout from a life sentence and gave them nothing
   * to appeal against. This is the platform's only channel to them, since
   * QueerPulse sends no email and there is no way to message a community's
   * moderators.
   *
   * `actorId` still travels as the block/mute argument so that gate holds, and
   * is deliberately absent from the payload: the bell names the community and
   * never the moderator who acted.
   */
  private async notifyMemberBanned(
    community: Community,
    actorId: string,
    ban: CommunityBan,
  ): Promise<void> {
    try {
      await this.notifications.create(
        ban.userId,
        NotificationType.CommunityBanned,
        {
          source: 'community',
          communitySlug: community.slug,
          communityName: community.name,
          reason: ban.reason,
          expiresAt: ban.expiresAt?.toISOString() ?? null,
          ruleText: ban.ruleText,
          ruleIndex: ban.ruleIndex,
          ruleVersion: ban.ruleVersion,
        },
        actorId,
      );
    } catch {
      // Intentionally ignored — best-effort; the removal already committed.
    }
  }

  /**
   * Best-effort "your offer was accepted" for an accepted ownership offer,
   * sent as `CommunityOwnershipTransferred` with `youAreNowOwner: false` to
   * the outgoing owner of record and, on a space, to the parent owner who
   * made the offer when that is somebody else. The member who accepted is
   * the actor and is not told about their own tap. Each send has its own
   * try/catch so one failing never suppresses another.
   */
  private async notifyOwnershipTransferred(
    community: Community,
    offer: CommunityOwnershipOffer,
    newOwnerId: string,
  ): Promise<void> {
    const recipientIds = new Set(
      [offer.fromOwnerId, offer.offeredByUserId].filter(
        (recipientId): recipientId is string =>
          recipientId !== null && recipientId !== newOwnerId,
      ),
    );
    for (const recipientId of recipientIds) {
      try {
        await this.notifications.create(
          recipientId,
          NotificationType.CommunityOwnershipTransferred,
          {
            actorId: newOwnerId,
            source: 'community',
            communitySlug: community.slug,
            communityName: community.name,
            youAreNowOwner: false,
            counterpartId: newOwnerId,
          },
          newOwnerId,
        );
      } catch {
        // Intentionally ignored: best effort, the transfer already committed.
      }
    }
  }

  /**
   * Best-effort ownership offer notice: `CommunityOwnershipOffered` to the
   * member offered the community, `CommunityOwnershipOfferDeclined` to the
   * owner whose offer was declined. A failed send is logged and swallowed:
   * the offer row is the record, and the member's list shows it regardless.
   */
  private async notifyOwnershipOfferBestEffort(
    recipientId: string,
    type: NotificationType,
    community: Community,
    actorId: string,
  ): Promise<void> {
    try {
      await this.notifications.create(
        recipientId,
        type,
        {
          actorId,
          source: 'community',
          communitySlug: community.slug,
          communityName: community.name,
        },
        actorId,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to send ${type} notification: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /** Best-effort "this community was archived" fan-out to the whole roster,
   *  for `archive`. Batched via `createForRecipients`, not row-by-row. */
  private async notifyRosterArchived(
    community: Community,
    actorId: string,
  ): Promise<void> {
    try {
      const rosterRows = await this.members.find({
        where: { communityId: community.id },
        select: { userId: true },
      });
      const recipientIds = rosterRows.map((row) => row.userId);
      if (!recipientIds.length) return;
      await this.notifications.createForRecipients(
        recipientIds,
        NotificationType.CommunityArchived,
        {
          actorId,
          source: 'community',
          communitySlug: community.slug,
          communityName: community.name,
        },
        actorId,
      );
    } catch {
      // Intentionally ignored — best-effort; the archive already committed.
    }
  }

  /**
   * Best-effort freeze/unfreeze notification, scoped to staff only (owner +
   * mods) — operational, matching `notifyStaffOfJoinRequest`'s scope, not the
   * whole-roster fan-out `notifyRosterArchived` does.
   */
  private async notifyStaffFreezeChange(
    community: Community,
    type: NotificationType.CommunityFrozen | NotificationType.CommunityUnfrozen,
    actorId: string,
    metadata: Record<string, unknown> = {},
  ): Promise<void> {
    try {
      const recipientIds = await this.staffRecipientIds(community);
      if (!recipientIds.length) return;
      await this.notifications.createForRecipients(
        recipientIds,
        type,
        {
          actorId,
          source: 'community',
          communitySlug: community.slug,
          communityName: community.name,
          ...metadata,
        },
        actorId,
      );
    } catch {
      // Intentionally ignored — best-effort; the freeze/unfreeze already committed.
    }
  }

  /**
   * Best-effort "you were invited" fan-out for `create`'s resolved `invites`
   * and `stewards`. NEITHER is a roster add — see `resolveInvitees`'s "no
   * consent-less roster adds" note. Runs after the create transaction has
   * committed (notification writes aren't part of it), so a failure here can
   * never roll back a successful community creation.
   *
   * Two fan-outs, not one: a steward's notification carries
   * `proposedRole: 'mod'` so the client can say "asked you to help moderate"
   * rather than a plain invite, and so the owner's intent survives to the
   * moment the steward joins and is promoted through `setMemberRole`.
   */
  private async notifyInvitees(
    community: Community,
    inviterId: string,
    invitedUserIds: string[],
    stewardUserIds: string[],
  ): Promise<void> {
    const payload = {
      actorId: inviterId,
      source: 'community',
      communitySlug: community.slug,
      // PRD-140. The bell says which community, so the row reads as an
      // invitation rather than as an unnamed nudge. The slug beside it is the
      // deep link; the name is the only part a person can read. Forwarded by
      // the kind's `clientPayloadKeys` (in `src/notifications/kinds/`), which
      // strips everything not named there.
      communityName: community.name,
    };
    try {
      if (invitedUserIds.length) {
        await this.notifications.createForRecipients(
          invitedUserIds,
          NotificationType.CommunityInviteReceived,
          payload,
          inviterId,
        );
      }
      if (stewardUserIds.length) {
        await this.notifications.createForRecipients(
          stewardUserIds,
          NotificationType.CommunityInviteReceived,
          { ...payload, proposedRole: RosterRole.Mod },
          inviterId,
        );
      }
    } catch {
      // Intentionally ignored — best-effort; the community already exists.
    }
  }
}
