import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import {
  In,
  IsNull,
  ObjectLiteral,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { isUniqueViolation } from '../common/db-errors';
import { toVisibleAvatarUrl } from '../common/member-ref';
import { PAGE_SIZE, Paginated, normalizePage } from '../common/pagination';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile } from '../users/entities/profile.entity';
import { PERSONA_MODERATION_SUBJECT } from '../content-moderation/moderation-subject';
import { isSubprofileUnderTakedown } from './subprofile-takedown';
import { SubprofileFollower } from './entities/subprofile-follower.entity';
import { SubprofileMember } from './entities/subprofile-member.entity';
import { SubprofileMembershipService } from './subprofile-membership.service';
import { lockEngageablePersonaWithin } from './subprofile-engagement-lock';
import {
  PERSONA_CREATOR_ACTIVE_WHERE,
  isCreatorBlockConsulted,
  memberShownOnPeopleListSql,
  personaCreatorActiveSql,
  unlinkedPersonaSql,
} from './persona-creator-gates';
import {
  Subprofile,
  SubprofileStatus,
  SubprofileVisibility,
} from './entities/subprofile.entity';
import {
  FOLLOWING_CURSOR_TIMESTAMP_SQL,
  decodeFollowingCursor,
  encodeFollowingCursor,
} from './subprofile-following-cursor';
import {
  linkedPersonaCreatorShownSql,
  memberNotHiddenFromViewerSql,
  memberNotTakenDownSql,
} from './subprofile-owner-member-gates';
import { FollowerView } from './subprofile-response';
import {
  SUBPROFILE_FOLLOWED,
  SubprofileFollowedEvent,
} from './subprofile.events';

// Follower pages are capped at 50 rows, newest-first — mirrors
// `ENDORSERS_LIST_CAP`. The owner-facing list is now pageable (optional
// `page`/`limit`), but a single page never exceeds this cap.
const FOLLOWERS_LIST_CAP = 50;

// Reason codes the follow button reads to name why a follow failed. The
// message text stays as it always was; only the code is new.
export const PERSONA_SELF_FOLLOW_CODE = 'PERSONA_SELF_FOLLOW';
export const PERSONA_NOT_FOLLOWABLE_CODE = 'PERSONA_NOT_FOLLOWABLE';

/** One followed persona on a page of the viewer's following list. */
export interface FollowedPersonaEntry {
  subprofileId: string;
  /** When the viewer followed it, the list's sort key. */
  followedAt: Date;
}

/**
 * One page of the viewer's following list as ids, before the card is drawn.
 * Shaped like `FollowedPersonaPage` so the caller only swaps `entries` for
 * `items`.
 */
export interface FollowedPersonaEntryPage extends Omit<
  Paginated<FollowedPersonaEntry>,
  'items'
> {
  entries: FollowedPersonaEntry[];
  nextCursor: string | null;
}

// Owns the follow / unfollow behaviour plus the batched count/viewer-state
// derivations the persona read paths consume. Extracted from
// `SubprofilesService` (which now delegates to it) so the follower concern is
// self-contained; it injects the shared deps it needs directly rather than
// reaching back through the facade (no circular DI).
@Injectable()
export class SubprofileFollowersService {
  constructor(
    @InjectRepository(SubprofileFollower)
    private readonly followers: Repository<SubprofileFollower>,
    @InjectRepository(Subprofile)
    private readonly subprofiles: Repository<Subprofile>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    @InjectRepository(SubprofileMember)
    private readonly members: Repository<SubprofileMember>,
    private readonly blockFilter: BlockFilterService,
    private readonly eventEmitter: EventEmitter2,
    // Read-only: `resolveFollowablePersona` withholds a persona under a
    // moderator takedown, the same state every public READ path already
    // applies. `ContentModerationModule` is already imported by
    // `SubprofilesModule` for `SubprofilePublicReadService`.
    private readonly contentModeration: ContentModerationService,
    // Read-only: the self-follow guard in `follow` asks whether the follower
    // co-owns the persona, through the same `isMember` predicate every owner
    // gate uses.
    private readonly membership: SubprofileMembershipService,
  ) {}

