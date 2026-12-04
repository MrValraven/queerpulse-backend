import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  In,
  IsNull,
  MoreThanOrEqual,
  Not,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { isUniqueViolation } from '../common/db-errors';
import { toImageUrl } from '../common/image-url';
import { escapeLikeTerm } from '../common/like-escape';
import {
  foldedHaystack,
  foldedSearchTerm,
  PROFILE_NAME_SEARCH_COLUMNS,
} from '../search/search-text';
import { shownAvatarValue, toVisibleAvatarUrl } from '../common/member-ref';
import {
  AccessTier,
  Community,
  CommunityKind,
} from '../communities/entities/community.entity';
import { CommunityMember } from '../communities/entities/community-member.entity';
import { ofKind, topLevelOnly } from '../communities/subcommunity-rules';
import {
  Changemaker,
  ChangemakerStatus,
} from '../changemakers/entities/changemaker.entity';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import {
  Event,
  EventStatus,
  EventVisibility,
} from '../events/entities/event.entity';
import {
  EVENT_MODERATION_SUBJECT_TYPE,
  eventReadSql,
} from '../events/event-read-surfaces';
import { hasEnded } from '../events/event-timing';
import { MagazineArticle } from '../magazine/entities/magazine-article.entity';
import { MagazineAuthor } from '../magazine/entities/magazine-author.entity';
import { Profile, ProfileVisibility } from '../users/entities/profile.entity';
import { User, UserStatus } from '../users/entities/user.entity';
import { CreateLandingFeatureDto } from './dto/create-landing-feature.dto';
import { ReorderLandingFeaturesDto } from './dto/reorder-landing-features.dto';
import { UpdateLandingFeatureDto } from './dto/update-landing-feature.dto';
import {
  LandingBlurbCopy,
  LandingCopy,
  LandingFeature,
  LandingMemberCopy,
  LandingSection,
} from './entities/landing-feature.entity';
import {
  LANDING_AUDIT_ACTIONS,
  landingChangedFieldNames,
  writeLandingAuditRow,
} from './landing-audit';
import { validateLandingCopy } from './landing-copy.validator';
import { landingError } from './landing-errors';
import {
  copiedKeyOf,
  HomepageImageCopyResult,
  slotImageFieldsAfterCopy,
  slotImageFieldsOf,
  withoutSlotImageFields,
} from './landing-image-source';
import { LandingMemberPhotoService } from './landing-member-photo.service';
import {
  LandingAvatarPhoto,
  LandingMemberPhotoChange,
  nextMemberCopy,
  planMemberAvatarPhoto,
  withAvatarPhoto,
} from './landing-member-overrides';
import {
  AdminEligibleEntityDTO,
  AdminLandingFeatureDTO,
  AdminTargetSummary,
  LandingCommunityFaceDTO,
  LandingFeaturesResponseDTO,
  LandingHiddenReason,
  toAdminEligibleEntityDTO,
  toAdminLandingFeatureDTO,
  toLandingChangemakerFeatureDTO,
  toLandingCommunityFace,
  toLandingCommunityFeatureDTO,
  toLandingGatheringFeatureDTO,
  toLandingMemberFeatureDTO,
  toLandingStoryFeatureDTO,
} from './landing-response';

/** How many roster avatars a featured-community card shows before collapsing
 *  the rest into a "+N" count. Matches the demo card's face strip. */
const LANDING_COMMUNITY_FACE_LIMIT = 5;

/** Cap on `listEligible` results. This backs an admin type-ahead picker,
 *  where the admin types a search term to narrow down: a silent cap is
 *  acceptable here in a way a primary listing page would not tolerate. It is
 *  still a REAL cap: callers relying on this method to enumerate every
 *  eligible entity will not see more than this many without narrowing
 *  `search` first. Mirrors the logger-only truncation precedent in
 *  `AdminCommunitiesService` (`MAX_LISTED_COMMUNITIES`). */
const MAX_ELIGIBLE_RESULTS = 30;

/** The window behind the public `joinedThisMonth` number. */
const JOINED_THIS_MONTH_WINDOW_DAYS = 30;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/** The `content_moderation.subject_type` a community is taken down under,
 *  keyed by its slug as `CommunitiesService` writes it, or by its id: the
 *  same value `community.eligibility.ts` in `public-copies` reads. */
const COMMUNITY_MODERATION_SUBJECT_TYPE = 'community';

/** Result of resolving a single `(section, targetId)` pair against its source
 *  entity: whether it currently exists, whether it is eligible to be
 *  featured, why it is hidden if not, and the summary the admin UI renders it
 *  with. */
interface TargetState {
  eligible: boolean;
  hiddenReason: LandingHiddenReason;
  summary: AdminTargetSummary | null;
  /** The featured member's profile, for a member target that resolved; it
   *  fills the admin DTO's `memberOverrides`. Null for every other section. */
  memberProfile: Profile | null;
  /** The stored cover value of a community, gathering or story target (the
   *  slot copies it to a homepage-landing key). Null for every other
   *  section and for a target with no cover. */
  imageSourceValue: string | null;
}

/** The state of a target whose row no longer exists. */
const DELETED_TARGET_STATE: TargetState = Object.freeze({
  eligible: false,
  hiddenReason: 'deleted',
  summary: null,
  memberProfile: null,
  imageSourceValue: null,
});

/** Sections whose slot carries a homepage-landing copy of the target's
 *  cover (`imageKey`). */
const SLOT_IMAGE_SECTIONS: ReadonlySet<LandingSection> = new Set([
  LandingSection.Community,
  LandingSection.Gathering,
  LandingSection.Story,
]);

// ---- Canonical eligibility (Global Constraints): the ONLY place these
// rules are expressed. `getPublicFeatures`, `listEligible`, `createFeature`,
// and `listAdminFeatures` all route through these, so eligibility can never
// drift between the read-time honesty filter and the admin picker/CRUD.

// Each predicate below has a SQL twin (`LandingService#memberEligibilityQuery`
// / `#communityEligibilityQuery` / `#changemakerEligibilityQuery` /
// `#gatheringEligibilityQuery` / `#storyEligibilityQuery`), used by
// `listEligible`'s anti-join query, where the same rule has to be expressed
// as a WHERE clause, since that query filters in Postgres. Both forms of a
// rule MUST stay in sync; a change here needs the matching change there, and
// vice versa.

/** Mirrors the "is hidden now" test used throughout the codebase (see
 *  `ProfilesService`, `feed.service.ts`, `member-suggestions.service.ts`):
 *  a profile is hidden only while `hiddenUntil` is set AND still in the
 *  future. */
function isProfileHiddenNow(profile: Profile): boolean {
  return profile.hiddenUntil !== null && profile.hiddenUntil > new Date();
}

/** JS form of the member eligibility rule. Keep in sync with
 *  `memberEligibilityQuery`'s SQL. */
function isMemberEligible(profile: Profile): boolean {
  return (
    profile.visibility === ProfileVisibility.Open &&
    profile.featuredConsent === true &&
    !isProfileHiddenNow(profile) &&
    profile.user?.status === UserStatus.Active
  );
}

/** JS form of the community eligibility rule (publicly listed, Public
 *  accessTier, unarchived, top-level, of kind community, and clear of any
 *  moderator takedown). Keep in sync with `communityEligibilityQuery`'s
 *  SQL and the community branch of `SERVABLE_HOMEPAGE_LANDING_KEY_SQL`. */
function isCommunityEligible(
  community: Community,
  isTakenDown: boolean,
): boolean {
  return (
    community.isPubliclyListed === true &&
    community.accessTier === AccessTier.Public &&
    community.archivedAt === null &&
    community.parentId === null &&
    community.kind === CommunityKind.Community &&
    !isTakenDown
  );
}

/** JS form of the changemaker eligibility rule. Keep in sync with
 *  `changemakerEligibilityQuery`'s SQL. */
function isChangemakerEligible(changemaker: Changemaker): boolean {
  return changemaker.status === ChangemakerStatus.Published;
}

