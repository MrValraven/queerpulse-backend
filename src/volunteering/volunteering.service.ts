import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { isUniqueViolation } from '../common/db-errors';
import { reportBackgroundError } from '../common/report-background-error';
import { toImageUrlByReference } from '../common/image-url';
import { communityAvatarPhotoReference } from '../storage/public-media-reference';
import {
  DataSource,
  EntityManager,
  FindOptionsWhere,
  In,
  IsNull,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { MemberLookup, MemberRef, toMemberRef } from '../common/member-ref';
import {
  DEFAULT_LIST_LIMIT,
  normalizePage,
  paginate,
  Paginated,
} from '../common/pagination';
import { allocateUniqueSlug, slugify } from '../common/slug.util';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { AccessTier } from '../communities/entities/community.entity';
import { SUBCOMMUNITY_FEATURE_UNAVAILABLE_CODE } from '../communities/subcommunity-rules';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { isPrivateCommunityWithheld } from '../events/event-community-hosting';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { PartnersService } from '../partners/partners.service';
import { BlockFilterService } from '../social/block-filter.service';
import { User, UserRole, UserStatus } from '../users/entities/user.entity';
import { Profile } from '../users/entities/profile.entity';
import {
  countOpportunityCauseFacets,
  countOpportunityCommitFacets,
} from './opportunity-board-facets';
import {
  CommunityRef,
  MyOpportunitySummary,
  MyTeamStatus,
  MyVolunteerContributionDTO,
  OpportunityBoardFacetCounts,
  VolunteerHoursByCommunityDTO,
  VolunteerHoursByOpportunityDTO,
  VolunteerHoursTotalsDTO,
  OpportunityCardDTO,
  OpportunityDetailDTO,
  PartnerRef,
  toMyOpportunitySummary,
  toOpportunityCard,
  toOpportunityDetail,
  toVolunteerSignup,
  VolunteerSignupDTO,
  VolunteerTeamInviteDTO,
} from './opportunity-response';
import {
  VolunteerOpportunityTeam,
  VolunteerTeamStatus,
} from './entities/volunteer-opportunity-team.entity';
import {
  SignupStatus,
  VolunteerSignup,
} from './entities/volunteer-signup.entity';
import {
  VOLUNTEER_SESSION_COMPLETED,
  VolunteerSessionCompletedEvent,
} from './volunteering.events';
import {
  OpportunityCause,
  OpportunityCommitLevel,
  OpportunityCommitment,
  OpportunityDetailBody,
  OpportunityStatus,
  OpportunityTask,
  VolunteerOpportunity,
} from './entities/volunteer-opportunity.entity';

// Postgres unique-violation SQLSTATE. Mirrors `CompaniesService`'s/
// `JobsService`'s identical file-local helper (not shared/exported, kept
// consistent with that precedent).
export interface CreateOpportunityInput {
  org: string;
  // Resolved to `partner_id` via `PartnersService.ownedIdBySlug` (see
  // `resolvePartnerId`). `null` when absent or `''`. An approved partner the
  // poster does not maintain 403s and every other miss (unknown slug, pending
  // or rejected application) 404s, except an unchanged link on update, which
  // is kept as is.
  partnerSlug?: string;
  // Resolved to `community_id` via
  // `CommunityMembershipService.assertOwnerOrModBySlug` (see
  // `resolveCommunityId`). Same rules as `partnerSlug`, with owner/mod
  // standing as the test. At most one of the two may be non-empty (400).
  communitySlug?: string;
  role: string;
  // One to three, poster-ordered. Deduplicated by `dedupeCauses` before it
  // reaches the column, so a client sending the same cause twice stores it
  // once.
  causes: OpportunityCause[];
  commit: OpportunityCommitLevel;
  time: string;
  location: string;
  skills?: string[];
  desc: string;
  spotsTotal: number;
  applyRole: string;
  why?: string[];
  tasks?: OpportunityTask[];
  commitments?: OpportunityCommitment[];
  goodFor?: string[];
  teamIntro?: string;
  // Member slugs. SEC-112: each one becomes a pending team INVITE the member
  // accepts or declines (see `inviteTeamMembers`); nobody is listed publicly
  // until they accept.
  team?: string[];
  handle?: string; // desired slug; defaults from `role`+`org`
}

// `handle` only ever applies at creation time: a slug never changes
// post-creation (mirrors `UpdateCompanyInput`/`UpdateJobInput`).
// `partnerSlug`/`communitySlug` re-link the organisation on PATCH. `team` on
// PATCH (SEC-112) invites any member it names who holds no team row yet, and
// leaves every existing row as it is: it never removes anyone, and a member
// who declined or left is never invited again.
export type UpdateOpportunityInput = Partial<
  Omit<CreateOpportunityInput, 'handle'>
>;

export interface OpportunityListQuery {
  // Matches an opportunity listing this cause in ANY position, not just the
  // one it leads with: a chip must find everything filed under it.
  cause?: OpportunityCause;
  commit?: OpportunityCommitLevel;
  page?: number;
}

export interface CreateSignupInput {
  note?: string;
}

/** `confirmCompletion`'s input. See `CompleteSignupDto` for the validation
 *  that bounds `hours` to a single day at the request boundary. */
export interface CompleteSignupInput {
  attended: boolean;
  hours: number;
}

/** `volunteerHoursTotals`'s window and optional community scope. Both `from`
 *  and `to` are optional; omitting both reports over all time. */
export interface VolunteerHoursQuery {
  from?: Date;
  to?: Date;
  communityId?: string;
}

/** Hard ceiling on one confirmed session, mirroring `CompleteSignupDto`'s
 *  `@Max(24)` and the `CK_volunteer_signups_hours_range` CHECK. Repeated here
 *  so the service refuses an out-of-range value even when a caller bypasses
 *  the request pipe (a future admin console calling the service directly). */
const MAX_SESSION_HOURS = 24;

/** How many rows the per-opportunity / per-community breakdowns return. The
 *  platform totals are exact regardless; only the breakdown lists are cut. */
export const HOURS_BREAKDOWN_LIMIT = 100;

/** How many open opportunities the community Volunteering tab shows at once
 *  (`pageOpenByCommunity`). The response carries the full `total`, so the tab
 *  can say how many more are open beyond this page. */
export const COMMUNITY_OPPORTUNITIES_LIMIT = 50;

/** The `code` on the 409 a sign-up to a closed opportunity gets, so the
 *  client can show its own "this opportunity has closed" copy. */
export const OPPORTUNITY_CLOSED_CODE = 'OPPORTUNITY_CLOSED';

/** ENG-703. The `code` on the 409 a sign-up or an accept gets when every spot
 *  is already taken by an accepted volunteer. */
export const OPPORTUNITY_FULL_CODE = 'OPPORTUNITY_FULL';

/** SEC-112. How many members a team holds, invited and accepted together:
 *  the same 100 `CreateOpportunityDto.team`'s `@ArrayMaxSize` allows. */
export const MAX_TEAM_MEMBERS = 100;

/** SEC-112. The `code` on the 400 a PATCH gets when its new invites would
 *  take the team past `MAX_TEAM_MEMBERS`. */
export const TEAM_FULL_CODE = 'TEAM_FULL';

/**
 * SEC-112. The `code` on the 404 an accept gets when there is no pending
 * invite to accept: never sent, already answered, the opportunity unknown or
 * taken down or withheld, or a block between the poster and the invitee.
 * Every one of those answers identically, so a block is never confirmable.
 */
export const TEAM_INVITE_NOT_FOUND_CODE = 'TEAM_INVITE_NOT_FOUND';

function teamInviteNotFound(): NotFoundException {
  return new NotFoundException({
    message: 'This team invite no longer exists',
    code: TEAM_INVITE_NOT_FOUND_CODE,
  });
}

/** Drops repeated causes while keeping the poster's order, so the first
 * occurrence of each wins. `@ArrayMaxSize` counts what the client SENT, so
 * without this a payload of `[youth, youth, youth]` passes validation and the
 * card prints "Youth . Youth . Youth". The first entry survives either way,
 * which is the one the card leads with and tints from. */
function dedupeCauses(causes: OpportunityCause[]): OpportunityCause[] {
  return [...new Set(causes)];
}

/** An opportunity is attributed to at most ONE linked organisation: a partner
 * or a community. The picker sends `''` for the side it leaves empty, so only
 * a request carrying two non-empty slugs is refused (400). Checked on create
 * and on update, before anything resolves or saves. */
function assertSingleOrganisationLink(dto: {
  partnerSlug?: string;
  communitySlug?: string;
}): void {
  if (dto.partnerSlug && dto.communitySlug) {
    throw new BadRequestException(
      'An opportunity can be linked to one organisation: a partner or a community',
    );
  }
}

/** Fills every `OpportunityDetailBody` subfield so the `jsonb NOT NULL`
 * `detail` column is always fully populated, even when a caller only
 * supplies part of it (or omits it entirely at creation). Mirrors
 * `JobsService`'s `normalizeDetail`. */
function normalizeDetail(dto: {
  why?: string[];
  tasks?: OpportunityTask[];
  commitments?: OpportunityCommitment[];
  goodFor?: string[];
  teamIntro?: string;
}): OpportunityDetailBody {
  return {
    why: dto.why ?? [],
    tasks: dto.tasks ?? [],
    commitments: dto.commitments ?? [],
    goodFor: dto.goodFor ?? [],
    teamIntro: dto.teamIntro ?? null,
  };
}

// An opportunity is reported (and taken down) under the `volunteering`
// subject, keyed by the opportunity slug, matching the report control on the
// opportunity detail page (`subjectType="volunteering"`, `subjectId={opportunity.slug}`)
// and what the shared `content_moderation` row therefore stores. Mirrors
// `JobsService`'s identical `JOB_SUBJECT_TYPE` precedent.
const VOLUNTEERING_SUBJECT_TYPE = 'volunteering';

// Platform staff (moderator/admin) still see a moderator-taken-down
// opportunity on the read paths; ordinary members don't. Mirrors
// `JobsService`'s identical `STAFF_ROLES`/`isStaffRole`.
const STAFF_ROLES: readonly string[] = [UserRole.Moderator, UserRole.Admin];

function isStaffRole(role: string | undefined): boolean {
  return role != null && STAFF_ROLES.includes(role);
}

@Injectable()
export class VolunteeringService {
  private readonly logger = new Logger(VolunteeringService.name);

  constructor(
    @InjectRepository(VolunteerOpportunity)
    private readonly opportunities: Repository<VolunteerOpportunity>,
    @InjectRepository(VolunteerOpportunityTeam)
    private readonly team: Repository<VolunteerOpportunityTeam>,
    @InjectRepository(VolunteerSignup)
    private readonly signups: Repository<VolunteerSignup>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    private readonly dataSource: DataSource,
    private readonly partnersService: PartnersService,
    private readonly communityMembership: CommunityMembershipService,
    private readonly notifications: NotificationsService,
    // Fires `VOLUNTEER_SESSION_COMPLETED` once a session is confirmed, which
    // `RecognitionListener` consumes so contribution finally earns XP. Same
    // fire-and-forget, post-commit `emit` idiom as `EVENT_RSVPED` in
    // `RsvpService`; one-way, nothing in recognition calls back into here.
    private readonly eventEmitter: EventEmitter2,
    // Reads the shared `content_moderation` state so a moderator takedown on a
    // `volunteering` subject withholds the opportunity from ordinary members'
    // read paths. Mirrors `JobsService`'s identical injection.
    private readonly contentModeration: ContentModerationService,
    // ENG-474. Drops the poster and teammates who sit in a block with the
    // viewer from the public detail (`visibleMembersFor`).
    private readonly blockFilter: BlockFilterService,
  ) {}

  // Drops any opportunity under a `volunteering` takedown (hidden OR removed)
  // from an opportunity query builder, in-query so pagination/counts stay
  // consistent, the same reason `JobsService.excludeModeratedJobs` filters
  // in-query, before the page is fetched at a fixed size. An opportunity is
  // NOT rendered as a tombstone the way a forum post is, so BOTH hidden and
  // removed are excluded here. The `o.slug` reference is spliced verbatim
  // into raw SQL (never user input); no cast is needed, since both
  // `content_moderation.subject_id` and `volunteer_opportunities.slug` are
  // varchar, keyed on the unique `(subject_type, subject_id)` index.
  private excludeModeratedOpportunities(
    qb: SelectQueryBuilder<VolunteerOpportunity>,
  ): void {
    qb.andWhere(
      `NOT EXISTS (
        SELECT 1 FROM "content_moderation" "cm"
        WHERE "cm"."subject_type" = :volunteeringSubjectType
          AND "cm"."subject_id" = o.slug
          AND ("cm"."hidden_at" IS NOT NULL OR "cm"."removed_at" IS NOT NULL)
      )`,
      { volunteeringSubjectType: VOLUNTEERING_SUBJECT_TYPE },
    );
  }

  async create(
    posterId: string,
    dto: CreateOpportunityInput,
  ): Promise<OpportunityDetailDTO> {
    const { opportunity, invitedUserIds } = await this.createWithUniqueSlug(
      posterId,
      dto,
    );
    // After the commit, so a rolled-back create never notifies anyone.
    await this.notifyTeamInvitees(opportunity, posterId, invitedUserIds);
    return this.buildDetail(opportunity, posterId);
  }

  // The slug pre-check (`allocateUniqueSlug`) can lose a race to a concurrent
  // create landing between the read and this INSERT; the unique index on
  // `slug` is the real backstop and turns that race into a 23505, which
  // aborts the whole transaction, forcing a retry with a freshly recomputed
  // slug (mirrors `CompaniesService.createWithUniqueSlug`).
  private async createWithUniqueSlug(
    posterId: string,
    dto: CreateOpportunityInput,
  ): Promise<{ opportunity: VolunteerOpportunity; invitedUserIds: string[] }> {
    const MAX_ATTEMPTS = 5;
    // Resolved once, outside the retry loop — these are reads against
    // Partners/Communities, not part of the slug-race being retried below.
    // A new opportunity has no current link, so both resolvers run their
    // full ownership checks.
    assertSingleOrganisationLink(dto);
    const partnerId = await this.resolvePartnerId(dto.partnerSlug, posterId);
    const communityId = await this.resolveCommunityId(
      dto.communitySlug,
      posterId,
    );
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const slug = await allocateUniqueSlug(
        slugify(dto.handle ?? `${dto.role} ${dto.org}`, 'opportunity'),
        (s) => this.opportunities.exists({ where: { slug: s } }),
      );

      try {
        return await this.dataSource.transaction(async (manager) => {
          const opportunitiesRepo = manager.getRepository(VolunteerOpportunity);

          const opportunity = await opportunitiesRepo.save(
            opportunitiesRepo.create({
              slug,
              org: dto.org,
              partnerId,
              communityId,
              role: dto.role,
              causes: dedupeCauses(dto.causes),
              commit: dto.commit,
              time: dto.time,
              location: dto.location,
              skills: dto.skills ?? [],
              desc: dto.desc,
              detail: normalizeDetail(dto),
              spotsTotal: dto.spotsTotal,
              applyRole: dto.applyRole,
              posterId,
              status: OpportunityStatus.Open,
            }),
          );

          // SEC-112: every named member gets a pending invite, never a seat.
          const invitedUserIds = await this.inviteTeamMembers(
            manager,
            opportunity.id,
            posterId,
            dto.team ?? [],
          );

          return { opportunity, invitedUserIds };
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          if (attempt < MAX_ATTEMPTS) {
            // Lost the slug race — recompute and retry a fresh transaction
            // (the aborted one can't be resumed).
            continue;
          }
          throw new ConflictException(
            'Could not allocate a unique opportunity slug',
          );
        }
        throw err;
      }
    }
    // Unreachable: the loop either returns a saved opportunity or throws above.
    throw new ConflictException('Could not allocate a unique opportunity slug');
  }

  /**
   * `GET /volunteering`: one page of board cards, plus `facets`, how many
   * opportunities each time commitment and each cause would yield under the
   * rest of this request's filters (see `OpportunityBoardFacetCounts`).
   */
  async list(
    query: OpportunityListQuery,
  ): Promise<
    Paginated<OpportunityCardDTO> & { facets: OpportunityBoardFacetCounts }
  > {
    const page = normalizePage(query.page);
    const opportunitiesQuery = this.boardBaseQuery(query, null).orderBy(
      'o.created_at',
      'DESC',
    );

    // The page and the three facet reads are independent, so they go out
    // together in one Promise.all. Each facet group gets its own base, with
    // its own filter lifted. `allCauses` is a plain count over the same
    // cause-lifted base: causes overlap, so the per-cause counts cannot be
    // summed into it.
    const [pageOfCards, commit, cause, allCauses] = await Promise.all([
      paginate(opportunitiesQuery, page, (rows) => this.toCards(rows)),
      countOpportunityCommitFacets(this.boardBaseQuery(query, 'commit')),
      countOpportunityCauseFacets(
        this.boardBaseQuery(query, 'cause'),
        this.dataSource,
      ),
      this.boardBaseQuery(query, 'cause').getCount(),
    ]);
    return { ...pageOfCards, facets: { commit, cause, allCauses } };
  }

  /**
   * The public board's filters and visibility gates, shared by the page and
   * its facet counts so the numbers on the chips can never drift from the
   * cards they lead to. `lift` leaves that one filter's own predicate OFF, so
   * this query can count that group's facets (the communities browse's
   * `browseBaseQuery(viewer, query, skip)` is the same contract). The two
   * visibility gates are never lifted: a takedown or a private attribution
   * must not leak through a count either.
   */
  private boardBaseQuery(
    query: OpportunityListQuery,
    lift: 'commit' | 'cause' | null,
  ): SelectQueryBuilder<VolunteerOpportunity> {
    const qb = this.opportunities.createQueryBuilder('o');

    if (lift !== 'cause' && query.cause) {
      // Array overlap, served by `IDX_volunteer_opportunities_causes` (GIN).
      // The explicit cast is required: without it Postgres cannot infer the
      // element type of the bound array literal and rejects the `&&`.
      qb.andWhere(
        'o.causes && ARRAY[:cause]::volunteer_opportunities_cause_enum[]',
        { cause: query.cause },
      );
    }
    if (lift !== 'commit' && query.commit) {
      qb.andWhere('o.commit = :commit', { commit: query.commit });
    }
    this.excludeModeratedOpportunities(qb);
    this.excludePrivateAttributedOpportunities(qb);

    return qb;
  }

  // The public board reaches every visitor, and a `private` community's
  // existence is a secret its roster keeps (`community-gate.ts`). So the board
  // drops every opportunity attributed to one, in-query for the same
  // pagination reason as `excludeModeratedOpportunities`. Request, invite and
  // public attributions stay listed, since those names are public in
  // discover. Community-scoped reads (the pulse lane, the Volunteering tab)
  // are gated upstream by the community's own visibility check and keep them.
  private excludePrivateAttributedOpportunities(
    qb: SelectQueryBuilder<VolunteerOpportunity>,
  ): void {
    qb.andWhere(
      `NOT EXISTS (
        SELECT 1 FROM "communities" "attributed_community"
        WHERE "attributed_community"."id" = o.community_id
          AND "attributed_community"."access_tier" = :privateAccessTier
      )`,
      { privateAccessTier: AccessTier.Private },
    );
  }

  /**
   * One opportunity by slug, for the public detail page.
   *
   * `viewerId` is NULL for a logged-out visitor (`GET /volunteering/:slug` is
   * `@Public()` + `OptionalJwtAuthGuard`, so the page reaches anyone). The
   * null case is handled explicitly in `buildDetail` rather than being passed
   * through to the repository: a `where: { userId: undefined }` is silently
   * DROPPED by TypeORM, which would have answered "has this viewer signed
   * up?" with "has ANYBODY signed up?".
   */
  async getBySlug(
    slug: string,
    viewerId: string | null,
    viewerRole?: string,
  ): Promise<OpportunityDetailDTO> {
    const opportunity = await this.loadOr404(slug);
    // A moderator takedown (hidden OR removed) withholds the opportunity's
    // detail from ordinary members: it 404s exactly as an unknown slug does,
    // so the takedown isn't even confirmable. Platform staff and the
    // opportunity's own poster are exempt: staff act on it, the poster still
    // manages it (and still sees it in `listMine`). `viewerId !== null` guards
    // the poster comparison the same way `buildDetail`'s `isPoster` does: an
    // anonymous viewer's absent id always fails to equal a null `posterId` on
    // an orphaned opportunity. Mirrors `JobsService.getBySlug`.
    const isPoster = viewerId !== null && opportunity.posterId === viewerId;
    if (!isStaffRole(viewerRole) && !isPoster) {
      const state = await this.contentModeration.stateFor(
        VOLUNTEERING_SUBJECT_TYPE,
        opportunity.slug,
      );
      if (state.hidden || state.removed) {
        throw new NotFoundException('Opportunity not found');
      }
    }
    await this.assertAttributedCommunityVisible(
      opportunity,
      viewerId,
      viewerRole,
    );
    return this.buildDetail(opportunity, viewerId);
  }

  async update(
    slug: string,
    posterId: string,
    dto: UpdateOpportunityInput,
  ): Promise<OpportunityDetailDTO> {
    const opportunity = await this.loadOr404(slug);
    if (opportunity.posterId !== posterId) {
      throw new ForbiddenException(
        'Only the poster can update this opportunity',
      );
    }
    assertSingleOrganisationLink(dto);

    Object.assign(opportunity, {
      ...(dto.org !== undefined ? { org: dto.org } : {}),
      ...(dto.role !== undefined ? { role: dto.role } : {}),
      ...(dto.causes !== undefined ? { causes: dedupeCauses(dto.causes) } : {}),
      ...(dto.commit !== undefined ? { commit: dto.commit } : {}),
      ...(dto.time !== undefined ? { time: dto.time } : {}),
      ...(dto.location !== undefined ? { location: dto.location } : {}),
      ...(dto.skills !== undefined ? { skills: dto.skills } : {}),
      ...(dto.desc !== undefined ? { desc: dto.desc } : {}),
      ...(dto.spotsTotal !== undefined ? { spotsTotal: dto.spotsTotal } : {}),
      ...(dto.applyRole !== undefined ? { applyRole: dto.applyRole } : {}),
    });

    // Unlike `handle`/`team`, `partnerSlug` IS a legitimate PATCH field (see
    // `UpdateOpportunityInput`'s comment). Absent (`undefined`) leaves the
    // existing link untouched; `''` clears it; any other slug re-resolves it.
    // The current id is passed so an unchanged link (the edit form always
    // re-sends the full state) is kept without re-running the ownership check.
    if (dto.partnerSlug !== undefined) {
      opportunity.partnerId = await this.resolvePartnerId(
        dto.partnerSlug,
        posterId,
        opportunity.partnerId,
      );
    }

    // Same "absent leaves it, `''` clears it, a slug re-resolves it" semantics
    // as `partnerSlug` above, via `resolveCommunityId` instead.
    if (dto.communitySlug !== undefined) {
      opportunity.communityId = await this.resolveCommunityId(
        dto.communitySlug,
        posterId,
        opportunity.communityId,
      );
    }

    // One linked organisation at most. Linking one side clears the other, so
    // a partial PATCH that names only the new side cannot leave both set.
    // Runs after both resolvers, which read the current ids above.
    if (dto.partnerSlug) opportunity.communityId = null;
    if (dto.communitySlug) opportunity.partnerId = null;

    // `why`/`tasks`/`commitments`/`goodFor`/`teamIntro` are flat fields on
    // `CreateOpportunityDto` (unlike Jobs' single nested `detail` object), so
    // each patches its own `detail` subfield independently rather than
    // requiring/replacing the whole jsonb blob.
    if (
      dto.why !== undefined ||
      dto.tasks !== undefined ||
      dto.commitments !== undefined ||
      dto.goodFor !== undefined ||
      dto.teamIntro !== undefined
    ) {
      opportunity.detail = {
        why: dto.why ?? opportunity.detail.why,
        tasks: dto.tasks ?? opportunity.detail.tasks,
        commitments: dto.commitments ?? opportunity.detail.commitments,
        goodFor: dto.goodFor ?? opportunity.detail.goodFor,
        teamIntro:
          dto.teamIntro !== undefined
            ? dto.teamIntro
            : opportunity.detail.teamIntro,
      };
    }

    // One transaction for the edit and any new team invites, so a team that
    // would overflow `MAX_TEAM_MEMBERS` refuses the whole save.
    const { saved, invitedUserIds } = await this.dataSource.transaction(
      async (manager) => {
        const savedOpportunity = await manager
          .getRepository(VolunteerOpportunity)
          .save(opportunity);
        const newlyInvitedUserIds =
          dto.team === undefined
            ? []
            : await this.inviteTeamMembers(
                manager,
                savedOpportunity.id,
                posterId,
                dto.team,
              );
        return {
          saved: savedOpportunity,
          invitedUserIds: newlyInvitedUserIds,
        };
      },
    );
    await this.notifyTeamInvitees(saved, posterId, invitedUserIds);
    return this.buildDetail(saved, posterId);
  }

  // Idempotent: re-closing an already-closed opportunity just re-saves the
  // same status (mirrors `JobsService.close`'s identical terminal-state
  // precedent).
  async close(slug: string, posterId: string): Promise<OpportunityDetailDTO> {
    const opportunity = await this.loadOr404(slug);
    if (opportunity.posterId !== posterId) {
      throw new ForbiddenException(
        'Only the poster can close this opportunity',
      );
    }
    opportunity.status = OpportunityStatus.Closed;
    const saved = await this.opportunities.save(opportunity);
    return this.buildDetail(saved, posterId);
  }

  // Capacity is scoped to ACCEPTED signups only — a pile of pending
  // applications never blocks new applicants, only confirmed volunteers do.
  // Uniqueness is still enforced inside the same pessimistic-write-locked
  // transaction (mirrors the prior version), but a `declined` row for this
  // (opportunity, user) pair is reactivated in place rather than rejected —
  // see the design's "reapply after decline" decision — since the UNIQUE
  // constraint on (opportunity_id, user_id) forbids a second row either way.
  async signup(
    slug: string,
    userId: string,
    dto: CreateSignupInput,
  ): Promise<VolunteerSignupDTO> {
    // Null both before the transaction resolves it and when the poster has
    // erased their account
    // (`SetNullContentAuthorFksOnUserErasure1794610000000`): the opportunity
    // outlives them, so a signup still records, it just notifies nobody.
    let posterId: string | null = null;
    const saved = await this.dataSource.transaction(async (manager) => {
      const opportunity = await manager.findOne(VolunteerOpportunity, {
        where: { slug },
        lock: { mode: 'pessimistic_write' },
      });
      if (!opportunity) {
        throw new NotFoundException('Opportunity not found');
      }
      posterId = opportunity.posterId;
      if (posterId !== null && posterId === userId) {
        throw new ForbiddenException(
          'You cannot apply to your own opportunity',
        );
      }

      // SEC-113. A block between the applicant and the poster, in either
      // direction, answers exactly as an unknown slug does: the same 404 and
      // message, so the applicant cannot learn of the block, and nothing of
      // theirs reaches the poster.
      if (posterId !== null) {
        const blockedIds = await this.blockFilter.blockedUserIds(userId, [
          posterId,
        ]);
        if (blockedIds.has(posterId)) {
          throw new NotFoundException('Opportunity not found');
        }
      }

      // An opportunity attributed to a private community 404s for anyone off
      // its roster, as its detail page does, so a sign-up attempt cannot
      // confirm it exists. Platform staff get no exemption here: staff read
      // the detail to act on it, and a sign-up is a member action.
      await this.assertAttributedCommunityVisible(opportunity, userId);

      // A moderator takedown withholds a taken-down opportunity from new
      // signups the same way `getBySlug` withholds its detail page, refusing
      // with the same 404 an unknown slug gets so the takedown isn't
      // confirmable this way either.
      const state = await this.contentModeration.stateFor(
        VOLUNTEERING_SUBJECT_TYPE,
        opportunity.slug,
      );
      if (state.hidden || state.removed) {
        throw new NotFoundException('Opportunity not found');
      }

      // A closed opportunity takes no new sign-ups, a declined applicant's
      // reapplication included. Checked after the takedown so a taken-down
      // opportunity still answers 404, and before capacity so a closed one
      // that also happens to be full reads as closed.
      if (opportunity.status === OpportunityStatus.Closed) {
        throw new ConflictException({
          message: 'This opportunity is closed',
          code: OPPORTUNITY_CLOSED_CODE,
        });
      }

      const signupRepo = manager.getRepository(VolunteerSignup);
      const acceptedCount = await signupRepo.count({
        where: { opportunityId: opportunity.id, status: SignupStatus.Accepted },
      });
      if (acceptedCount >= opportunity.spotsTotal) {
        throw new ConflictException({
          message: 'This opportunity is at capacity',
          code: OPPORTUNITY_FULL_CODE,
        });
      }

      const existing = await signupRepo.findOne({
        where: { opportunityId: opportunity.id, userId },
      });
      if (existing) {
        if (existing.status !== SignupStatus.Declined) {
          throw new ConflictException(
            'You have already signed up for this opportunity',
          );
        }
        existing.note = dto.note ?? null;
        existing.status = SignupStatus.Pending;
        existing.decidedAt = null;
        return signupRepo.save(existing);
      }

      try {
        return await signupRepo.save(
          signupRepo.create({
            opportunityId: opportunity.id,
            userId,
            note: dto.note ?? null,
            status: SignupStatus.Pending,
          }),
        );
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new ConflictException(
            'You have already signed up for this opportunity',
          );
        }
        throw err;
      }
    });

    const member = await this.memberRefFor(userId);

    // Best-effort: the signup already committed above, so a notification
    // failure must never surface as a failed signup (mirrors
    // `CommunitiesService.triageJoinRequest`'s identical try/catch-swallow).
    try {
      if (posterId !== null) {
        await this.notifications.create(
          posterId,
          NotificationType.VolunteerApplicationReceived,
          { source: 'volunteering', opportunitySlug: slug },
          userId,
        );
      }
    } catch {
      // Intentionally ignored.
    }

    return toVolunteerSignup(saved, member);
  }

  // Idempotent delete: withdrawing when there's no signup is a no-op, not a
  // 404 (mirrors the "self" guard's semantics — there's nothing distinct to
  // report either way from the caller's perspective).
  async withdraw(slug: string, userId: string): Promise<void> {
    const opportunity = await this.loadOr404(slug);
    await this.signups.delete({ opportunityId: opportunity.id, userId });
  }

  /**
   * SEC-112. `GET /volunteering/me/team-invites`: the opportunities whose
   * poster named the viewer on their team and that still wait on an answer.
   * Lists only invites the viewer could accept right now: the opportunity is
   * open, free of any takedown, visible through its attribution, and its
   * poster is in no block with the viewer. Filtered in-query except the
   * private attribution, which needs the roster.
   */
  async listMyTeamInvites(userId: string): Promise<VolunteerTeamInviteDTO[]> {
    const invitesQuery = this.opportunities
      .createQueryBuilder('o')
      .innerJoin(
        VolunteerOpportunityTeam,
        'team_row',
        '"team_row"."opportunity_id" = o.id',
      )
      .where('"team_row"."user_id" = :teamUserId', { teamUserId: userId })
      .andWhere('"team_row"."status" = :invitedTeamStatus', {
        invitedTeamStatus: VolunteerTeamStatus.Invited,
      })
      .andWhere('o.status = :openStatus', {
        openStatus: OpportunityStatus.Open,
      })
      .orderBy('"team_row"."created_at"', 'DESC')
      .limit(DEFAULT_LIST_LIMIT);
    this.excludeModeratedOpportunities(invitesQuery);
    this.blockFilter.excludeBlocked(invitesQuery, userId, '"o"."poster_id"');
    const invitedOpportunities = await this.withoutWithheldAttributions(
      await invitesQuery.getMany(),
      userId,
    );
    if (!invitedOpportunities.length) return [];

    const posterIds = invitedOpportunities
      .map((opportunity) => opportunity.posterId)
      .filter((posterId): posterId is string => !!posterId);
    const posterRefs = await new MemberLookup(this.profiles).byUserIds([
      ...new Set(posterIds),
    ]);
    return invitedOpportunities.map((opportunity) => ({
      slug: opportunity.slug,
      role: opportunity.role,
      org: opportunity.org,
      poster: opportunity.posterId
        ? (posterRefs.get(opportunity.posterId) ?? null)
        : null,
    }));
  }

  /**
   * SEC-112. The invitee says yes, and "Who's already in" names them from
   * now on. Rechecks everything `listMyTeamInvites` filters on. An unknown
   * slug, a takedown, a withheld private attribution, a block with the poster
   * in either direction and an invite that is not pending all answer the
   * same 404 (`TEAM_INVITE_NOT_FOUND_CODE`). A closed opportunity answers the
   * 409 a closed sign-up gets, since a closed posting is public knowledge.
   * The guarded UPDATE closes the race with a concurrent decline.
   */
  async acceptTeamInvite(slug: string, userId: string): Promise<void> {
    const opportunity = await this.opportunities.findOne({ where: { slug } });
    if (!opportunity) throw teamInviteNotFound();

    const moderationState = await this.contentModeration.stateFor(
      VOLUNTEERING_SUBJECT_TYPE,
      opportunity.slug,
    );
    if (moderationState.hidden || moderationState.removed) {
      throw teamInviteNotFound();
    }
    const [visibleOpportunity] = await this.withoutWithheldAttributions(
      [opportunity],
      userId,
    );
    if (!visibleOpportunity) throw teamInviteNotFound();
    if (opportunity.posterId) {
      const blockedIds = await this.blockFilter.blockedUserIds(userId, [
        opportunity.posterId,
      ]);
      if (blockedIds.has(opportunity.posterId)) throw teamInviteNotFound();
    }

    const invite = await this.team.findOne({
      where: {
        opportunityId: opportunity.id,
        userId,
        status: VolunteerTeamStatus.Invited,
      },
    });
    if (!invite) throw teamInviteNotFound();
    if (opportunity.status === OpportunityStatus.Closed) {
      throw new ConflictException({
        message: 'This opportunity is closed',
        code: OPPORTUNITY_CLOSED_CODE,
      });
    }

    const claim = await this.team
      .createQueryBuilder()
      .update(VolunteerOpportunityTeam)
      .set({ status: VolunteerTeamStatus.Accepted })
      .where('id = :inviteId AND status = :invitedTeamStatus', {
        inviteId: invite.id,
        invitedTeamStatus: VolunteerTeamStatus.Invited,
      })
      .execute();
    if (claim.affected === 0) throw teamInviteNotFound();
    await this.notifyPosterOfTeamAnswer(
      opportunity,
      userId,
      NotificationType.VolunteerTeamAccepted,
    );
  }

  /**
   * SEC-112. The invitee says no. Idempotent and always silent: an unknown
   * slug or an invite already answered is a no-op, so this route confirms
   * nothing about the opportunity or a block. The row stays as `declined`,
   * so a later save naming them again cannot re-invite them.
   */
  async declineTeamInvite(slug: string, userId: string): Promise<void> {
    const movedOpportunity = await this.moveOwnTeamRow(
      slug,
      userId,
      VolunteerTeamStatus.Invited,
      VolunteerTeamStatus.Declined,
    );
    if (movedOpportunity) {
      await this.notifyPosterOfTeamAnswer(
        movedOpportunity,
        userId,
        NotificationType.VolunteerTeamDeclined,
      );
    }
  }

  /**
   * SEC-112. An accepted teammate takes their name off the team. Same silent,
   * idempotent shape as `declineTeamInvite`, and the row becomes `declined`
   * for the same no-re-invite reason. Allowed whatever the opportunity's
   * state or any block, since removing yourself must always work.
   */
  async leaveTeam(slug: string, userId: string): Promise<void> {
    const movedOpportunity = await this.moveOwnTeamRow(
      slug,
      userId,
      VolunteerTeamStatus.Accepted,
      VolunteerTeamStatus.Declined,
    );
    if (movedOpportunity) {
      await this.notifyPosterOfTeamAnswer(
        movedOpportunity,
        userId,
        NotificationType.VolunteerTeamLeft,
      );
    }
  }

  /** Moves the caller's own team row. Returns the opportunity only when a
   *  row actually moved, so a repeat call or an unknown slug notifies no one
   *  and the route's answer stays the same either way. */
  private async moveOwnTeamRow(
    slug: string,
    userId: string,
    fromStatus: VolunteerTeamStatus,
    toStatus: VolunteerTeamStatus,
  ): Promise<VolunteerOpportunity | null> {
    const opportunity = await this.opportunities.findOne({ where: { slug } });
    if (!opportunity) return null;
    const moved = await this.team.update(
      { opportunityId: opportunity.id, userId, status: fromStatus },
      { status: toStatus },
    );
    return (moved.affected ?? 0) > 0 ? opportunity : null;
  }

  /**
   * ENG-740. Tells the poster that someone they named on the team accepted,
   * declined or left, the way lineup answers reach an organizer. The invitee
   * rides as the actor, so a block or mute on either side suppresses it
   * inside `NotificationsService.create`, and the invitee's answer never
   * changes. Best-effort after the write: a failed notification never fails
   * the answer.
   */
  private async notifyPosterOfTeamAnswer(
    opportunity: VolunteerOpportunity,
    inviteeId: string,
    type:
      | NotificationType.VolunteerTeamAccepted
      | NotificationType.VolunteerTeamDeclined
      | NotificationType.VolunteerTeamLeft,
  ): Promise<void> {
    if (!opportunity.posterId || opportunity.posterId === inviteeId) return;
    try {
      await this.notifications.create(
        opportunity.posterId,
        type,
        {
          source: 'volunteering',
          opportunitySlug: opportunity.slug,
          opportunityRole: opportunity.role,
        },
        inviteeId,
      );
    } catch (error) {
      reportBackgroundError(this.logger, 'volunteer-team-answer-notice', error);
    }
  }

  async listSignups(
    slug: string,
    viewerId: string,
  ): Promise<VolunteerSignupDTO[]> {
    const opportunity = await this.loadOr404(slug);
    // Attribution visibility first: a viewer who may not see the private
    // community the opportunity names gets the same 404 as an unknown slug.
    // Posters and community organisers are on the roster, so they pass.
    await this.assertAttributedCommunityVisible(opportunity, viewerId);
    await this.assertCanManageApplicants(
      opportunity,
      viewerId,
      'view signups for',
    );

    // Bounded: a popular posting can carry thousands of signups, each with a
    // full `answers` jsonb blob, and this had no `take` at all.
    const rows = await this.signups.find({
      where: { opportunityId: opportunity.id },
      order: { createdAt: 'DESC' },
      take: DEFAULT_LIST_LIMIT,
    });
    if (!rows.length) return [];

    // SEC-113. An applicant in a block with the poster, either direction,
    // drops out of the roster, so their name and note never reach the person
    // who blocked them (or whom they blocked). A community organiser reading
    // the roster gets their own blocks applied too. One batched lookup per
    // reviewer, never a query per row.
    const applicantIds = rows.map((row) => row.userId);
    const reviewerIds = [
      ...new Set(
        [opportunity.posterId, viewerId].filter(
          (reviewerId): reviewerId is string => !!reviewerId,
        ),
      ),
    ];
    const blockedSets = await Promise.all(
      reviewerIds.map((reviewerId) =>
        this.blockFilter.blockedUserIds(reviewerId, applicantIds),
      ),
    );
    const visibleRows = rows.filter(
      (row) => !blockedSets.some((blockedIds) => blockedIds.has(row.userId)),
    );
    if (!visibleRows.length) return [];

    const refs = await new MemberLookup(this.profiles).byUserIds(
      visibleRows.map((row) => row.userId),
    );
    return visibleRows.map((row) =>
      toVolunteerSignup(row, refs.get(row.userId) ?? null),
    );
  }

  // Mirrors `CommunitiesService.triageJoinRequest`'s atomic conditional-claim
  // UPDATE: the pre-check above is a fast-path, but only the guarded
  // `status = 'pending'` WHERE clause actually closes the race between two
  // concurrent decisions (or a double-decide) on the same signup.
  async decideSignup(
    slug: string,
    signupId: string,
    deciderId: string,
    status: SignupStatus.Accepted | SignupStatus.Declined,
  ): Promise<VolunteerSignupDTO> {
    const opportunity = await this.loadOr404(slug);
    // Attribution visibility first: a viewer who may not see the private
    // community the opportunity names gets the same 404 as an unknown slug.
    // Posters and community organisers are on the roster, so they pass.
    await this.assertAttributedCommunityVisible(opportunity, deciderId);
    await this.assertCanManageApplicants(
      opportunity,
      deciderId,
      'decide on applicants for',
    );

    const signup = await this.signups.findOne({
      where: { id: signupId, opportunityId: opportunity.id },
    });
    if (!signup) {
      throw new NotFoundException('Signup not found');
    }
    if (signup.status !== SignupStatus.Pending) {
      throw new ConflictException('This application was already decided');
    }

    const decidedAt = new Date();
    // ENG-703. An accept counts the accepted signups against `spotsTotal`
    // under a `pessimistic_write` lock on the opportunity row, the same lock
    // `signup()` takes, so two concurrent accepts for the last spot serialise
    // and the second one sees the first. A decline never fills a spot and
    // skips the lock.
    await this.dataSource.transaction(async (manager) => {
      const signupRepo = manager.getRepository(VolunteerSignup);
      if (status === SignupStatus.Accepted) {
        const lockedOpportunity = await manager.findOne(VolunteerOpportunity, {
          where: { id: opportunity.id },
          lock: { mode: 'pessimistic_write' },
        });
        if (!lockedOpportunity) {
          throw new NotFoundException('Opportunity not found');
        }
        const acceptedCount = await signupRepo.count({
          where: {
            opportunityId: opportunity.id,
            status: SignupStatus.Accepted,
          },
        });
        if (acceptedCount >= lockedOpportunity.spotsTotal) {
          throw new ConflictException({
            message: 'This opportunity is at capacity',
            code: OPPORTUNITY_FULL_CODE,
          });
        }
      }
      const claim = await signupRepo
        .createQueryBuilder()
        .update(VolunteerSignup)
        .set({ status, decidedAt })
        .where('id = :id AND status = :pending', {
          id: signup.id,
          pending: SignupStatus.Pending,
        })
        .execute();
      if (claim.affected === 0) {
        throw new ConflictException('This application was already decided');
      }
    });
    signup.status = status;
    signup.decidedAt = decidedAt;

    // ENG-757: the decision has committed, so an applicant who erased their
    // profile comes back as a null member (the same fallback the applicants
    // list uses) and the reviewer sees the saved decision.
    const member = await this.memberRefOrNullFor(signup.userId);

    try {
      await this.notifications.create(
        signup.userId,
        NotificationType.VolunteerApplicationDecided,
        { source: 'volunteering', opportunitySlug: slug, status },
      );
    } catch {
      // Intentionally ignored — the decision already committed.
    }

    return toVolunteerSignup(signup, member);
  }

  /**
   * THE COMPLETION STEP (SUS-05). The poster (or a community organiser
   * standing in for them) attests that an accepted volunteer turned up, and
   * for how long.
   *
   * Four properties, each of them load-bearing:
   *
   *   1. **Only an accepted signup can be completed.** A pending application
   *      is not a session and a declined one never happened. Enforced in the
   *      claiming UPDATE's WHERE clause, not only in the pre-check.
   *   2. **Only the review tier may confirm.** `assertCanManageApplicants` is
   *      the same authority that accepted the applicant in the first place:
   *      the poster, or an owner/co-owner/mod of the community the
   *      opportunity is attributed to. Hours are therefore attested by
   *      someone other than the person who earns recognition for them.
   *   3. **Idempotent.** `AND completed_at IS NULL` in the guarded UPDATE is
   *      what makes it so, exactly as `decideSignup`'s `AND status =
   *      'pending'` closes its own double-decide race. A second confirmation
   *      affects zero rows, 409s, and emits nothing, so nothing downstream
   *      double-counts.
   *   4. **Bounded hours.** Rejected above `MAX_SESSION_HOURS` here as well as
   *      by `CompleteSignupDto` and by the CHECK constraint, so a caller that
   *      skips the request pipe still cannot write a number a funder would be
   *      shown.
   *
   * A no-show (`attended: false`) is recorded with zero hours rather than
   * refused: it closes the signup, stops the poster being asked again, and
   * keeps the platform total honest.
   *
   * NO NOTIFICATION IS SENT TO THE VOLUNTEER. There is no notification type
   * for this and this task did not add one, so no copy anywhere may claim the
   * member will hear about it. What they do get is real: the confirmed
   * session and its hours appear on `GET /volunteering/me/contribution`, and
   * the recognition recompute this emit triggers can raise their level or
   * grant a badge, both of which notify through their own existing channels.
   */
  async confirmCompletion(
    slug: string,
    signupId: string,
    confirmerId: string,
    input: CompleteSignupInput,
  ): Promise<VolunteerSignupDTO> {
    const opportunity = await this.loadOr404(slug);
    // Attribution visibility first: a viewer who may not see the private
    // community the opportunity names gets the same 404 as an unknown slug.
    // Posters and community organisers are on the roster, so they pass.
    await this.assertAttributedCommunityVisible(opportunity, confirmerId);
    await this.assertCanManageApplicants(
      opportunity,
      confirmerId,
      'confirm volunteer sessions for',
    );

    if (
      !Number.isFinite(input.hours) ||
      input.hours < 0 ||
      input.hours > MAX_SESSION_HOURS
    ) {
      throw new BadRequestException(
        `Hours must be between 0 and ${MAX_SESSION_HOURS}`,
      );
    }
    // A no-show contributed no hours, whatever was typed in the box.
    const hours = input.attended ? Math.round(input.hours * 100) / 100 : 0;

    const signup = await this.signups.findOne({
      where: { id: signupId, opportunityId: opportunity.id },
    });
    if (!signup) {
      throw new NotFoundException('Signup not found');
    }
    // NOBODY ATTESTS THEIR OWN HOURS. `signup()` already blocks applying to
    // your own posting, but a community organiser can apply to an opportunity
    // a co-organiser posted for that community and would otherwise pass
    // `assertCanManageApplicants` on their own row. The whole value of the
    // hours total is that someone else stood behind the number.
    if (signup.userId === confirmerId) {
      throw new ForbiddenException(
        'Someone else has to confirm your own volunteer session',
      );
    }
    if (signup.status !== SignupStatus.Accepted) {
      throw new ConflictException(
        'Only an accepted application can be confirmed as a session',
      );
    }
    if (signup.completedAt !== null) {
      throw new ConflictException('This session was already confirmed');
    }

    const completedAt = new Date();
    const claim = await this.signups
      .createQueryBuilder()
      .update(VolunteerSignup)
      .set({
        attended: input.attended,
        hoursContributed: hours,
        completedAt,
        completedById: confirmerId,
      })
      .where('id = :id AND status = :accepted AND completed_at IS NULL', {
        id: signup.id,
        accepted: SignupStatus.Accepted,
      })
      .execute();
    if (claim.affected === 0) {
      throw new ConflictException('This session was already confirmed');
    }

    signup.attended = input.attended;
    signup.hoursContributed = hours;
    signup.completedAt = completedAt;
    signup.completedById = confirmerId;

    // After the write lands (an emit before it could announce a row that never
    // committed). Fire-and-forget: `RecognitionListener` routes its recompute
    // through `safeRecompute`, so a recognition failure can never break this
    // flow, and nothing here waits on it either.
    this.eventEmitter.emit(VOLUNTEER_SESSION_COMPLETED, {
      signupId: signup.id,
      opportunityId: opportunity.id,
      opportunitySlug: opportunity.slug,
      volunteerId: signup.userId,
      confirmedById: confirmerId,
      attended: input.attended,
      hoursContributed: hours,
      completedAt: completedAt.toISOString(),
    } satisfies VolunteerSessionCompletedEvent);

    // ENG-757: committed above, so an erased volunteer reads as a null member.
    const member = await this.memberRefOrNullFor(signup.userId);
    return toVolunteerSignup(signup, member);
  }

  /**
   * What the signed-in member has actually contributed, as confirmed by
   * someone else. The only per-member volunteering read that exists, and it
   * only ever answers about the caller themselves.
   *
   * `attended = true` only: a recorded no-show is not a contribution and is
   * not reflected back at the member. `awaitingConfirmationCount` is the
   * accepted signups nobody has confirmed yet, which is what stops the
   * surface reading as "you have done nothing" while a poster is simply
   * behind on their desk.
   */
  async myContribution(userId: string): Promise<MyVolunteerContributionDTO> {
    const [totals, awaitingConfirmationCount] = await Promise.all([
      this.signups
        .createQueryBuilder('signup')
        .select('COUNT(*)', 'sessionCount')
        .addSelect('COALESCE(SUM(signup.hours_contributed), 0)', 'hours')
        .addSelect('MAX(signup.completed_at)', 'lastCompletedAt')
        .where('signup.user_id = :userId', { userId })
        .andWhere('signup.completed_at IS NOT NULL')
        .andWhere('signup.attended = true')
        .getRawOne<{
          sessionCount: string;
          hours: string;
          lastCompletedAt: Date | null;
        }>(),
      this.signups.count({
        where: {
          userId,
          status: SignupStatus.Accepted,
          completedAt: IsNull(),
        },
      }),
    ]);

    return {
      sessionCount: Number(totals?.sessionCount ?? 0),
      hoursContributed: Number(totals?.hours ?? 0),
      lastCompletedAt: totals?.lastCompletedAt
        ? new Date(totals.lastCompletedAt).toISOString()
        : null,
      awaitingConfirmationCount,
    };
  }

  /**
   * THE FUNDER ANSWER: confirmed volunteer hours over a period, platform-wide
   * and split per opportunity and per community.
   *
   * No endpoint calls this yet by design. It is the read an admin oversight
   * console sits on, written now so the console has something real to call
   * rather than inventing a second definition of "a volunteer hour" that
   * would drift from the one recognition rewards. Whoever exposes it must put
   * it behind an `Admin*Controller` with `@Roles(UserRole.Moderator,
   * UserRole.Admin)`.
   *
   * Scope discipline, deliberately: every number here is an aggregate
   * operational count. Sessions, hours and a DISTINCT count of how many
   * people contributed. There is no per-member row, no ranking and no
   * timeline, because "which member volunteered how much" is not an
   * operational count and nobody has asked for it.
   *
   * Only `attended = true` rows count, so a recorded no-show never inflates a
   * number a partner is shown.
   */
  async volunteerHoursTotals(
    query: VolunteerHoursQuery = {},
  ): Promise<VolunteerHoursTotalsDTO> {
    const applyWindow = <T extends SelectQueryBuilder<VolunteerSignup>>(
      qb: T,
    ): T => {
      qb.where('signup.completed_at IS NOT NULL').andWhere(
        'signup.attended = true',
      );
      if (query.from)
        qb.andWhere('signup.completed_at >= :from', {
          from: query.from,
        });
      if (query.to) qb.andWhere('signup.completed_at < :to', { to: query.to });
      if (query.communityId) {
        qb.andWhere('opportunity.community_id = :communityId', {
          communityId: query.communityId,
        });
      }
      return qb;
    };

    const base = () =>
      applyWindow(
        this.signups
          .createQueryBuilder('signup')
          .innerJoin(
            VolunteerOpportunity,
            'opportunity',
            'opportunity.id = signup.opportunity_id',
          ),
      );

    const [totals, byOpportunityRows, byCommunityRows] = await Promise.all([
      base()
        .select('COUNT(*)', 'sessionCount')
        .addSelect('COALESCE(SUM(signup.hours_contributed), 0)', 'hours')
        .addSelect('COUNT(DISTINCT signup.user_id)', 'volunteerCount')
        .getRawOne<{
          sessionCount: string;
          hours: string;
          volunteerCount: string;
        }>(),
      // `.limit()` rather than `.take()`: this is a grouped raw query, where
      // `.take()`'s entity-aware pagination does not apply (the house rule
      // about joined ORDER BY, for the same underlying reason).
      base()
        .select('opportunity.slug', 'opportunitySlug')
        .addSelect('opportunity.role', 'role')
        .addSelect('opportunity.org', 'org')
        .addSelect('COUNT(*)', 'sessionCount')
        .addSelect('COALESCE(SUM(signup.hours_contributed), 0)', 'hours')
        .groupBy('opportunity.slug')
        .addGroupBy('opportunity.role')
        .addGroupBy('opportunity.org')
        .orderBy('COALESCE(SUM(signup.hours_contributed), 0)', 'DESC')
        .limit(HOURS_BREAKDOWN_LIMIT)
        .getRawMany<{
          opportunitySlug: string;
          role: string;
          org: string;
          sessionCount: string;
          hours: string;
        }>(),
      // Opportunities with no community attribution are dropped rather than
      // bucketed under a fake "none" community; the platform total above
      // already covers them.
      base()
        .andWhere('opportunity.community_id IS NOT NULL')
        .select('opportunity.community_id', 'communityId')
        .addSelect('COUNT(*)', 'sessionCount')
        .addSelect('COALESCE(SUM(signup.hours_contributed), 0)', 'hours')
        .groupBy('opportunity.community_id')
        .orderBy('COALESCE(SUM(signup.hours_contributed), 0)', 'DESC')
        .limit(HOURS_BREAKDOWN_LIMIT)
        .getRawMany<{
          communityId: string;
          sessionCount: string;
          hours: string;
        }>(),
    ]);

    const byOpportunity: VolunteerHoursByOpportunityDTO[] =
      byOpportunityRows.map((row) => ({
        opportunitySlug: row.opportunitySlug,
        role: row.role,
        org: row.org,
        sessionCount: Number(row.sessionCount),
        hoursContributed: Number(row.hours),
      }));

    const byCommunity: VolunteerHoursByCommunityDTO[] = byCommunityRows.map(
      (row) => ({
        communityId: row.communityId,
        sessionCount: Number(row.sessionCount),
        hoursContributed: Number(row.hours),
      }),
    );

    return {
      from: query.from ? query.from.toISOString() : null,
      to: query.to ? query.to.toISOString() : null,
      sessionCount: Number(totals?.sessionCount ?? 0),
      hoursContributed: Number(totals?.hours ?? 0),
      volunteerCount: Number(totals?.volunteerCount ?? 0),
      byOpportunity,
      byCommunity,
    };
  }

  /**
   * The viewer's manage-applicants desk: everything they posted themselves,
   * PLUS everything attributed to a community they own or moderate. The
   * community tier mirrors how the attribution got there in the first place
   * (`resolveCommunityId` only accepts an owner/mod), so a community's
   * standing roster can review its own applicants without the original
   * poster becoming a single point of failure. Editing and closing stay
   * poster-only.
   */
  async listMine(userId: string): Promise<MyOpportunitySummary[]> {
    const managedCommunityIds =
      await this.communityMembership.ownerOrModCommunityIdsForUser(userId);
    // `In([])` is not a safe empty-set predicate, so the community branch is
    // only added when the viewer actually has standing somewhere.
    const where: FindOptionsWhere<VolunteerOpportunity>[] = [
      { posterId: userId },
      ...(managedCommunityIds.length
        ? [{ communityId: In(managedCommunityIds) }]
        : []),
    ];
    const rows = await this.opportunities.find({
      where,
      order: { createdAt: 'DESC' },
      take: DEFAULT_LIST_LIMIT,
    });
    if (!rows.length) return [];

    const counts = await this.signups
      .createQueryBuilder('s')
      .select('s.opportunity_id', 'opportunityId')
      .addSelect('s.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .where('s.opportunity_id IN (:...ids)', { ids: rows.map((o) => o.id) })
      .groupBy('s.opportunity_id')
      .addGroupBy('s.status')
      .getRawMany<{
        opportunityId: string;
        status: SignupStatus;
        count: string;
      }>();

    const pendingByOpp = new Map<string, number>();
    const acceptedByOpp = new Map<string, number>();
    for (const row of counts) {
      const n = Number(row.count);
      if (row.status === SignupStatus.Pending)
        pendingByOpp.set(row.opportunityId, n);
      if (row.status === SignupStatus.Accepted)
        acceptedByOpp.set(row.opportunityId, n);
    }

    return rows.map((o) =>
      toMyOpportunitySummary(
        o,
        pendingByOpp.get(o.id) ?? 0,
        acceptedByOpp.get(o.id) ?? 0,
      ),
    );
  }

  /**
   * `GET /communities/:slug/pulse`'s opportunities lane: a community's own
   * still-open opportunities (status `open` AND not yet at capacity),
   * newest-first. "Open" alone isn't enough: a filled-but-not-yet-closed
   * opportunity (the poster hasn't called `close()`) shouldn't read as
   * something a member can still sign up for, so the capacity check is
   * folded into the query itself (a correlated `COUNT(*)` of accepted
   * `volunteer_signups` held under `spots_total`, filtered in-query beside
   * the `excludeModeratedOpportunities` takedown gate), so every row that
   * comes back is already one a member can join. The predicates live in
   * `openByCommunityQuery`, shared with `pageOpenByCommunity`, and card
   * shaping goes through `toCards`, the same batched lookups `list()` uses.
   */
  async listOpenByCommunity(
    communityId: string,
    limit = 5,
  ): Promise<OpportunityCardDTO[]> {
    const rows = await this.openByCommunityQuery(communityId)
      .take(limit)
      .getMany();
    return this.toCards(rows);
  }

  /**
   * `GET /communities/:slug/volunteering`, the community Volunteering tab: the
   * newest `limit` open opportunities with the same predicates as
   * `listOpenByCommunity`, plus the `total` that match, so the tab can show
   * its count badge and say when it lists only the newest. The caller
   * (`CommunityPublicService`) gates the community's visibility first, so the
   * cards keep their community ref.
   */
  async pageOpenByCommunity(
    communityId: string,
    limit = COMMUNITY_OPPORTUNITIES_LIMIT,
  ): Promise<{ items: OpportunityCardDTO[]; total: number }> {
    const [rows, total] = await this.openByCommunityQuery(communityId)
      .take(limit)
      .getManyAndCount();
    return { items: await this.toCards(rows), total };
  }

  // --- internals ---

  /** A community's open opportunities (status `open`, under capacity and
   *  clear of takedowns), newest first with the id as a stable tie-break.
   *  Shared by `listOpenByCommunity` and `pageOpenByCommunity`, which each add
   *  their own `take` and terminal call. */
  private openByCommunityQuery(
    communityId: string,
  ): SelectQueryBuilder<VolunteerOpportunity> {
    const qb = this.opportunities
      .createQueryBuilder('o')
      .where('o.community_id = :communityId', { communityId })
      .andWhere('o.status = :status', { status: OpportunityStatus.Open })
      .andWhere(
        `(SELECT COUNT(*) FROM "volunteer_signups" "s" WHERE "s"."opportunity_id" = "o"."id" AND "s"."status" = 'accepted') < "o"."spots_total"`,
      )
      .orderBy('o.created_at', 'DESC')
      .addOrderBy('o.id', 'DESC');
    this.excludeModeratedOpportunities(qb);
    return qb;
  }

  /** Shapes a page of opportunity rows into cards with one batched query each
   *  for spots filled, partner refs and community refs. An empty page makes no
   *  query at all. */
  private async toCards(
    rows: VolunteerOpportunity[],
  ): Promise<OpportunityCardDTO[]> {
    if (!rows.length) return [];
    const [filledById, partnerRefs, communityRefs] = await Promise.all([
      this.spotsFilledForMany(rows.map((row) => row.id)),
      this.partnerRefsForMany(rows.map((row) => row.partnerId)),
      this.communityRefsForMany(rows.map((row) => row.communityId)),
    ]);
    return rows.map((row) =>
      toOpportunityCard(
        row,
        row.partnerId ? (partnerRefs.get(row.partnerId) ?? null) : null,
        row.communityId ? (communityRefs.get(row.communityId) ?? null) : null,
        filledById.get(row.id) ?? 0,
      ),
    );
  }

  /**
   * 404s an opportunity attributed to a `private` community for a viewer who
   * may not know that community exists: the same "Opportunity not found" a
   * takedown and an unknown slug get, so the attribution is not confirmable.
   * Passes platform staff (when `viewerRole` is given), the poster, and anyone
   * on the community's roster, through the shared
   * `isPrivateCommunityWithheld` rule events use for the communities they
   * name. An unattributed opportunity and a staff viewer cost no query, and
   * the roster lookup runs only for a private attribution.
   */
  private async assertAttributedCommunityVisible(
    opportunity: VolunteerOpportunity,
    viewerId: string | null,
    viewerRole?: string,
  ): Promise<void> {
    const communityId = opportunity.communityId;
    if (!communityId || isStaffRole(viewerRole)) return;
    const isPoster = viewerId !== null && opportunity.posterId === viewerId;
    if (isPoster) return;
    const tierRefs = await this.communityMembership.tierRefsByIds([
      communityId,
    ]);
    const tierRef = tierRefs.get(communityId);
    if (!tierRef || tierRef.accessTier !== AccessTier.Private) return;
    const isOnRoster =
      viewerId !== null &&
      (await this.communityMembership.isMember(communityId, viewerId));
    if (
      isPrivateCommunityWithheld({
        accessTier: tierRef.accessTier,
        isOrganizer: isPoster,
        isOnRoster,
      })
    ) {
      throw new NotFoundException('Opportunity not found');
    }
  }

  private async loadOr404(slug: string): Promise<VolunteerOpportunity> {
    const opportunity = await this.opportunities.findOne({ where: { slug } });
    if (!opportunity) {
      throw new NotFoundException('Opportunity not found');
    }
    return opportunity;
  }

  // Resolves a single userId to a MemberRef for an actor who just
  // created/owns a row (a miss here would mean a data-integrity bug — an
  // authenticated member without a profile — not a legitimate empty state).
  // Mirrors `CompaniesService.memberRefFor`/`JobsService.memberRefFor`.
  private async memberRefFor(userId: string): Promise<MemberRef> {
    const refs = await new MemberLookup(this.profiles).byUserIds([userId]);
    const ref = refs.get(userId);
    if (!ref) {
      throw new NotFoundException('Member profile not found');
    }
    return ref;
  }

  // ENG-757: the reply ref for a row written about SOMEONE ELSE (an
  // applicant or volunteer) after the write committed. That member may have
  // erased their profile since, so a miss is a null member, matching
  // `listSignups`' `refs.get(row.userId) ?? null`, and the committed write
  // still answers with success.
  private async memberRefOrNullFor(userId: string): Promise<MemberRef | null> {
    const refs = await new MemberLookup(this.profiles).byUserIds([userId]);
    return refs.get(userId) ?? null;
  }

  /**
   * SEC-112. The members a poster's team slugs may invite, in the poster's
   * order with repeats and the poster dropped. An unknown slug, a suspended,
   * deactivated or erased member (`userIdsForSlugs` joins active users only)
   * and a member in a block with the poster in either direction are all
   * SKIPPED SILENTLY, with no error: the create or update answers the same way
   * whichever of the three it was, so neither a block nor an account's state
   * becomes confirmable. The poster only ever sees members who accepted,
   * plus their own pending invites, so a skipped slug just never shows up.
   */
  private async resolveInvitableTeamUserIds(
    profilesRepo: Repository<Profile>,
    slugs: string[],
    posterId: string,
  ): Promise<string[]> {
    if (!slugs.length) return [];
    const idBySlug = await new MemberLookup(profilesRepo).userIdsForSlugs([
      ...new Set(slugs),
    ]);
    const candidateIds = [
      ...new Set(
        slugs
          .map((slug) => idBySlug.get(slug))
          .filter((userId): userId is string => !!userId),
      ),
    ].filter((userId) => userId !== posterId);
    if (!candidateIds.length) return [];
    const blockedIds = await this.blockFilter.blockedUserIds(
      posterId,
      candidateIds,
    );
    return candidateIds.filter((userId) => !blockedIds.has(userId));
  }

  /**
   * SEC-112. Writes a pending (`invited`) team row for every invitable member
   * who holds no row on this opportunity yet, and returns the ones actually
   * written, so only they are notified. Idempotent per member: an existing
   * row of any status is left alone (the insert is `ON CONFLICT DO NOTHING`
   * on `UQ_volunteer_opportunity_team`), so an invite is never repeated and a
   * member who declined or left is never asked again. Invited and accepted
   * rows together stay within `MAX_TEAM_MEMBERS`.
   */
  private async inviteTeamMembers(
    manager: EntityManager,
    opportunityId: string,
    posterId: string,
    slugs: string[],
  ): Promise<string[]> {
    const invitableIds = await this.resolveInvitableTeamUserIds(
      manager.getRepository(Profile),
      slugs,
      posterId,
    );
    if (!invitableIds.length) return [];

    const teamRepo = manager.getRepository(VolunteerOpportunityTeam);
    const existingRows = await teamRepo.find({
      where: { opportunityId },
      select: { userId: true, status: true },
    });
    const existingUserIds = new Set(existingRows.map((row) => row.userId));
    const newUserIds = invitableIds.filter(
      (userId) => !existingUserIds.has(userId),
    );
    if (!newUserIds.length) return [];
    const seatedCount = existingRows.filter(
      (row) => row.status !== VolunteerTeamStatus.Declined,
    ).length;
    if (seatedCount + newUserIds.length > MAX_TEAM_MEMBERS) {
      throw new BadRequestException({
        message: `A team can hold at most ${MAX_TEAM_MEMBERS} members`,
        code: TEAM_FULL_CODE,
      });
    }

    const insertResult = await teamRepo
      .createQueryBuilder()
      .insert()
      .into(VolunteerOpportunityTeam)
      .values(
        newUserIds.map((userId) => ({
          opportunityId,
          userId,
          status: VolunteerTeamStatus.Invited,
        })),
      )
      .orIgnore()
      .returning('"user_id"')
      .execute();
    const insertedRows =
      (insertResult.raw as { user_id: string }[] | undefined) ?? [];
    return insertedRows.map((row) => row.user_id);
  }

  /**
   * SEC-112. One bell row per new invitee, the way a co-host invite notifies:
   * the poster rides as the actor, so a block or mute on either side still
   * suppresses it inside `NotificationsService.create`. Best-effort and after
   * the commit: a failed notification never fails the save.
   */
  private async notifyTeamInvitees(
    opportunity: VolunteerOpportunity,
    posterId: string,
    inviteeIds: string[],
  ): Promise<void> {
    for (const inviteeId of inviteeIds) {
      try {
        await this.notifications.create(
          inviteeId,
          NotificationType.VolunteerTeamInvite,
          {
            source: 'volunteering',
            opportunitySlug: opportunity.slug,
            opportunityRole: opportunity.role,
          },
          posterId,
        );
      } catch {
        // Intentionally ignored: the invite already committed.
      }
    }
  }

  /**
   * Drops the opportunities `assertAttributedCommunityVisible` would 404 for
   * this member: those attributed to a private community they are not on the
   * roster of. One tier lookup for the whole set, and a roster check only per
   * private community.
   */
  private async withoutWithheldAttributions(
    opportunities: VolunteerOpportunity[],
    userId: string,
  ): Promise<VolunteerOpportunity[]> {
    const communityIds = [
      ...new Set(
        opportunities
          .filter((opportunity) => opportunity.posterId !== userId)
          .map((opportunity) => opportunity.communityId)
          .filter((communityId): communityId is string => !!communityId),
      ),
    ];
    if (!communityIds.length) return opportunities;
    const tierRefs = await this.communityMembership.tierRefsByIds(communityIds);
    const privateCommunityIds = communityIds.filter(
      (communityId) =>
        tierRefs.get(communityId)?.accessTier === AccessTier.Private,
    );
    const withheldCommunityIds = new Set<string>();
    for (const communityId of privateCommunityIds) {
      const isOnRoster = await this.communityMembership.isMember(
        communityId,
        userId,
      );
      if (
        isPrivateCommunityWithheld({
          accessTier: AccessTier.Private,
          isOrganizer: false,
          isOnRoster,
        })
      ) {
        withheldCommunityIds.add(communityId);
      }
    }
    return opportunities.filter(
      (opportunity) =>
        opportunity.posterId === userId ||
        !opportunity.communityId ||
        !withheldCommunityIds.has(opportunity.communityId),
    );
  }

  /**
   * `viewerId` is NULL for an anonymous reader of the public detail page. Both
   * caller-specific flags then resolve to false WITHOUT a query: the signup
   * lookup is skipped rather than run with an undefined `userId`, which
   * TypeORM would drop from the WHERE clause and turn into "did anyone at all
   * sign up?", and `isPoster` compares against a null that no `posterId` can
   * equal.
   */
  private async buildDetail(
    opportunity: VolunteerOpportunity,
    viewerId: string | null,
  ): Promise<OpportunityDetailDTO> {
    const [
      spotsFilled,
      members,
      mySignup,
      partnerRefs,
      communityRefs,
      canReviewApplicants,
    ] = await Promise.all([
      this.spotsFilledFor(opportunity.id),
      this.visibleMembersFor(opportunity, viewerId),
      viewerId === null
        ? false
        : this.signups.exists({
            where: {
              opportunityId: opportunity.id,
              userId: viewerId,
              status: In([SignupStatus.Pending, SignupStatus.Accepted]),
            },
          }),
      this.partnerRefsForMany([opportunity.partnerId]),
      this.communityRefsForMany([opportunity.communityId]),
      // Same resolution the roster and accept/decline routes guard on, so the
      // sidebar is never offered a control the server would refuse. Costs no
      // extra query for the two common cases: the poster short-circuits, and
      // so does an opportunity with no community attribution.
      this.canManageApplicants(opportunity, viewerId),
    ]);

    const partner = opportunity.partnerId
      ? (partnerRefs.get(opportunity.partnerId) ?? null)
      : null;
    const community = opportunity.communityId
      ? (communityRefs.get(opportunity.communityId) ?? null)
      : null;

    return toOpportunityDetail(
      opportunity,
      partner,
      community,
      spotsFilled,
      members.team,
      members.hasTeam,
      members.poster,
      canReviewApplicants,
      // Edit and close stay poster-only, exactly as `update()`/`close()`
      // guard them. `viewerId !== null` is load-bearing: `posterId` is
      // nullable (an erased poster leaves the column null), so a bare
      // equality would hand an anonymous reader the edit entry point on
      // every orphaned opportunity.
      viewerId !== null && opportunity.posterId === viewerId,
      mySignup,
      members.pendingTeam,
      members.myTeamStatus,
    );
  }

  /**
   * ENG-474. The poster and the "Who's already in" team, as the detail may
   * name them to this viewer. The read is public and indexed, so three rules
   * sit on top of the plain profile lookup:
   *
   *  - An anonymous reader is named nobody: `team` comes back empty and
   *    `poster` null, without a member query. This is the closed list the community
   *    public teaser serves (`PublicCommunityResponse`: no member names, slugs
   *    or avatars on the anonymous variant), and the page needs neither field
   *    signed out, since contacting the poster is a member action.
   *  - Only ACTIVE accounts are named. Suspended (banned), deactivated and
   *    erasure-grace accounts drop out through the same `u.status = active`
   *    join `MemberLookup.userIdsForSlugs` uses, and an erased member has no
   *    profile left to join.
   *  - A member in a block with the viewer, in either direction, drops out
   *    through `BlockFilterService.blockedUserIds`, which never reports the
   *    viewer as blocked from themselves, so a poster still sees their own
   *    name.
   *
   * One team read, then two queries for the whole set (active profiles and
   * blocks) run side by side.
   *
   * `hasTeam` reports whether the team holds any ACTIVE member, for every
   * reader, through the same `status = active` rule that names them. It names
   * nobody, and it lets the signed-out page offer its "see who's in" prompt
   * whenever there is a team to see. A teammate in a block with the viewer
   * still counts, since the flag names nobody. The anonymous branch answers
   * it with one EXISTS query joined to `users`.
   *
   * SEC-112. Only ACCEPTED team rows count toward `team` and `hasTeam`. The
   * poster also gets `pendingTeam`, the members they invited who have not
   * answered, under the same active and block rules. `myTeamStatus` is read
   * from the same team rows; a pending invite reads as null while the
   * opportunity is closed or the viewer is in a block with the poster, so the
   * page never offers an accept the server would refuse.
   */
  private async visibleMembersFor(
    opportunity: VolunteerOpportunity,
    viewerId: string | null,
  ): Promise<{
    poster: MemberRef | null;
    team: MemberRef[];
    hasTeam: boolean;
    pendingTeam: MemberRef[];
    myTeamStatus: MyTeamStatus;
  }> {
    if (viewerId === null) {
      const hasTeam = await this.team
        .createQueryBuilder('team_row')
        .innerJoin(
          User,
          'team_user',
          '"team_user"."id" = "team_row"."user_id" AND "team_user"."status" = :active',
          { active: UserStatus.Active },
        )
        .where('"team_row"."opportunity_id" = :opportunityId', {
          opportunityId: opportunity.id,
        })
        .andWhere('"team_row"."status" = :acceptedTeamStatus', {
          acceptedTeamStatus: VolunteerTeamStatus.Accepted,
        })
        .getExists();
      return {
        poster: null,
        team: [],
        hasTeam,
        pendingTeam: [],
        myTeamStatus: null,
      };
    }

    const teamRows = await this.team.find({
      where: { opportunityId: opportunity.id },
    });
    const isPosterViewing = opportunity.posterId === viewerId;
    const teamUserIds = teamRows
      .filter((row) => row.status === VolunteerTeamStatus.Accepted)
      .map((row) => row.userId);
    const pendingUserIds = isPosterViewing
      ? teamRows
          .filter((row) => row.status === VolunteerTeamStatus.Invited)
          .map((row) => row.userId)
      : [];
    const viewerTeamRow = teamRows.find((row) => row.userId === viewerId);
    const candidateIds = [
      ...new Set([
        ...(opportunity.posterId ? [opportunity.posterId] : []),
        ...teamUserIds,
        ...pendingUserIds,
      ]),
    ];
    if (!candidateIds.length) {
      return {
        poster: null,
        team: [],
        hasTeam: false,
        pendingTeam: [],
        myTeamStatus: null,
      };
    }

    const [activeProfiles, blockedIds] = await Promise.all([
      this.profiles
        .createQueryBuilder('p')
        .innerJoin('p.user', 'u', 'u.status = :active', {
          active: UserStatus.Active,
        })
        .where('p.userId IN (:...candidateIds)', { candidateIds })
        .getMany(),
      this.blockFilter.blockedUserIds(viewerId, candidateIds),
    ]);

    const activeUserIds = new Set(
      activeProfiles.map((profile) => profile.userId),
    );
    const hasTeam = teamUserIds.some((userId) => activeUserIds.has(userId));
    const refByUserId = new Map<string, MemberRef>();
    for (const profile of activeProfiles) {
      if (blockedIds.has(profile.userId)) continue;
      const ref = toMemberRef(profile);
      if (ref) refByUserId.set(profile.userId, ref);
    }
    const isPosterBlocked =
      opportunity.posterId !== null && blockedIds.has(opportunity.posterId);
    let myTeamStatus: MyTeamStatus = null;
    if (viewerTeamRow?.status === VolunteerTeamStatus.Accepted) {
      myTeamStatus = 'accepted';
    } else if (
      viewerTeamRow?.status === VolunteerTeamStatus.Invited &&
      opportunity.status === OpportunityStatus.Open &&
      !isPosterBlocked
    ) {
      myTeamStatus = 'invited';
    }
    const refsFor = (userIds: string[]): MemberRef[] =>
      userIds
        .map((userId) => refByUserId.get(userId))
        .filter((ref): ref is MemberRef => !!ref);
    return {
      poster: opportunity.posterId
        ? (refByUserId.get(opportunity.posterId) ?? null)
        : null,
      team: refsFor(teamUserIds),
      hasTeam,
      pendingTeam: refsFor(pendingUserIds),
      myTeamStatus,
    };
  }

  /**
   * Resolves a `partnerSlug` to a `partner_id`, asserting the given user
   * MAINTAINS that partner (`PartnersService.ownedIdBySlug`: an approved
   * partner they do not maintain 403s, every other miss 404s, including a
   * pending or rejected application). Linking an opportunity to an
   * organisation is speaking for it. An absent or empty slug resolves to
   * `null`, which is how the edit form clears the link.
   *
   * UNCHANGED LINK IS KEPT. When `currentPartnerId` is set and `slug` is that
   * partner's slug, the current id comes back without the ownership check.
   * The edit form re-sends the full state on every save, so a legacy link to
   * a partner the poster does not maintain (linked before this check existed,
   * or a seat staff later moved) survives an edit that leaves it alone. A
   * changed or new slug always runs the full check.
   */
  private async resolvePartnerId(
    slug: string | undefined,
    userId: string,
    currentPartnerId?: string | null,
  ): Promise<string | null> {
    if (!slug) return null;
    if (currentPartnerId) {
      const currentRefs = await this.partnersService.refsByIds([
        currentPartnerId,
      ]);
      if (currentRefs.get(currentPartnerId)?.slug === slug) {
        return currentPartnerId;
      }
    }
    return this.partnersService.ownedIdBySlug(slug, userId);
  }

  /**
   * Batches `partnerId -> {slug,name,logo}` resolution through
   * `PartnersService.refsByIds` (mirrors `spotsFilledForMany`'s "one query
   * for the whole page/id-set" shape), deduping and dropping `null`s first so
   * a page of cards with no partner links never even calls out to Partners.
   */
  private async partnerRefsForMany(
    partnerIds: (string | null)[],
  ): Promise<Map<string, PartnerRef>> {
    const ids = [...new Set(partnerIds.filter((id): id is string => !!id))];
    if (!ids.length) return new Map();
    return this.partnersService.refsByIds(ids);
  }

  /**
   * The applicant-review tier as a plain predicate: the poster, or anyone
   * with standing (owner, co-owner, mod) in the community the opportunity is
   * attributed to. The single resolution of that rule — the roster route, the
   * accept/decline decision and the detail DTO's `canReviewApplicants` all
   * come through here, so what the sidebar is shown and what the server will
   * actually allow can never drift apart. Mirrors `listMine`'s
   * "posted by me OR attributed to a community I own or moderate" set, one
   * opportunity at a time.
   *
   * An absent `userId` is answered `false` without a query: no viewer, no
   * standing.
   */
  private async canManageApplicants(
    opportunity: VolunteerOpportunity,
    userId: string | null,
  ): Promise<boolean> {
    if (!userId) return false;
    if (opportunity.posterId === userId) return true;
    if (!opportunity.communityId) return false;
    // D3: the staff of a community QueerPulse took down stop acting in its
    // name, so they stop deciding its applicants too.
    return this.communityMembership.isStaffOfStandingCommunity(
      opportunity.communityId,
      userId,
    );
  }

  /**
   * The throwing form of `canManageApplicants`, for the routes that guard a
   * write. `action` completes the 403 message ("Only the poster or a
   * community organiser can <action> this opportunity").
   */
  private async assertCanManageApplicants(
    opportunity: VolunteerOpportunity,
    userId: string,
    action: string,
  ): Promise<void> {
    if (await this.canManageApplicants(opportunity, userId)) return;
    throw new ForbiddenException(
      `Only the poster or a community organiser can ${action} this opportunity`,
    );
  }

  /**
   * Resolves a `communitySlug` to a `community_id`, asserting the given
   * user owns or moderates that community (see
   * `CommunityMembershipService.assertOwnerOrModBySlug`: unknown slug 404s,
   * non-owner/mod 403s). Attributing an opportunity to a community is
   * speaking for it, so plain membership isn't enough. Absent/empty slug
   * resolves to `null`, same "clears the link" convention as
   * `resolvePartnerId`.
   *
   * UNCHANGED LINK IS KEPT, by the same rule as `resolvePartnerId`: when
   * `currentCommunityId` is set and `slug` is that community's slug, the
   * current id comes back without the owner/mod or space checks. A poster who
   * has since lost their mod role can still save their opportunity, because
   * the edit form re-sends the community slug on every save. A changed or new
   * slug runs the owner/mod and space checks.
   */
  private async resolveCommunityId(
    slug: string | undefined,
    userId: string,
    currentCommunityId?: string | null,
  ): Promise<string | null> {
    if (!slug) return null;
    if (currentCommunityId) {
      const currentRefs = await this.communityMembership.refsByIds([
        currentCommunityId,
      ]);
      if (currentRefs.get(currentCommunityId)?.slug === slug) {
        return currentCommunityId;
      }
    }
    const communityId = await this.communityMembership.assertOwnerOrModBySlug(
      slug,
      userId,
    );
    // Volunteering is out of v1 for spaces. Parent staff pass the staff
    // check on a space through their inherited role, and the public board
    // would then show a possibly private space's name to every viewer.
    if (await this.communityMembership.isSubcommunity(communityId)) {
      throw new BadRequestException({
        message: 'Opportunities cannot be attributed to a space',
        code: SUBCOMMUNITY_FEATURE_UNAVAILABLE_CODE,
      });
    }
    return communityId;
  }

  /** Batches `communityId -> {slug,name,avatarUrl}` resolution through
   * `CommunityMembershipService.refsByIds`, mirroring
   * `partnerRefsForMany`. The raw stored avatar is resolved with
   * `toImageUrl` here, so a `CommunityRef` only ever carries a fetchable URL. */
  private async communityRefsForMany(
    communityIds: (string | null)[],
  ): Promise<Map<string, CommunityRef>> {
    const ids = [...new Set(communityIds.filter((id): id is string => !!id))];
    if (!ids.length) return new Map();
    const rawRefs = await this.communityMembership.refsByIds(ids);
    const resolvedRefs = new Map<string, CommunityRef>();
    for (const [communityId, rawRef] of rawRefs) {
      resolvedRefs.set(communityId, {
        slug: rawRef.slug,
        name: rawRef.name,
        // SEC-04: the avatar's key names its uploader; render by reference.
        avatarUrl: toImageUrlByReference(
          rawRef.avatarImageUrl,
          communityAvatarPhotoReference(communityId),
        ),
      });
    }
    return resolvedRefs;
  }

  private async spotsFilledFor(opportunityId: string): Promise<number> {
    return this.signups.count({
      where: { opportunityId, status: SignupStatus.Accepted },
    });
  }

  // Grouped pattern (mirrors `CompaniesService.reviewAggregatesForMany`): one
  // query across the whole page/id-set instead of N+1 per-row counts. Scoped
  // to ACCEPTED signups — a card's "spots filled" must never count pending
  // applications as taking a spot.
  private async spotsFilledForMany(
    opportunityIds: string[],
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>(opportunityIds.map((id) => [id, 0]));
    if (!opportunityIds.length) return result;

    const rows = await this.signups
      .createQueryBuilder('s')
      .select('s.opportunity_id', 'opportunityId')
      .addSelect('COUNT(*)', 'count')
      .where('s.opportunity_id IN (:...ids)', { ids: opportunityIds })
      .andWhere('s.status = :status', { status: SignupStatus.Accepted })
      .groupBy('s.opportunity_id')
      .getRawMany<{ opportunityId: string; count: string }>();

    for (const row of rows) {
      result.set(row.opportunityId, Number(row.count));
    }
    return result;
  }
}