  async follow(
    followerId: string,
    id: string,
  ): Promise<{ followerCount: number; viewerFollowing: boolean }> {
    const persona = await this.resolveFollowablePersona(followerId, id);
    // Every owner is refused: the creator (`persona.userId`) and each co-owner
    // holding a `subprofile_members` row. A co-owner following their own
    // persona would inflate its count from inside and send the creator a
    // follow bell from a fellow owner.
    if (
      persona.userId === followerId ||
      (await this.membership.isMember(followerId, persona.id))
    ) {
      throw new BadRequestException({
        code: PERSONA_SELF_FOLLOW_CODE,
        message: 'You cannot follow your own persona',
      });
    }

    // Following is a one-way, instant toggle with no note/soft-withdraw (see
    // the entity): a genuine insert emits the notification event once;
    // re-tapping an already-followed persona (or losing a race to a
    // concurrent follow for the same pair) is idempotent success, no event.
    //
    // The insert runs in a transaction that first re-reads the persona under a
    // share lock (`lockEngageablePersonaWithin`), so it cannot land after a
    // concurrent linked-to-unlinked switch has deleted every follower. A
    // unique violation aborts that transaction and is caught out here, after
    // the rollback.
    let justFollowed = false;
    try {
      await this.followers.manager.transaction(async (manager) => {
        await lockEngageablePersonaWithin(manager, persona);
        await manager.insert(SubprofileFollower, {
          subprofileId: id,
          followerId,
        });
      });
      justFollowed = true;
    } catch (err) {
      if (!isUniqueViolation(err)) {
        throw err;
      }
      // Already following — idempotent success.
    }

    // The count the follower reads back is the one the persona page prints
    // for them, so it carries the same viewer gates.
    const followerCount =
      (await this.loadFollowerCountsFor([id], followerId)).get(id) ?? 0;

    if (justFollowed) {
      this.eventEmitter.emit(SUBPROFILE_FOLLOWED, {
        subprofileId: id,
        followerId,
        ownerId: persona.userId,
      } satisfies SubprofileFollowedEvent);
    }

    return { followerCount, viewerFollowing: true };
  }

  async unfollow(
    followerId: string,
    id: string,
  ): Promise<{ followerCount: number; viewerFollowing: boolean }> {
    // No-op if there is no follow row to remove — mirrors
    // `withdrawEndorsement`: the follow control is a toggle, so unfollowing a
    // persona the viewer never followed just settles into "not following".
    await this.followers.delete({ subprofileId: id, followerId });
    const followerCount =
      (await this.loadFollowerCountsFor([id], followerId)).get(id) ?? 0;
    return { followerCount, viewerFollowing: false };
  }

  // Owner-only: lists WHO follows a persona. Following is anonymous to the
  // public (count only), so this is gated to co-owners — the viewer must hold a
  // `subprofile_members` row for this persona (mirrors `SubprofilesService`'s
  // private `isMember`); every non-owner gets a 403 and NEVER an identity. The
  // repo is injected directly rather than delegating back to
  // `SubprofilesService` to avoid a circular DI. Otherwise mirrors
  // `listEndorsers`: in-query block filtering so `LIMIT` and `count` reflect
  // only the viewer's visible rows, newest-first, capped.
  async listFollowers(
    viewerId: string,
    id: string,
    page?: number,
    limit?: number,
  ): Promise<{ count: number; followers: FollowerView[] }> {
    const membership = await this.members.findOne({
      where: { subprofileId: id, userId: viewerId },
      select: { id: true },
    });
    if (!membership) {
      throw new ForbiddenException('Not your subprofile');
    }

    // `count` stays the viewer's full visible total; the returned list is the
    // requested page. Both `page` and `limit` are clamped so a hostile/omitted
    // value can never exceed `FOLLOWERS_LIST_CAP` per page.
    const safeLimit = Math.min(
      Math.max(limit ?? FOLLOWERS_LIST_CAP, 1),
      FOLLOWERS_LIST_CAP,
    );
    const safePage = Math.max(page ?? 1, 1);

    // The gates live in `applyShownFollowerGates`, shared with the public
    // count `loadFollowerCountsFor` prints. Every one is an `EXISTS`
    // predicate, so no join reaches `skip`/`take`, and `count` drops the same
    // followers the page does.
    const qb = this.followers
      .createQueryBuilder('sf')
      .where('sf.subprofileId = :id', { id });
    this.applyShownFollowerGates(qb, viewerId, '"sf"."follower_id"');
    qb.orderBy('sf.createdAt', 'DESC');

    const count = await qb.getCount();
    const rows = await qb
      .skip((safePage - 1) * safeLimit)
      .take(safeLimit)
      .getMany();

    const followerProfiles = await this.profiles.find({
      where: { userId: In(rows.map((row) => row.followerId)) },
    });
    const profileByUserId = new Map(
      followerProfiles.map((profile) => [profile.userId, profile]),
    );
    const followers = rows.map((row) => {
      const profile = profileByUserId.get(row.followerId);
      return {
        slug: profile?.slug ?? '',
        name: `${profile?.firstName ?? ''} ${profile?.lastName ?? ''}`.trim(),
        // Honours the follower's own `photoVisible` toggle through the shared
        // gate `toMemberRef` uses, so this list agrees with feed and forum:
        // photo on -> the resolved url, photo off (or no profile row at all)
        // -> null. `FollowerView` is a narrower shape than `MemberRef`
        // (slug/name/avatar only), so it calls the gate directly rather than
        // building a whole ref. There is deliberately no owner-self exception:
        // this list is owner-only, and a member who hid their face stays
        // hidden on it.
        avatarUrl: toVisibleAvatarUrl(profile),
      };
    });
    return { count, followers };
  }