/** Whether a resolved profile may appear as a "face" riding along on someone
 *  else's card (a featured community's owner, or a roster-strip member):
 *  open visibility, currently active account, and not hidden. Distinct from
 *  `isMemberEligible`: a face is not itself the featured target, so it skips
 *  the `featuredConsent` check that gates being spotlighted in the Member
 *  section. Used for the owner face in `getPublicFeatures`; the roster-strip
 *  equivalent is enforced directly in `getCommunityRosterFaces`'s SQL, kept in
 *  sync with this predicate by hand. */
function isPublicFace(profile: Profile): boolean {
  return (
    profile.visibility === ProfileVisibility.Open &&
    !isProfileHiddenNow(profile) &&
    profile.user?.status === UserStatus.Active
  );
}

/** Consent is the member's own explicit action, distinct from visibility
 *  (which can change for unrelated reasons), checked first so a
 *  consent-revoked member always reads as "consent_revoked" even if they also
 *  happen to have gone private. */
function memberHiddenReason(profile: Profile): LandingHiddenReason {
  if (!profile.featuredConsent) return 'consent_revoked';
  if (profile.visibility !== ProfileVisibility.Open) return 'went_private';
  return null;
}

/** `AdminLandingFeatureDTO.hiddenReason` has no dedicated "archived" value:
 *  an archived, unlisted or taken-down community is, like a non-public one,
 *  simply no longer visible to the public, so each maps to `not_public`. */
function communityHiddenReason(
  community: Community,
  isTakenDown: boolean,
): LandingHiddenReason {
  if (isTakenDown) return 'not_public';
  if (community.isPubliclyListed !== true) return 'not_public';
  if (community.accessTier !== AccessTier.Public) return 'not_public';
  if (community.archivedAt !== null) return 'not_public';
  if (community.kind !== CommunityKind.Community) return 'not_public';
  return null;
}

function changemakerHiddenReason(
  changemaker: Changemaker,
): LandingHiddenReason {
  return changemaker.status !== ChangemakerStatus.Published
    ? 'unpublished'
    : null;
}

/** JS form of the gathering eligibility rule: published, visible to everyone
 *  (`EventVisibility.Public` alone qualifies; members-only, invite-only,
 *  network and community-scoped gatherings stay off the homepage), still
 *  ahead by `hasEnded`'s reading, clear of any moderator takedown, and hosted
 *  outside every space (F47: the homepage is read signed out, and a space's
 *  event reaches only the people with a role in that space). Keep in
 *  sync with the `landingFeature` row in `EVENT_READ_SURFACES`
 *  (`src/events/event-read-surfaces.ts`), which `gatheringEligibilityQuery`
 *  renders, and with its agreement spec in
 *  `src/events/event-read-surfaces.spec.ts`. A cancelled gathering fails the
 *  `Published` check, since cancelling moves `status` to `Cancelled`. */
function isGatheringEligible(
  event: Event,
  isTakenDown: boolean,
  isSpaceEvent: boolean,
  now: Date,
): boolean {
  return gatheringHiddenReason(event, isTakenDown, isSpaceEvent, now) === null;
}

/** Checked in the order an admin most needs to hear it: a cancelled or draft
 *  gathering reads as that before anything else. A moderator takedown reads
 *  as `not_public`, like an archived community: the public can no longer see
 *  it either way. An event a space hosts reads as `space_event`, so the admin
 *  hears that the space is the cause. The row mirror of the `landingFeature`
 *  surface: keep in sync with that row in `EVENT_READ_SURFACES` and the
 *  agreement spec in `src/events/event-read-surfaces.spec.ts`. */
function gatheringHiddenReason(
  event: Event,
  isTakenDown: boolean,
  isSpaceEvent: boolean,
  now: Date,
): LandingHiddenReason {
  if (event.status === EventStatus.Cancelled) return 'cancelled';
  if (event.status !== EventStatus.Published) return 'unpublished';
  if (event.visibility !== EventVisibility.Public) return 'not_public';
  if (isTakenDown) return 'not_public';
  if (isSpaceEvent) return 'space_event';
  if (hasEnded(event, now)) return 'ended';
  return null;
}

/** JS form of the story eligibility rule: an original magazine article whose
 *  publish instant has arrived. `publishedAt` doubles as the schedule, so a
 *  future value is a scheduled piece and still unpublished. Only originals
 *  qualify, so the homepage shows each piece once: the reader's language
 *  choice on the magazine picks the translation. Keep in sync with
 *  `storyEligibilityQuery`'s SQL. */
function isStoryEligible(article: MagazineArticle, now: Date): boolean {
  return storyHiddenReason(article, now) === null;
}

/** A curated translation maps to `not_public`: like a non-public community,
 *  it is a row the public homepage never shows. */
function storyHiddenReason(
  article: MagazineArticle,
  now: Date,
): LandingHiddenReason {
  if (article.publishedAt === null || article.publishedAt > now) {
    return 'unpublished';
  }
  if (article.translationOfArticleId !== null) return 'not_public';
  return null;
}

/** `toVisibleAvatarUrl` honours the member's own "Show your photo" toggle, so
 *  a staff roster or picker shows the same face the public would. */
function memberSummary(profile: Profile): AdminTargetSummary {
  return {
    slug: profile.slug,
    name: `${profile.firstName} ${profile.lastName}`,
    avatarUrl: toVisibleAvatarUrl(profile),
  };
}

/** The target state of a member slot from an already-loaded profile. */
function memberTargetState(profile: Profile | null): TargetState {
  if (!profile) return DELETED_TARGET_STATE;
  return {
    eligible: isMemberEligible(profile),
    hiddenReason: memberHiddenReason(profile),
    summary: memberSummary(profile),
    memberProfile: profile,
    imageSourceValue: null,
  };
}

function communitySummary(community: Community): AdminTargetSummary {
  // Communities now carry an optional cover image; surface it (resolved) so the
  // admin picker shows the same thumbnail the public card will. Null cover →
  // the admin UI falls back to its own placeholder, as before.
  return {
    slug: community.slug,
    name: community.name,
    avatarUrl: toImageUrl(community.coverImageUrl),
  };
}

function changemakerSummary(changemaker: Changemaker): AdminTargetSummary {
  return {
    slug: changemaker.slug,
    name: changemaker.name,
    avatarUrl: toImageUrl(changemaker.imageUrl),
  };
}

function gatheringSummary(event: Event): AdminTargetSummary {
  return {
    slug: event.slug,
    name: event.title,
    avatarUrl: toImageUrl(event.coverImageUrl),
  };
}

function storySummary(article: MagazineArticle): AdminTargetSummary {
  return {
    slug: article.slug,
    name: article.title,
    avatarUrl: toImageUrl(article.heroImageKey),
  };
}

/**
 * Service behind the admin-curated live landing page: eligibility rules,
 * admin CRUD + reorder over `landing_feature`, and the public read-time
 * honesty filter (`getPublicFeatures`) that re-checks eligibility on every
 * read, so a member revoking `featuredConsent`, a community going private, a
 * gathering ending or being cancelled, or a story being unpublished stops
 * appearing immediately, with no separate cleanup job.
 */
@Injectable()
export class LandingService {
  private readonly logger = new Logger(LandingService.name);

  constructor(
    @InjectRepository(LandingFeature)
    private readonly landingFeatures: Repository<LandingFeature>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(Changemaker)
    private readonly changemakers: Repository<Changemaker>,
    @InjectRepository(CommunityMember)
    private readonly communityMembers: Repository<CommunityMember>,
    @InjectRepository(Event)
    private readonly events: Repository<Event>,
    @InjectRepository(MagazineArticle)
    private readonly articles: Repository<MagazineArticle>,
    @InjectRepository(MagazineAuthor)
    private readonly authors: Repository<MagazineAuthor>,
    @InjectRepository(ContentModeration)
    private readonly contentModeration: Repository<ContentModeration>,
    @InjectRepository(User)
    private readonly users: Repository<User>,
    private readonly dataSource: DataSource,
    private readonly memberPhotos: LandingMemberPhotoService,
  ) {}