  /**
   * The other side of the follow: which personas THIS member follows, newest
   * follow first, one page at a time. Returns the page's persona ids and follow
   * times only; `SubprofilesService.listFollowedPersonas` draws each one as the
   * directory's card through `SubprofilePublicReadService.buildCardsFor`, which
   * this service cannot call (that service already depends on this one).
   *
   * Following used to be write-only. A member tapped Follow, the owner got one
   * notification, and the follower got a pill and nothing else: no list, no way
   * back to a persona they had followed weeks earlier. This is the read that
   * makes the button mean something (PRD-208).
   *
   * REPEATS THE PUBLIC-READ GATE, IN QUERY. A followed persona can be
   * unpublished, made private, owner-removed, taken down by a moderator, lose
   * its active creator, or (a linked one) belong to somebody the viewer has
   * since blocked, and a follow row survives all six. Every one of those
   * states is filtered in SQL before the page is cut, so `total` and the
   * page boundary count only rows the viewer may actually see; filtering
   * post-fetch would report a total that includes withheld personas and hand
   * back short pages. The predicates are the same six
   * `resolveFollowablePersona` applies to the WRITE path, so a persona you
   * can no longer follow is a persona you can no longer see here either.
   *
   * The takedown predicate is spelled here rather than borrowed from
   * `SubprofilePublicReadService`, whose two variants are private to that
   * service; it reads the same `content_moderation` rows through the same
   * canonical subject type (`SUBPROFILE_MODERATION_SUBJECT_TYPE`), so there is
   * one spelling of WHICH rows count even though there are two of the SQL.
   *
   * A PROJECTION OVER `subprofile_followers`. The page is chosen with
   * `offset`/`limit`, never `skip`/`take`: this query carries a join, and
   * `skip`/`take` wraps a join in a DISTINCT subquery that pages wrongly.
   * `ORDER BY created_at DESC` also takes an `id` tiebreak, or two follows saved
   * in the same instant would let a page boundary repeat one row and skip
   * another.
   *
   * TWO WAYS TO NAME A PAGE. `page` is the offset the Studio's followed-artists
   * list has always sent. `before` is a keyset cursor (`nextCursor` of the page
   * before): the rows strictly after that `(created_at, id)` position, with
   * `page` ignored. The cursor is what the Following tab pages with, because it
   * unfollows in place: each unfollow pulls every later row up by one, and an
   * offset would then skip the persona that slid across the boundary. `total`
   * stays the full gated count either way. One row past the page is fetched so
   * `nextCursor` is `null` exactly when nothing follows.
   */
  async listFollowedPersonaPage(
    viewerId: string,
    page?: number,
    before?: string,
  ): Promise<FollowedPersonaEntryPage> {
    const safePage = normalizePage(page);
    // Decoded before any query runs, so a malformed cursor is a 400 carrying
    // `FOLLOWING_CURSOR_INVALID` and never reaches Postgres as a bad cast.
    const cursorPosition =
      before !== undefined ? decodeFollowingCursor(before) : null;
    // The persona rule here is the `followedByViewer` variant of
    // `PERSONA_PUBLIC_VISIBILITY`, written in property paths; its takedown
    // arm is the persona subject with the type bound as a parameter.
    const personaNotTakenDown = PERSONA_MODERATION_SUBJECT.whereNotTakenDown(
      'sp',
      { innerAlias: 'cm', parameterName: 'subprofileSubjectType' },
    );
    const pageQuery = this.followers
      .createQueryBuilder('sf')
      .innerJoin(Subprofile, 'sp', 'sp.id = sf.subprofileId')
      .where('sf.followerId = :viewerId', { viewerId })
      .andWhere('sp.status = :publishedStatus', {
        publishedStatus: SubprofileStatus.Published,
      })
      .andWhere('sp.visibility = :openVisibility', {
        openVisibility: SubprofileVisibility.Open,
      })
      .andWhere('sp.removedAt IS NULL')
      .andWhere(personaNotTakenDown.sql, personaNotTakenDown.parameters)
      // SEC-33: a persona whose creator is not active is withheld.
      .andWhere(personaCreatorActiveSql());
    // A block with the creator withholds a LINKED persona alone: an unlinked
    // one answers every viewer alike (SEC-02).
    this.blockFilter.excludeBlocked(pageQuery, viewerId, '"sp"."user_id"', {
      unless: unlinkedPersonaSql(),
    });
    // SEC-135: so do a linked persona's creator who hid from this viewer, is
    // in a live 24h hide or is taken down, since the card names them.
    pageQuery.andWhere(linkedPersonaCreatorShownSql(':followingViewerId'), {
      followingViewerId: viewerId,
    });

    const total = await pageQuery.getCount();
    if (total === 0) {
      return {
        entries: [],
        total: 0,
        page: safePage,
        pageSize: PAGE_SIZE,
        nextCursor: null,
      };
    }

    // Added after `getCount()`, so `total` stays the whole gated list. A row
    // value comparison matches the two-column `ORDER BY` exactly, ties on
    // `created_at` included. The cursor's row itself need not exist any more:
    // an unfollowed row still names a position.
    if (cursorPosition) {
      pageQuery.andWhere(
        '("sf"."created_at", "sf"."id") < (CAST(:cursorFollowedAt AS timestamptz), CAST(:cursorFollowId AS uuid))',
        {
          cursorFollowedAt: cursorPosition.followedAt,
          cursorFollowId: cursorPosition.followId,
        },
      );
    }
    const pageRows = await pageQuery
      .select('sf.subprofileId', 'subprofileId')
      .addSelect('sf.createdAt', 'followedAt')
      .addSelect('sf.id', 'followId')
      .addSelect(FOLLOWING_CURSOR_TIMESTAMP_SQL, 'cursorFollowedAt')
      .orderBy('sf.createdAt', 'DESC')
      .addOrderBy('sf.id', 'DESC')
      .offset(cursorPosition ? 0 : (safePage - 1) * PAGE_SIZE)
      .limit(PAGE_SIZE + 1)
      .getRawMany<{
        subprofileId: string;
        followedAt: Date;
        followId: string;
        cursorFollowedAt: string;
      }>();

    const hasMoreRows = pageRows.length > PAGE_SIZE;
    const visibleRows = pageRows.slice(0, PAGE_SIZE);
    const lastRow = visibleRows[visibleRows.length - 1];
    const nextCursor =
      hasMoreRows && lastRow
        ? encodeFollowingCursor({
            followedAt: lastRow.cursorFollowedAt,
            followId: lastRow.followId,
          })
        : null;

    return {
      entries: visibleRows.map((row) => ({
        subprofileId: row.subprofileId,
        followedAt: row.followedAt,
      })),
      total,
      page: safePage,
      pageSize: PAGE_SIZE,
      nextCursor,
    };
  }

  // Batches the follower COUNT for many personas into ONE query (mirrors
  // `loadEndorsementCountsFor`) — there is no `withdrawnAt`: every row in
  // `subprofile_followers` is active, so this counts rows directly.
  //
  // SEC-162: pass `shownToViewerId` for every count a member reads. The count
  // then drops the followers `listFollowers` drops for that viewer (paused,
  // suspended, pending erasure, hidden for 24 hours, hidden from the viewer,
  // taken down, blocked either way), through the same
  // `applyShownFollowerGates`, so the owner's follower count always equals
  // their followers list and a gap between them names nobody. The anonymous
  // viewer id matches no hide or block row, so a signed-out read keeps the
  // viewer-free gates alone. Left out, the count is the raw tally.
  async loadFollowerCountsFor(
    ids: string[],
    shownToViewerId?: string,
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    if (!ids.length) return counts;
    // Grouped SQL COUNT — one row per persona out of Postgres, rather than
    // pulling every follower row into the app to tally. There is no
    // `withdrawnAt`: every `subprofile_followers` row is active. The viewer
    // gates are `EXISTS` predicates on the same query, so the batch stays ONE
    // query however many personas it covers.
    const qb = this.followers
      .createQueryBuilder('follower')
      .select('follower.subprofileId', 'subprofileId')
      .addSelect('COUNT(*)', 'count')
      .where('follower.subprofileId IN (:...ids)', { ids });
    if (shownToViewerId !== undefined) {
      this.applyShownFollowerGates(
        qb,
        shownToViewerId,
        '"follower"."follower_id"',
      );
    }
    const rows = await qb
      .groupBy('follower.subprofileId')
      .getRawMany<{ subprofileId: string; count: string }>();
    for (const row of rows) counts.set(row.subprofileId, Number(row.count));
    return counts;
  }