  /**
   * The public landing page payload. Loads active features per section
   * ordered by position, batch-loads their target entities (a fixed one
   * query per entity type, however many features are on the page), drops
   * anything that fails the canonical eligibility check at read time, and
   * maps survivors to the public DTOs.
   */
  async getPublicFeatures(): Promise<LandingFeaturesResponseDTO> {
    const [
      memberFeatures,
      communityFeatures,
      changemakerFeatures,
      gatheringFeatures,
      storyFeatures,
    ] = await Promise.all([
      this.activeFeatures(LandingSection.Member),
      this.activeFeatures(LandingSection.Community),
      this.activeFeatures(LandingSection.Changemaker),
      this.activeFeatures(LandingSection.Gathering),
      this.activeFeatures(LandingSection.Story),
    ]);

    // The community target ids are known immediately from `communityFeatures`,
    // with no need to wait for `communitiesById` to resolve before starting
    // the member-count query, so it joins the same `Promise.all` as the three
    // batch entity loads and avoids paying its own serial round trip after.
    const communityTargetIds = communityFeatures.map(
      (feature) => feature.targetId,
    );
    const gatheringTargetIds = gatheringFeatures.map(
      (feature) => feature.targetId,
    );
    const [
      profilesById,
      communitiesById,
      changemakersById,
      memberCountsByCommunityId,
      rosterFacesByCommunityId,
      gatheringsById,
      takenDownGatheringIds,
      storiesById,
      joinedThisMonth,
    ] = await Promise.all([
      this.getProfilesByIds(memberFeatures.map((feature) => feature.targetId)),
      this.getCommunitiesByIds(communityTargetIds),
      this.getChangemakersByIds(
        changemakerFeatures.map((feature) => feature.targetId),
      ),
      this.getCommunityMemberCounts(communityTargetIds),
      this.getCommunityRosterFaces(communityTargetIds),
      this.getGatheringsByIds(gatheringTargetIds),
      this.getTakenDownGatheringIds(gatheringTargetIds),
      this.getStoriesByIds(storyFeatures.map((feature) => feature.targetId)),
      this.countJoinedThisMonth(),
    ]);

    // Two lookups that depend on the wave above, run together so they cost a
    // single extra round trip between them. The featured communities' owners:
    // `ownerId` is a `User.id`, which is exactly the key `getProfilesByIds`
    // maps on (`Profile.userId`). The featured stories' bylines: one query
    // for every story on the page.
    // The featured communities' takedowns ride in the same wave: a takedown
    // is keyed by the community slug, which only the loaded row carries.
    // The featured gatherings' space test rides in it too (F47): it reads
    // the lead community each loaded event names.
    const [
      ownerProfilesByUserId,
      authorsById,
      takenDownCommunityIds,
      spaceGatheringIds,
    ] = await Promise.all([
      this.getProfilesByIds(
        [...communitiesById.values()]
          .map((community) => community.ownerId)
          .filter((ownerId): ownerId is string => ownerId !== null),
      ),
      this.getAuthorsByIds(
        [...storiesById.values()].map((article) => article.authorId),
      ),
      this.getTakenDownCommunityIds([...communitiesById.values()]),
      this.getSpaceGatheringIds([...gatheringsById.values()]),
    ]);

    const members = memberFeatures.flatMap((feature) => {
      const profile = profilesById.get(feature.targetId);
      if (!profile || !isMemberEligible(profile)) return [];
      return [toLandingMemberFeatureDTO(feature, profile)];
    });

    const communities = communityFeatures.flatMap((feature) => {
      const community = communitiesById.get(feature.targetId);
      if (
        !community ||
        !isCommunityEligible(community, takenDownCommunityIds.has(community.id))
      )
        return [];
      // A community that hides its roster leaks no member faces on the public
      // card: it leans on the count alone.
      const faces = community.rosterVisible
        ? (rosterFacesByCommunityId.get(community.id) ?? [])
        : [];
      // The owner face honours the same privacy, hiding and suspension rules
      // as every other face: a private, hidden or suspended owner drops off
      // the card entirely, with no stale name or avatar left behind.
      const ownerProfile = community.ownerId
        ? (ownerProfilesByUserId.get(community.ownerId) ?? null)
        : null;
      const owner =
        ownerProfile && isPublicFace(ownerProfile) ? ownerProfile : null;
      return [
        toLandingCommunityFeatureDTO(
          feature,
          community,
          memberCountsByCommunityId.get(community.id) ?? 0,
          owner,
          faces,
        ),
      ];
    });

    const changemakers = changemakerFeatures.flatMap((feature) => {
      const changemaker = changemakersById.get(feature.targetId);
      if (!changemaker || !isChangemakerEligible(changemaker)) return [];
      return [toLandingChangemakerFeatureDTO(feature, changemaker)];
    });

    // One clock reading for the whole response, so two gatherings ending in
    // the same second cannot be judged against different instants.
    const now = new Date();

    const gatherings = gatheringFeatures.flatMap((feature) => {
      const event = gatheringsById.get(feature.targetId);
      if (!event) return [];
      const isTakenDown = takenDownGatheringIds.has(event.id);
      if (
        !isGatheringEligible(
          event,
          isTakenDown,
          spaceGatheringIds.has(event.id),
          now,
        )
      )
        return [];
      return [toLandingGatheringFeatureDTO(feature, event)];
    });

    const stories = storyFeatures.flatMap((feature) => {
      const article = storiesById.get(feature.targetId);
      if (!article || !isStoryEligible(article, now)) return [];
      // `author_id` is a non-null FK, so a missing byline means the row
      // changed under this read. Drop the card over printing a blank credit.
      const author = authorsById.get(article.authorId);
      if (!author) return [];
      return [toLandingStoryFeatureDTO(feature, article, author)];
    });

    return {
      members,
      communities,
      changemakers,
      gatherings,
      stories,
      joinedThisMonth,
    };
  }

  /** Active human accounts created in the last 30 days. The house account
   *  (`isSystem`) is left out, and suspended or deactivated accounts do not
   *  count as people who joined. */
  private async countJoinedThisMonth(): Promise<number> {
    const windowStart = new Date(
      Date.now() - JOINED_THIS_MONTH_WINDOW_DAYS * MILLISECONDS_PER_DAY,
    );
    return this.users.count({
      where: {
        status: UserStatus.Active,
        isSystem: false,
        createdAt: MoreThanOrEqual(windowStart),
      },
    });
  }

  /** One section's ACTIVE features in `position` order: what the public page
   *  renders, before the per-target eligibility check. */
  private activeFeatures(section: LandingSection): Promise<LandingFeature[]> {
    return this.landingFeatures.find({
      where: { section, active: true },
      order: { position: 'ASC' },
    });
  }

  /**
   * Every feature in `section` (active AND inactive), with a target summary,
   * a live `eligible` flag, and a `hiddenReason` so the admin UI can show
   * e.g. "Hidden: consent revoked" even while the row itself stays active.
   */
  async listAdminFeatures(
    section: LandingSection,
  ): Promise<AdminLandingFeatureDTO[]> {
    const features = await this.landingFeatures.find({
      where: { section },
      order: { position: 'ASC' },
    });
    if (!features.length) return [];

    const targetIds = features.map((feature) => feature.targetId);

    if (section === LandingSection.Member) {
      const profilesById = await this.getProfilesByIds(targetIds);
      return features.map((feature) => {
        const profile = profilesById.get(feature.targetId);
        if (!profile)
          return toAdminLandingFeatureDTO(feature, null, false, 'deleted');
        return toAdminLandingFeatureDTO(
          feature,
          memberSummary(profile),
          isMemberEligible(profile),
          memberHiddenReason(profile),
          profile,
        );
      });
    }

    if (section === LandingSection.Community) {
      const communitiesById = await this.getCommunitiesByIds(targetIds);
      const takenDownCommunityIds = await this.getTakenDownCommunityIds([
        ...communitiesById.values(),
      ]);
      return features.map((feature) => {
        const community = communitiesById.get(feature.targetId);
        if (!community)
          return toAdminLandingFeatureDTO(feature, null, false, 'deleted');
        const isTakenDown = takenDownCommunityIds.has(community.id);
        return toAdminLandingFeatureDTO(
          feature,
          communitySummary(community),
          isCommunityEligible(community, isTakenDown),
          communityHiddenReason(community, isTakenDown),
        );
      });
    }

    if (section === LandingSection.Gathering) {
      const [gatheringsById, takenDownGatheringIds] = await Promise.all([
        this.getGatheringsByIds(targetIds),
        this.getTakenDownGatheringIds(targetIds),
      ]);
      const spaceGatheringIds = await this.getSpaceGatheringIds([
        ...gatheringsById.values(),
      ]);
      const now = new Date();
      return features.map((feature) => {
        const event = gatheringsById.get(feature.targetId);
        if (!event)
          return toAdminLandingFeatureDTO(feature, null, false, 'deleted');
        const isTakenDown = takenDownGatheringIds.has(event.id);
        const isSpaceEvent = spaceGatheringIds.has(event.id);
        return toAdminLandingFeatureDTO(
          feature,
          gatheringSummary(event),
          isGatheringEligible(event, isTakenDown, isSpaceEvent, now),
          gatheringHiddenReason(event, isTakenDown, isSpaceEvent, now),
        );
      });
    }

    if (section === LandingSection.Story) {
      const storiesById = await this.getStoriesByIds(targetIds);
      const now = new Date();
      return features.map((feature) => {
        const article = storiesById.get(feature.targetId);
        if (!article)
          return toAdminLandingFeatureDTO(feature, null, false, 'deleted');
        return toAdminLandingFeatureDTO(
          feature,
          storySummary(article),
          isStoryEligible(article, now),
          storyHiddenReason(article, now),
        );
      });
    }

    const changemakersById = await this.getChangemakersByIds(targetIds);
    return features.map((feature) => {
      const changemaker = changemakersById.get(feature.targetId);
      if (!changemaker)
        return toAdminLandingFeatureDTO(feature, null, false, 'deleted');
      return toAdminLandingFeatureDTO(
        feature,
        changemakerSummary(changemaker),
        isChangemakerEligible(changemaker),
        changemakerHiddenReason(changemaker),
      );
    });
  }

  /**
   * Entities eligible to be featured in `section` that are NOT already
   * featured there (anti-join on `landing_feature`), optionally narrowed by
   * an accent-folded `search` over name/slug (so "joao" finds "João").
   * Capped at `MAX_ELIGIBLE_RESULTS`; see the constant's comment.
   */
  async listEligible(
    section: LandingSection,
    search?: string,
  ): Promise<AdminEligibleEntityDTO[]> {
    const alreadyFeaturedTargetIds = (
      await this.landingFeatures.find({
        where: { section },
        select: { targetId: true },
      })
    ).map((feature) => feature.targetId);
    const trimmedSearch = search?.trim();
    const searchPattern = trimmedSearch
      ? `%${escapeLikeTerm(trimmedSearch)}%`
      : null;

    if (section === LandingSection.Member) {
      const query = this.memberEligibilityQuery();
      if (alreadyFeaturedTargetIds.length) {
        query.andWhere('profile.userId NOT IN (:...alreadyFeaturedTargetIds)', {
          alreadyFeaturedTargetIds,
        });
      }
      if (searchPattern) {
        query.andWhere(
          `${foldedHaystack('profile', PROFILE_NAME_SEARCH_COLUMNS)} LIKE ${foldedSearchTerm('searchPattern')} ESCAPE '\\'`,
          { searchPattern },
        );
      }
      const profiles = await query
        .orderBy('profile.firstName', 'ASC')
        .take(MAX_ELIGIBLE_RESULTS)
        .getMany();
      if (profiles.length === MAX_ELIGIBLE_RESULTS) {
        this.logger.warn(
          `listEligible(member) truncated at ${MAX_ELIGIBLE_RESULTS} results. Narrow the search term to see more.`,
        );
      }
      return profiles.map((profile) =>
        toAdminEligibleEntityDTO(
          profile.userId,
          profile.slug,
          `${profile.firstName} ${profile.lastName}`,
          // The picker honours "Show your photo" like `memberSummary`.
          shownAvatarValue(profile),
        ),
      );
    }

    if (section === LandingSection.Community) {
      const query = this.communityEligibilityQuery();
      if (alreadyFeaturedTargetIds.length) {
        query.andWhere('community.id NOT IN (:...alreadyFeaturedTargetIds)', {
          alreadyFeaturedTargetIds,
        });
      }
      if (searchPattern) {
        query.andWhere(
          `${foldedHaystack('community', ['name', 'slug'])} LIKE ${foldedSearchTerm('searchPattern')} ESCAPE '\\'`,
          { searchPattern },
        );
      }
      const communities = await query
        .orderBy('community.name', 'ASC')
        .take(MAX_ELIGIBLE_RESULTS)
        .getMany();
      if (communities.length === MAX_ELIGIBLE_RESULTS) {
        this.logger.warn(
          `listEligible(community) truncated at ${MAX_ELIGIBLE_RESULTS} results. Narrow the search term to see more.`,
        );
      }
      return communities.map((community) =>
        toAdminEligibleEntityDTO(
          community.id,
          community.slug,
          community.name,
          null,
        ),
      );
    }

    if (section === LandingSection.Gathering) {
      const query = this.gatheringEligibilityQuery();
      if (alreadyFeaturedTargetIds.length) {
        query.andWhere('gathering.id NOT IN (:...alreadyFeaturedTargetIds)', {
          alreadyFeaturedTargetIds,
        });
      }
      if (searchPattern) {
        query.andWhere(
          `${foldedHaystack('gathering', ['title', 'slug'])} LIKE ${foldedSearchTerm('searchPattern')} ESCAPE '\\'`,
          { searchPattern },
        );
      }
      // Soonest first: the gathering an admin is most likely to want on the
      // homepage this week leads the picker.
      const events = await query
        .orderBy('gathering.startAt', 'ASC')
        .take(MAX_ELIGIBLE_RESULTS)
        .getMany();
      if (events.length === MAX_ELIGIBLE_RESULTS) {
        this.logger.warn(
          `listEligible(gathering) truncated at ${MAX_ELIGIBLE_RESULTS} results. Narrow the search term to see more.`,
        );
      }
      return events.map((event) =>
        toAdminEligibleEntityDTO(
          event.id,
          event.slug,
          event.title,
          event.coverImageUrl,
        ),
      );
    }

    if (section === LandingSection.Story) {
      const query = this.storyEligibilityQuery();
      if (alreadyFeaturedTargetIds.length) {
        query.andWhere('story.id NOT IN (:...alreadyFeaturedTargetIds)', {
          alreadyFeaturedTargetIds,
        });
      }
      if (searchPattern) {
        query.andWhere(
          `${foldedHaystack('story', ['title', 'slug'])} LIKE ${foldedSearchTerm('searchPattern')} ESCAPE '\\'`,
          { searchPattern },
        );
      }
      // Newest first, the order the magazine itself lists its archive in.
      const articles = await query
        .orderBy('story.publishedAt', 'DESC')
        .take(MAX_ELIGIBLE_RESULTS)
        .getMany();
      if (articles.length === MAX_ELIGIBLE_RESULTS) {
        this.logger.warn(
          `listEligible(story) truncated at ${MAX_ELIGIBLE_RESULTS} results. Narrow the search term to see more.`,
        );
      }
      return articles.map((article) =>
        toAdminEligibleEntityDTO(
          article.id,
          article.slug,
          article.title,
          article.heroImageKey,
        ),
      );
    }

    const query = this.changemakerEligibilityQuery();
    if (alreadyFeaturedTargetIds.length) {
      query.andWhere('changemaker.id NOT IN (:...alreadyFeaturedTargetIds)', {
        alreadyFeaturedTargetIds,
      });
    }
    if (searchPattern) {
      query.andWhere(
        `${foldedHaystack('changemaker', ['name', 'slug'])} LIKE ${foldedSearchTerm('searchPattern')} ESCAPE '\\'`,
        { searchPattern },
      );
    }
    const changemakers = await query
      .orderBy('changemaker.name', 'ASC')
      .take(MAX_ELIGIBLE_RESULTS)
      .getMany();
    if (changemakers.length === MAX_ELIGIBLE_RESULTS) {
      this.logger.warn(
        `listEligible(changemaker) truncated at ${MAX_ELIGIBLE_RESULTS} results. Narrow the search term to see more.`,
      );
    }
    return changemakers.map((changemaker) =>
      toAdminEligibleEntityDTO(
        changemaker.id,
        changemaker.slug,
        changemaker.name,
        changemaker.imageUrl,
      ),
    );
  }