  /**
   * The people-list gates a follower passes to be shown to `viewerId`, on the
   * follower column `followerIdColumn` (pre-quoted, spliced into raw SQL).
   * SEC-21: a follower whose account is paused, suspended or pending
   * erasure, or who chose "Hide me for 24 hours", leaves the list as they
   * leave every other people list (`memberShownOnPeopleListSql`, shared with
   * the endorsers list). SEC-139: so does a follower who hid their profile
   * from this viewer or is under a member takedown, and a block either way
   * drops them too. Shared by `listFollowers` and `loadFollowerCountsFor`.
   * Binds `followersListViewerId` and the block filter's own parameter: call
   * it at most once per query.
   */
  private applyShownFollowerGates<Entity extends ObjectLiteral>(
    qb: SelectQueryBuilder<Entity>,
    viewerId: string,
    followerIdColumn: string,
  ): void {
    qb.andWhere(memberShownOnPeopleListSql(followerIdColumn))
      .andWhere(
        memberNotHiddenFromViewerSql(
          followerIdColumn,
          ':followersListViewerId',
        ),
        { followersListViewerId: viewerId },
      )
      .andWhere(memberNotTakenDownSql(followerIdColumn));
    this.blockFilter.excludeBlocked(qb, viewerId, followerIdColumn);
  }

  // Batches "is this viewer following this persona" for many personas into
  // ONE query — the `viewerFollowing` companion to `loadFollowerCountsFor`.
  async viewerFollowingFor(
    viewerId: string,
    ids: string[],
  ): Promise<Set<string>> {
    const set = new Set<string>();
    if (!ids.length) return set;
    const rows = await this.followers.find({
      where: { subprofileId: In(ids), followerId: viewerId },
      select: { subprofileId: true },
    });
    for (const row of rows) set.add(row.subprofileId);
    return set;
  }

  // Fetches a persona by id AND enforces it is publicly followable: published,
  // Open visibility, live (no owner removal), an active creator, free of any
  // moderator takedown, and for a linked persona not block-either-way between
  // `userId` (the follower/viewer) and the persona's creator. Mirrors the gate
  // `getByHandle` applies.
  private async resolveFollowablePersona(
    userId: string,
    id: string,
  ): Promise<Subprofile> {
    const persona = await this.subprofiles.findOne({
      // Open + published only: `network`/`private` personas are not publicly
      // endorsable/followable and 404 like any other unreachable persona,
      // matching the gate `getByHandle` / `directory` apply.
      where: {
        id,
        status: SubprofileStatus.Published,
        visibility: SubprofileVisibility.Open,
        // A removed persona is unreachable here too, exactly as it is in
        // `directory()` and `listForProfile`. Without this, anyone who loaded
        // the page before the removal kept the uuid and could go on following
        // it, firing a notification at the owner each time.
        removedAt: IsNull(),
        // SEC-33: a persona whose creator is not active is unreachable too.
        ...PERSONA_CREATOR_ACTIVE_WHERE,
      },
    });
    if (!persona) {
      throw new NotFoundException({
        code: PERSONA_NOT_FOLLOWABLE_CODE,
        message: 'Subprofile not found',
      });
    }
    // A moderator takedown withholds the persona from every public read path
    // (`dropModeratedSubprofiles` / `excludeModeratedSubprofiles`), so it has
    // to close the write path too. Same predicate, one shared spelling.
    if (await isSubprofileUnderTakedown(this.contentModeration, persona.id)) {
      throw new NotFoundException({
        code: PERSONA_NOT_FOLLOWABLE_CODE,
        message: 'Subprofile not found',
      });
    }
    // A block with the creator closes a LINKED persona alone. An unlinked
    // persona takes a follow from anyone, so a refused follow can never say
    // who runs it (SEC-02, `isCreatorBlockConsulted`).
    if (
      isCreatorBlockConsulted(persona) &&
      (await this.blockFilter.isBlockedEitherWay(userId, persona.userId))
    ) {
      throw new NotFoundException({
        code: PERSONA_NOT_FOLLOWABLE_CODE,
        message: 'Subprofile not found',
      });
    }
    return persona;
  }
}