  /** SQL form of `isMemberEligible` (Open visibility + featuredConsent + not
   *  hidden now + active account), used by `listEligible`'s anti-join query,
   *  which filters in Postgres. Keep in sync with `isMemberEligible`. */
  private memberEligibilityQuery(): SelectQueryBuilder<Profile> {
    return this.profiles
      .createQueryBuilder('profile')
      .innerJoin('profile.user', 'user', 'user.status = :status', {
        status: UserStatus.Active,
      })
      .where('profile.visibility = :visibility', {
        visibility: ProfileVisibility.Open,
      })
      .andWhere('profile.featuredConsent = true')
      .andWhere(
        '(profile.hiddenUntil IS NULL OR profile.hiddenUntil <= now())',
      );
  }

  /** SQL form of `isCommunityEligible` (publicly listed + Public accessTier +
   *  not archived + not a space + kind community + not taken down). Keep in
   *  sync with `isCommunityEligible`. */
  private communityEligibilityQuery(): SelectQueryBuilder<Community> {
    return ofKind(
      topLevelOnly(
        this.communities
          .createQueryBuilder('community')
          .where('community.accessTier = :accessTier', {
            accessTier: AccessTier.Public,
          })
          .andWhere('community.archivedAt IS NULL')
          .andWhere('"community"."is_publicly_listed" = true')
          .andWhere(
            `NOT EXISTS (
              SELECT 1 FROM "content_moderation" "community_moderation"
              WHERE "community_moderation"."subject_type" = :communitySubjectType
                AND "community_moderation"."subject_id" IN ("community"."slug", "community"."id"::text)
                AND ("community_moderation"."hidden_at" IS NOT NULL
                  OR "community_moderation"."removed_at" IS NOT NULL)
            )`,
            { communitySubjectType: COMMUNITY_MODERATION_SUBJECT_TYPE },
          ),
        'community',
      ),
      'community',
      CommunityKind.Community,
    );
  }

  /** SQL form of `isChangemakerEligible` (Published status). Keep in sync
   *  with `isChangemakerEligible`. */
  private changemakerEligibilityQuery(): SelectQueryBuilder<Changemaker> {
    return this.changemakers
      .createQueryBuilder('changemaker')
      .where('changemaker.status = :status', {
        status: ChangemakerStatus.Published,
      });
  }

  /** SQL form of `isGatheringEligible`: the `landingFeature` row in
   *  `EVENT_READ_SURFACES` (Published + Public visibility + not taken down +
   *  outside every space) plus not ended. "Not ended" is `hasEnded`'s rule
   *  inverted: the end
   *  instant, or the start when the host gave no end, is still ahead. Quoted
   *  snake_case column names, since TypeORM leaves an `alias.property` path
   *  inside a function call unrewritten. Keep in sync with
   *  `isGatheringEligible`. */
  private gatheringEligibilityQuery(): SelectQueryBuilder<Event> {
    return this.events
      .createQueryBuilder('gathering')
      .where(eventReadSql('landingFeature', 'gathering'))
      .andWhere(
        'COALESCE("gathering"."end_at", "gathering"."start_at") > now()',
      );
  }

  /** SQL form of `isStoryEligible` (an original with its publish instant set
   *  and reached). Keep in sync with `isStoryEligible`. */
  private storyEligibilityQuery(): SelectQueryBuilder<MagazineArticle> {
    return this.articles
      .createQueryBuilder('story')
      .where('story.publishedAt IS NOT NULL')
      .andWhere('story.publishedAt <= now()')
      .andWhere('"story"."translation_of_article_id" IS NULL');
  }

  /**
   * Creates a feature. Rejects a copy payload that doesn't match the
   * section's required shape, a target that doesn't exist or isn't
   * currently eligible, and, via the unique index on `(section, targetId)`,
   * a duplicate feature for the same target. The `mod_audit_logs` row naming
   * the creator is written in the same transaction (ENG-714).
   *
   * A created slot is active, so it gets its homepage image now, before the
   * transaction: a member slot a homepage-landing copy of the member's
   * avatar, a community, gathering or story slot a copy of the target's
   * cover. The public homepage never emits the target's own storage key. A
   * copy whose write does not commit is deleted; a copy that could not be
   * made leaves the slot without one and `LandingImageSyncService` tries
   * again.
   */
  async createFeature(
    adminUserId: string,
    dto: CreateLandingFeatureDto,
  ): Promise<AdminLandingFeatureDTO> {
    const validatedCopy = validateLandingCopy(dto.section, dto.copy);
    const targetState = await this.loadTargetState(dto.section, dto.targetId);
    if (!targetState.eligible) {
      throw landingError('landing_target_ineligible', {
        hiddenReason: targetState.hiddenReason,
      });
    }

    const { copy, freshCopyKey } = await this.copyWithHomepageImage(
      dto.section,
      validatedCopy,
      targetState,
      adminUserId,
    );

    let saved: LandingFeature;
    try {
      saved = await this.dataSource.transaction(async (manager) => {
        // Lock this section's existing rows before reading MAX(position), so
        // a concurrent create in the same section can't read the same max and
        // collide on position: it blocks here until this transaction commits
        // (or rolls back) and then re-reads the fresh max. A section with NO
        // existing rows has nothing to lock, so two concurrent FIRST creates
        // in a brand-new section can still both compute position 0, a
        // narrower residual race than the one this closes, and one the
        // (section, targetId) unique index doesn't catch either since the two
        // creates are for different targets.
        await manager
          .createQueryBuilder(LandingFeature, 'feature')
          .where('feature.section = :section', { section: dto.section })
          .setLock('pessimistic_write')
          .getMany();

        const maxPositionRow = await manager
          .createQueryBuilder(LandingFeature, 'feature')
          .select('MAX(feature.position)', 'maxPosition')
          .where('feature.section = :section', { section: dto.section })
          .getRawOne<{ maxPosition: string | null }>();
        const nextPosition =
          maxPositionRow?.maxPosition != null
            ? Number(maxPositionRow.maxPosition) + 1
            : 0;

        const createdFeature = await manager.save(
          this.landingFeatures.create({
            section: dto.section,
            targetId: dto.targetId,
            position: nextPosition,
            copy,
            active: true,
            createdBy: adminUserId,
          }),
        );
        await writeLandingAuditRow(manager, {
          actorId: adminUserId,
          action: LANDING_AUDIT_ACTIONS.featureCreated,
          section: dto.section,
          featureId: createdFeature.id,
          targetId: dto.targetId,
        });
        return createdFeature;
      });
    } catch (error) {
      // The write did not commit, so no row names the fresh copy.
      await this.memberPhotos.discardUnusedCopy(freshCopyKey);
      if (isUniqueViolation(error, 'UQ_landing_feature_section_target')) {
        throw landingError('landing_target_already_featured');
      }
      throw error;
    }
    return toAdminLandingFeatureDTO(
      saved,
      targetState.summary,
      true,
      null,
      targetState.memberProfile,
    );
  }

  /**
   * The validated copy of a new slot with its homepage image fields, and the
   * fresh homepage-landing key the copy minted (null when none). A member
   * slot follows the member's avatar (`withAvatarPhoto`, consent stamped by
   * the creating staff member); a community, gathering or story slot holds
   * a copy of the target's cover; a changemaker slot has no image.
   */
  private async copyWithHomepageImage(
    section: LandingSection,
    validatedCopy: LandingCopy,
    targetState: TargetState,
    staffUserId: string,
  ): Promise<{ copy: LandingCopy; freshCopyKey: string | null }> {
    if (section === LandingSection.Member && targetState.memberProfile) {
      const avatarPhoto = await this.avatarPhotoOf(
        targetState.memberProfile,
        staffUserId,
      );
      return {
        copy: withAvatarPhoto(validatedCopy as LandingMemberCopy, avatarPhoto),
        freshCopyKey: copiedKeyOf(avatarPhoto.copyResult),
      };
    }
    if (SLOT_IMAGE_SECTIONS.has(section)) {
      const sourceValue = targetState.imageSourceValue;
      const copyResult: HomepageImageCopyResult = sourceValue
        ? await this.memberPhotos.copySlotImage(sourceValue)
        : { kind: 'no-copy' };
      return {
        copy: {
          ...(validatedCopy as LandingBlurbCopy),
          ...slotImageFieldsAfterCopy(copyResult, sourceValue),
        },
        freshCopyKey: copiedKeyOf(copyResult),
      };
    }
    return { copy: validatedCopy, freshCopyKey: null };
  }

  /** Copies the member's current avatar for their slot: the value, the copy
   *  attempt and the profile framing `withAvatarPhoto` stores. A profile
   *  that is gone, or has no avatar, gives a slot with no photo. */
  private async avatarPhotoOf(
    profile: Profile | null,
    staffUserId: string,
  ): Promise<LandingAvatarPhoto> {
    const sourceValue = profile?.avatarUrl ?? null;
    return {
      copyResult: sourceValue
        ? await this.memberPhotos.copyAvatar(sourceValue)
        : null,
      sourceValue,
      profileFraming: profile?.photoFraming ?? null,
      consent: { staffUserId, now: new Date() },
    };
  }

  /**
   * Patches a slot's text, its `active` flag and, on a member slot, the
   * homepage photo and framing overrides. Neither `section` nor `targetId`
   * can be changed via update: delete and recreate to change either.
   *
   * Order: a missing slot, then a photo or framing on a non-member slot, then
   * the copy, then the photo checks. The photo copy is minted before the
   * transaction; inside it the row is re-read under a row lock and the next
   * copy is computed against that stored value. A failed write deletes the
   * fresh copy; after commit the copy the save replaced or cleared goes. The
   * same transaction writes a `mod_audit_logs` row naming the staff member
   * and the NAMES of the fields that changed (ENG-714); a member quote's text
   * never enters the trail.
   *
   * On a member slot, `photo: null` makes the slot follow the member's own
   * profile photo: a fresh homepage-landing copy of the current avatar
   * replaces the staff upload. Activating a member slot (`active` false to
   * true) whose avatar copy is missing or stale makes one too, unless the
   * locked row holds a staff photo by then. A community, gathering or story
   * slot keeps its server image fields across a text save.
   */
  async updateFeature(
    id: string,
    dto: UpdateLandingFeatureDto,
    staffUserId: string,
  ): Promise<AdminLandingFeatureDTO> {
    const feature = await this.landingFeatures.findOne({ where: { id } });
    if (!feature) {
      throw landingError('landing_feature_not_found');
    }
    const isMemberSlot = feature.section === LandingSection.Member;
    const hasPhotoOverride =
      dto.photo !== undefined || dto.photoFraming !== undefined;
    if (!isMemberSlot && hasPhotoOverride) {
      throw landingError('landing_override_member_only');
    }

    const validatedCopy: LandingCopy | undefined =
      dto.copy !== undefined
        ? validateLandingCopy(feature.section, dto.copy)
        : undefined;
    if (dto.photo) {
      this.memberPhotos.assertOwnUpload(
        staffUserId,
        dto.photo.imageKey,
        dto.photo.consent,
      );
    }

    // The avatar copy and the framing both read the member's profile.
    const memberProfile = isMemberSlot
      ? await this.profiles.findOne({
          where: { userId: feature.targetId },
          relations: { user: true },
        })
      : null;
    const profileAvatarValue = memberProfile?.avatarUrl ?? null;
    const isActivating = dto.active === true && !feature.active;
    const isProfilePhotoRequested = isMemberSlot && dto.photo === null;
    const isActivationAvatarCandidate =
      isMemberSlot &&
      dto.photo === undefined &&
      isActivating &&
      planMemberAvatarPhoto(
        feature.copy as LandingMemberCopy,
        profileAvatarValue,
      ) !== 'keep';
    const avatarPhoto =
      isProfilePhotoRequested || isActivationAvatarCandidate
        ? await this.avatarPhotoOf(memberProfile, staffUserId)
        : null;
    const freshUploadKey = dto.photo
      ? await this.memberPhotos.copyUpload(dto.photo.imageKey)
      : null;
    const freshCopyKey =
      freshUploadKey ?? copiedKeyOf(avatarPhoto?.copyResult ?? null);

    let replacedKey: string | null = null;
    let unusedCopyKey: string | null = null;
    let saved: LandingFeature;
    try {
      saved = await this.dataSource.transaction(async (manager) => {
        const lockedFeature = await manager
          .createQueryBuilder(LandingFeature, 'feature')
          .where('feature.id = :id', { id })
          .setLock('pessimistic_write')
          .getOne();
        if (!lockedFeature) {
          throw landingError('landing_feature_not_found');
        }
        const previousState = {
          copy: lockedFeature.copy,
          active: lockedFeature.active,
        };

        if (isMemberSlot) {
          const storedCopy = lockedFeature.copy as LandingMemberCopy;
          // An activation copy is applied only while the locked row still
          // needs one: a staff photo saved meanwhile keeps its place.
          const shouldFollowAvatar =
            avatarPhoto !== null &&
            (isProfilePhotoRequested ||
              planMemberAvatarPhoto(storedCopy, profileAvatarValue) !== 'keep');
          if (avatarPhoto !== null && !shouldFollowAvatar) {
            unusedCopyKey = copiedKeyOf(avatarPhoto.copyResult);
          }
          const nextCopy = nextMemberCopy(storedCopy, {
            text: validatedCopy as LandingMemberCopy | undefined,
            photo: this.photoChangeOf(
              freshUploadKey,
              shouldFollowAvatar ? avatarPhoto : null,
              staffUserId,
            ),
            framing: dto.photoFraming,
            profileAvatarValue,
          });
          // The copy the write replaced is the one the locked row held, so a
          // live copy is never the one deleted.
          if (
            storedCopy.photoKey &&
            storedCopy.photoKey !== nextCopy.photoKey
          ) {
            replacedKey = storedCopy.photoKey;
          }
          lockedFeature.copy = nextCopy;
        } else if (validatedCopy !== undefined) {
          // The validated text carries no server field; the stored image
          // copy and its source ride over unchanged.
          lockedFeature.copy = {
            ...withoutSlotImageFields(validatedCopy),
            ...slotImageFieldsOf(lockedFeature.copy as LandingBlurbCopy),
          };
        }
        if (dto.active !== undefined) {
          lockedFeature.active = dto.active;
        }
        const updatedFeature = await manager.save(lockedFeature);
        await writeLandingAuditRow(manager, {
          actorId: staffUserId,
          action: LANDING_AUDIT_ACTIONS.featureUpdated,
          section: lockedFeature.section,
          featureId: lockedFeature.id,
          targetId: lockedFeature.targetId,
          changedFields: landingChangedFieldNames(previousState, {
            copy: lockedFeature.copy,
            active: lockedFeature.active,
          }),
        });
        return updatedFeature;
      });
    } catch (error) {
      await this.memberPhotos.discardUnusedCopy(freshCopyKey);
      throw error;
    }
    await this.memberPhotos.deleteLandingCopy(replacedKey);
    await this.memberPhotos.discardUnusedCopy(unusedCopyKey);

    // A member slot reuses the profile read above: the PATCH writes only the
    // slot, never the profile, so that read is still the current state.
    const targetState = isMemberSlot
      ? memberTargetState(memberProfile)
      : await this.loadTargetState(saved.section, saved.targetId);
    return toAdminLandingFeatureDTO(
      saved,
      targetState.summary,
      targetState.eligible,
      targetState.hiddenReason,
      targetState.memberProfile,
    );
  }

  /** The photo change a PATCH makes: a replace with the fresh copy of the
   *  staff upload, the member's profile photo for `photo: null` or an
   *  activation that needs it, or none. */
  private photoChangeOf(
    freshUploadKey: string | null,
    avatarPhoto: LandingAvatarPhoto | null,
    staffUserId: string,
  ): LandingMemberPhotoChange | undefined {
    if (freshUploadKey !== null) {
      return {
        kind: 'replace',
        key: freshUploadKey,
        staffUserId,
        now: new Date(),
      };
    }
    return avatarPhoto ? { kind: 'avatar', avatarPhoto } : undefined;
  }

  /**
   * Rewrites every feature's `position` in `dto.section` to the index of its
   * id within `dto.orderedIds`, inside one transaction. `orderedIds` must be
   * exactly the current set of feature ids for that section: any missing or
   * extra id is rejected up front, with no row silently dropped or ignored.
   * One `mod_audit_logs` row records who reordered and the new order.
   */
  async reorderFeatures(
    dto: ReorderLandingFeaturesDto,
    staffUserId: string,
  ): Promise<AdminLandingFeatureDTO[]> {
    await this.dataSource.transaction(async (manager) => {
      // The id-set read and its validation happen INSIDE the transaction,
      // under a row lock on this section, so the set this validates against
      // can't change (another create/delete/reorder in the same section)
      // between the read and the position rewrite below. Locking + validating
      // outside the transaction (the previous shape) left a TOCTOU window: a
      // concurrent create/delete could land in between, and the rewrite below
      // would then run against a stale id-set.
      const existingFeatures = await manager
        .createQueryBuilder(LandingFeature, 'feature')
        .where('feature.section = :section', { section: dto.section })
        .setLock('pessimistic_write')
        .getMany();
      const existingIds = new Set(
        existingFeatures.map((feature) => feature.id),
      );
      const orderedIdsSet = new Set(dto.orderedIds);
      const isExactSameSet =
        dto.orderedIds.length === existingFeatures.length &&
        dto.orderedIds.every((id) => existingIds.has(id)) &&
        existingFeatures.every((feature) => orderedIdsSet.has(feature.id));
      if (!isExactSameSet) {
        throw landingError('landing_order_mismatch');
      }

      // Sequential: these updates share one transactional connection, and
      // TypeORM does not support concurrent queries on a single QueryRunner.
      for (const [index, featureId] of dto.orderedIds.entries()) {
        await manager.update(
          LandingFeature,
          { id: featureId },
          { position: index },
        );
      }
      await writeLandingAuditRow(manager, {
        actorId: staffUserId,
        action: LANDING_AUDIT_ACTIONS.featuresReordered,
        section: dto.section,
        orderedIds: dto.orderedIds,
      });
    });

    return this.listAdminFeatures(dto.section);
  }

  /** Deletes a slot, then after commit its homepage-landing copy, a member
   *  photo or a cover image (best effort, logged): the files route stops
   *  serving the copy the moment no slot stores it. The `mod_audit_logs` row
   *  naming the staff member commits with the delete. */
  async deleteFeature(id: string, staffUserId: string): Promise<void> {
    // The row is read under the same row lock `updateFeature` takes, so a
    // PATCH racing this delete either commits first (and the photo key read
    // here is the one it stored) or waits and then finds no row (and discards
    // its fresh copy). Either way no copy is left behind unnamed.
    const deletedCopyKey = await this.dataSource.transaction(
      async (manager) => {
        const lockedFeature = await manager
          .createQueryBuilder(LandingFeature, 'feature')
          .where('feature.id = :id', { id })
          .setLock('pessimistic_write')
          .getOne();
        if (!lockedFeature) {
          throw landingError('landing_feature_not_found');
        }
        await manager.delete(LandingFeature, { id });
        await writeLandingAuditRow(manager, {
          actorId: staffUserId,
          action: LANDING_AUDIT_ACTIONS.featureDeleted,
          section: lockedFeature.section,
          featureId: lockedFeature.id,
          targetId: lockedFeature.targetId,
        });
        if (lockedFeature.section === LandingSection.Member) {
          return (lockedFeature.copy as LandingMemberCopy).photoKey ?? null;
        }
        return (lockedFeature.copy as LandingBlurbCopy).imageKey ?? null;
      },
    );
    await this.memberPhotos.deleteLandingCopy(deletedCopyKey);
  }

  // ---- batch loaders (a fixed one query per entity type) -------------------

  private async getProfilesByIds(
    userIds: string[],
  ): Promise<Map<string, Profile>> {
    if (!userIds.length) return new Map();
    const profiles = await this.profiles.find({
      where: { userId: In(userIds) },
      // `isMemberEligible` and `isPublicFace` both read `profile.user?.status`,
      // so every caller of this batch loader needs the relation loaded.
      relations: { user: true },
    });
    return new Map(profiles.map((profile) => [profile.userId, profile]));
  }

  private async getCommunitiesByIds(
    communityIds: string[],
  ): Promise<Map<string, Community>> {
    if (!communityIds.length) return new Map();
    const communities = await this.communities.find({
      where: { id: In(communityIds) },
    });
    return new Map(communities.map((community) => [community.id, community]));
  }

  /** The ids of `loadedCommunities` a moderator has hidden or removed. A
   *  takedown names the community by slug (as `CommunitiesService` writes
   *  it) or by id, so both are matched. One query for the whole batch. */
  private async getTakenDownCommunityIds(
    loadedCommunities: Community[],
  ): Promise<Set<string>> {
    if (!loadedCommunities.length) return new Set();
    const communityIdBySubjectId = new Map<string, string>();
    for (const community of loadedCommunities) {
      communityIdBySubjectId.set(community.id, community.id);
      communityIdBySubjectId.set(community.slug, community.id);
    }
    const rows = await this.contentModeration.find({
      where: {
        subjectType: COMMUNITY_MODERATION_SUBJECT_TYPE,
        subjectId: In([...communityIdBySubjectId.keys()]),
      },
      select: { subjectId: true, hiddenAt: true, removedAt: true },
    });
    const takenDownCommunityIds = new Set<string>();
    for (const row of rows) {
      if (row.hiddenAt === null && row.removedAt === null) continue;
      const communityId = communityIdBySubjectId.get(row.subjectId);
      if (communityId !== undefined) takenDownCommunityIds.add(communityId);
    }
    return takenDownCommunityIds;
  }

  private async getChangemakersByIds(
    changemakerIds: string[],
  ): Promise<Map<string, Changemaker>> {
    if (!changemakerIds.length) return new Map();
    const changemakers = await this.changemakers.find({
      where: { id: In(changemakerIds) },
    });
    return new Map(
      changemakers.map((changemaker) => [changemaker.id, changemaker]),
    );
  }

  private async getGatheringsByIds(
    eventIds: string[],
  ): Promise<Map<string, Event>> {
    if (!eventIds.length) return new Map();
    const events = await this.events.find({ where: { id: In(eventIds) } });
    return new Map(events.map((event) => [event.id, event]));
  }

  /** The ids among `events` a space hosts (a lead community with a
   *  `parent_id`), the `landingFeature` row's `excludedForEveryone` space
   *  fact on loaded rows (F47). One community read for the batch, none when
   *  no event names a lead community. */
  private async getSpaceGatheringIds(
    events: readonly Event[],
  ): Promise<Set<string>> {
    const leadCommunityIds = [
      ...new Set(
        events
          .map((event) => event.communityId)
          .filter((communityId): communityId is string => !!communityId),
      ),
    ];
    if (!leadCommunityIds.length) return new Set();
    const leadCommunities = await this.communities.find({
      where: { id: In(leadCommunityIds), parentId: Not(IsNull()) },
      select: { id: true, parentId: true },
    });
    const spaceIds = new Set(
      leadCommunities
        .filter((community) => !!community.parentId)
        .map((community) => community.id),
    );
    return new Set(
      events
        .filter(
          (event) => !!event.communityId && spaceIds.has(event.communityId),
        )
        .map((event) => event.id),
    );
  }

  /** The subset of `eventIds` a moderator has hidden or removed. One query
   *  for the whole batch, read beside `getGatheringsByIds` so a takedown drops
   *  a featured gathering on the very next public read. */
  private async getTakenDownGatheringIds(
    eventIds: string[],
  ): Promise<Set<string>> {
    if (!eventIds.length) return new Set();
    const rows = await this.contentModeration.find({
      where: {
        subjectType: EVENT_MODERATION_SUBJECT_TYPE,
        subjectId: In(eventIds),
      },
      select: { subjectId: true, hiddenAt: true, removedAt: true },
    });
    return new Set(
      rows
        .filter((row) => row.hiddenAt !== null || row.removedAt !== null)
        .map((row) => row.subjectId),
    );
  }

  private async getStoriesByIds(
    articleIds: string[],
  ): Promise<Map<string, MagazineArticle>> {
    if (!articleIds.length) return new Map();
    const articles = await this.articles.find({
      where: { id: In(articleIds) },
    });
    return new Map(articles.map((article) => [article.id, article]));
  }

  private async getAuthorsByIds(
    authorIds: string[],
  ): Promise<Map<string, MagazineAuthor>> {
    const uniqueAuthorIds = [...new Set(authorIds)];
    if (!uniqueAuthorIds.length) return new Map();
    const authors = await this.authors.find({
      where: { id: In(uniqueAuthorIds) },
    });
    return new Map(authors.map((author) => [author.id, author]));
  }

  private async getCommunityMemberCounts(
    communityIds: string[],
  ): Promise<Map<string, number>> {
    if (!communityIds.length) return new Map();
    const rows = await this.communityMembers
      .createQueryBuilder('member')
      .select('member.community_id', 'communityId')
      .addSelect('COUNT(*)', 'count')
      .where('member.community_id IN (:...communityIds)', { communityIds })
      .groupBy('member.community_id')
      .getRawMany<{ communityId: string; count: string }>();
    return new Map(rows.map((row) => [row.communityId, Number(row.count)]));
  }

  /**
   * The first N eligible members (by join date) of each community, joined to
   * their profile, as public roster faces for the featured-community cards.
   * One query for the whole section: a `ROW_NUMBER() OVER (PARTITION BY
   * community_id ...)` window ranks each community's members independently, and
   * the outer filter keeps only the top N per community, so a 5000-member
   * community ships only its top 5 rows here. Ordered by `joined_at ASC` so
   * the owner and longest-standing members lead the strip. Roster-visibility
   * gating stays the caller's own job (`getPublicFeatures`).
   *
   * The inner query joins `users` and requires an open, active, currently
   * unhidden profile before `ROW_NUMBER` ranks the rows, so a private, hidden
   * or suspended member never takes a strip slot: the window function only
   * ever sees eligible rows, so the strip fills with the next eligible member
   * and never leaves a gap. This is the SQL twin of `isPublicFace`; keep both
   * in sync by hand.
   *
   * A face carries the name alone (`toLandingCommunityFace`): these members
   * never agreed to be on the homepage, so no avatar is read or emitted.
   */
  private async getCommunityRosterFaces(
    communityIds: string[],
  ): Promise<Map<string, LandingCommunityFaceDTO[]>> {
    if (!communityIds.length) return new Map();
    const rows = await this.dataSource.query<
      {
        communityId: string;
        firstName: string;
        lastName: string;
      }[]
    >(
      `SELECT ranked.community_id AS "communityId",
              ranked.first_name AS "firstName",
              ranked.last_name AS "lastName"
         FROM (
           SELECT m.community_id,
                  p.first_name,
                  p.last_name,
                  ROW_NUMBER() OVER (
                    PARTITION BY m.community_id ORDER BY m.joined_at ASC
                  ) AS rn
             FROM community_members m
             JOIN profiles p ON p.user_id = m.user_id
             JOIN users u ON u.id = m.user_id
            WHERE m.community_id = ANY($1::uuid[])
              AND u.status = $3
              AND p.visibility = 'open'
              AND (p.hidden_until IS NULL OR p.hidden_until <= now())
         ) ranked
        WHERE ranked.rn <= $2
        ORDER BY ranked.community_id, ranked.rn`,
      [communityIds, LANDING_COMMUNITY_FACE_LIMIT, UserStatus.Active],
    );

    const facesByCommunity = new Map<string, LandingCommunityFaceDTO[]>();
    for (const row of rows) {
      const faces = facesByCommunity.get(row.communityId) ?? [];
      faces.push(toLandingCommunityFace(row));
      facesByCommunity.set(row.communityId, faces);
    }
    return facesByCommunity;
  }

  /** Single-target resolution used by `createFeature`/`updateFeature`, where
   *  only one target is ever looked up per call: batching would add
   *  complexity for no benefit here (contrast the batch loaders above, used
   *  by the list endpoints where N features would otherwise mean N queries). */
  private async loadTargetState(
    section: LandingSection,
    targetId: string,
  ): Promise<TargetState> {
    if (section === LandingSection.Member) {
      const profile = await this.profiles.findOne({
        where: { userId: targetId },
        // `isMemberEligible` reads `profile.user?.status`.
        relations: { user: true },
      });
      return memberTargetState(profile);
    }

    if (section === LandingSection.Community) {
      const community = await this.communities.findOne({
        where: { id: targetId },
      });
      if (!community) return DELETED_TARGET_STATE;
      const takenDownCommunityIds = await this.getTakenDownCommunityIds([
        community,
      ]);
      const isTakenDown = takenDownCommunityIds.has(community.id);
      return {
        eligible: isCommunityEligible(community, isTakenDown),
        hiddenReason: communityHiddenReason(community, isTakenDown),
        summary: communitySummary(community),
        memberProfile: null,
        imageSourceValue: community.coverImageUrl,
      };
    }

    if (section === LandingSection.Gathering) {
      const [event, takenDownGatheringIds] = await Promise.all([
        this.events.findOne({ where: { id: targetId } }),
        this.getTakenDownGatheringIds([targetId]),
      ]);
      if (!event) return DELETED_TARGET_STATE;
      const isTakenDown = takenDownGatheringIds.has(event.id);
      const isSpaceEvent = (await this.getSpaceGatheringIds([event])).has(
        event.id,
      );
      const now = new Date();
      return {
        eligible: isGatheringEligible(event, isTakenDown, isSpaceEvent, now),
        hiddenReason: gatheringHiddenReason(
          event,
          isTakenDown,
          isSpaceEvent,
          now,
        ),
        summary: gatheringSummary(event),
        memberProfile: null,
        imageSourceValue: event.coverImageUrl,
      };
    }

    if (section === LandingSection.Story) {
      const article = await this.articles.findOne({ where: { id: targetId } });
      if (!article) return DELETED_TARGET_STATE;
      const now = new Date();
      return {
        eligible: isStoryEligible(article, now),
        hiddenReason: storyHiddenReason(article, now),
        summary: storySummary(article),
        memberProfile: null,
        imageSourceValue: article.heroImageKey || null,
      };
    }

    const changemaker = await this.changemakers.findOne({
      where: { id: targetId },
    });
    if (!changemaker) return DELETED_TARGET_STATE;
    return {
      eligible: isChangemakerEligible(changemaker),
      hiddenReason: changemakerHiddenReason(changemaker),
      summary: changemakerSummary(changemaker),
      memberProfile: null,
      imageSourceValue: null,
    };
  }
}
