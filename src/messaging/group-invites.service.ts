import {
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, Repository } from 'typeorm';
import { toImageUrl } from '../common/image-url';
import { reportBackgroundError } from '../common/report-background-error';
import { cropFor } from '../media-crops/crop-response';
import { MediaCropService } from '../media-crops/media-crops.service';
import { BlockFilterService } from '../social/block-filter.service';
import { MEMBER_BLOCKED, MemberBlockedEvent } from '../social/social.events';
import { IdentitiesService } from '../identities/identities.service';
import { PreferencesService } from '../preferences/preferences.service';
import { Profile } from '../users/entities/profile.entity';
import {
  ConversationParticipant,
  ConversationRole,
} from './entities/conversation-participant.entity';
import { Conversation, ConversationKind } from './entities/conversation.entity';
import { GroupInvite, GroupInviteStatus } from './entities/group-invite.entity';
import { Message, MessageKind } from './entities/message.entity';
import { GROUP_ROLE_REQUIRED_CODE } from './message-annotations.service';
import {
  computeGroupLeftReason,
  ConversationResponse,
  GroupInviteSummary,
  GroupJoinPreview,
  memberIdFor,
  memberNameOptionsFor,
  MessageResponse,
  requireAuthorSummary,
} from './message-response';
import { readGroupJoinHistoryFloor } from './group-join-history-floor';
import { reseatHistoryWindow } from './group-absence-gap';
import {
  inviteLinkUsageFields,
  isInviteLinkUsedUp,
} from './group-invite-link-usage';
import { MAX_GROUP_MEMBERS } from './messaging.constants';
import {
  CONVERSATION_CREATED,
  ConversationCreatedEvent,
  MESSAGE_CREATED,
  MessageCreatedEvent,
} from './messaging.events';
import { MessagingCoreService } from './messaging-core.service';

/**
 * Messaging scan section 8 (Groups) coded errors for the invite/link flows:
 * mirrors `GroupsService`'s own `GROUP_FULL_CODE`/`GROUP_DISSOLVED_CODE`
 * string-for-string (same wire contract, kept as
 * separate literals here rather than an import: `GroupsService` itself
 * imports FROM this file for the seat-or-invite write path, so importing back
 * would be a circular module dependency).
 */
const GROUP_FULL_CODE = 'GROUP_FULL';
const GROUP_DISSOLVED_CODE = 'GROUP_DISSOLVED';
/** Mirrors `GroupsService`'s `MATCHED_GROUP_LOCKED_CODE` (same wire contract,
 *  same reason for a separate literal as the two above). */
const MATCHED_GROUP_LOCKED_CODE = 'MATCHED_GROUP_LOCKED';
export const INVITE_NOT_FOUND_CODE = 'INVITE_NOT_FOUND';
export const INVITE_LINK_INVALID_CODE = 'INVITE_LINK_INVALID';
/** PRD-400: the link's token matched a live group but its
 *  `inviteTokenExpiresAt` has passed. 410 Gone, so the join page can tell the
 *  person to ask the group for a fresh link. */
export const INVITE_LINK_EXPIRED_CODE = 'INVITE_LINK_EXPIRED';
/** PRD-400 (use cap): the link's token matched a live group but it has
 *  already seated as many newcomers as its `inviteTokenMaxUses` allows. Same
 *  410 Gone shape as `INVITE_LINK_EXPIRED`, with its own code so the join
 *  page can say the link is used up. */
export const INVITE_LINK_USED_UP_CODE = 'INVITE_LINK_USED_UP';
export const REMOVED_FROM_GROUP_CODE = 'REMOVED_FROM_GROUP';

/**
 * PRD-353/PRD-358: the invitee/owner-admin-initiated half of group invites
 * (accept/decline/revoke/list) plus the join-by-link flow. `GroupsService`
 * owns CREATING an invite (part of its own `addMembers`/`createGroup`
 * seat-or-invite transaction) and reading an owner/admin's own pending
 * invites for `ConversationResponse.pendingInvites`; this service owns
 * everything that happens to an invite (or a link) AFTER that, from the
 * invitee's or a joiner's side.
 *
 * Deliberately does NOT depend on `GroupsService`, and `GroupsService` does
 * not depend on this file either: the two touch the same `GroupInvite`/
 * `Conversation`/`ConversationParticipant` tables and the same
 * `MessagingCoreService` pill-broadcast contract, kept in sync BY HAND
 * (`seatParticipant`/`insertJoinPill`/`broadcastPill` below mirror
 * `GroupsService`'s own private methods of the same shape) rather than a
 * shared import, so neither service ever becomes the other's circular
 * dependency.
 */
@Injectable()
export class GroupInvitesService {
  private readonly logger = new Logger(GroupInvitesService.name);

  constructor(
    @InjectRepository(GroupInvite)
    private readonly invites: Repository<GroupInvite>,
    @InjectRepository(Conversation)
    private readonly conversations: Repository<Conversation>,
    @InjectRepository(ConversationParticipant)
    private readonly participants: Repository<ConversationParticipant>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    private readonly core: MessagingCoreService,
    private readonly blockFilter: BlockFilterService,
    private readonly dataSource: DataSource,
    private readonly eventEmitter: EventEmitter2,
    private readonly mediaCropService: MediaCropService,
    private readonly preferencesService: PreferencesService,
    // Task 8: resolves the joiner's own profile identity so
    // `insertJoinPill` can stamp `senderIdentityId`, satisfying
    // `CHK_messages_sender_identity`.
    private readonly identities: IdentitiesService,
  ) {}

  /**
   * `GET /group-invites`: every PENDING invite addressed to the caller,
   * newest first. Returns a bare array (the frontend contract), never a
   * wrapper object.
   */
  async listMyInvites(userId: string): Promise<GroupInviteSummary[]> {
    const rows = await this.invites.find({
      where: { inviteeId: userId, status: GroupInviteStatus.Pending },
      order: { createdAt: 'DESC' },
    });
    if (!rows.length) {
      return [];
    }
    const conversationIds = [...new Set(rows.map((row) => row.conversationId))];
    const inviterIds = [...new Set(rows.map((row) => row.inviterId))].filter(
      (id): id is string => id != null,
    );
    const [
      convos,
      inviterProfiles,
      activeCounts,
      myActiveConversationIds,
      blockedInviterIds,
      activeMemberUserIdsByConversation,
    ] = await Promise.all([
      this.conversations.find({ where: { id: In(conversationIds) } }),
      this.profiles.find({ where: { userId: In(inviterIds) } }),
      this.activeMemberCountsByConversation(conversationIds),
      // A pending row normally gets marked `accepted` the moment the caller
      // is seated by any path (`accept`, `joinByToken`, or a re-add), but a
      // pending invite could in principle still outlive that (a row created
      // just after the seating write read its own snapshot). Belt-and-
      // braces: never show, on the Requests tab, an invite to a group the
      // caller is already an active member of.
      this.myActiveConversationIds(userId, conversationIds),
      // ENG-408: an inviter blocked either way with the caller never shows
      // on the Requests tab by name and avatar. Blocking also revokes the
      // pair's pending invites (`handleMemberBlocked` below); this read
      // gate covers a row that outlived that best-effort revocation.
      this.blockFilter.blockedUserIds(userId, inviterIds),
      this.activeMemberUserIdsByConversation(conversationIds),
    ]);
    // SEC-159: `accept` answers a block with any active member like an
    // unknown invite, so such an invite leaves the Requests tab too; one
    // that stayed listed after that 404 would tell the caller a block is the
    // reason. One block read covers every listed group's active members.
    const activeMemberIds = [
      ...new Set([...activeMemberUserIdsByConversation.values()].flat()),
    ];
    const blockedMemberIds = activeMemberIds.length
      ? await this.blockFilter.blockedUserIds(userId, activeMemberIds)
      : new Set<string>();
    const hasBlockedActiveMember = (conversationId: string): boolean =>
      (activeMemberUserIdsByConversation.get(conversationId) ?? []).some(
        (memberUserId) => blockedMemberIds.has(memberUserId),
      );
    const convoById = new Map(convos.map((c) => [c.id, c]));
    const inviterProfileByUser = new Map(
      inviterProfiles.map((p) => [p.userId, p]),
    );
    return rows
      .filter(
        (row) =>
          convoById.has(row.conversationId) &&
          !myActiveConversationIds.has(row.conversationId) &&
          !(row.inviterId && blockedInviterIds.has(row.inviterId)) &&
          !hasBlockedActiveMember(row.conversationId),
      )
      .map((row) => {
        const convo = convoById.get(row.conversationId)!;
        return {
          id: row.id,
          conversationId: row.conversationId,
          title: convo.title,
          avatarUrl: toImageUrl(convo.avatarUrl),
          memberCount: activeCounts.get(row.conversationId) ?? 0,
          inviter: requireAuthorSummary(
            row.inviterId ? inviterProfileByUser.get(row.inviterId) : undefined,
          ),
          createdAt: row.createdAt.toISOString(),
        };
      });
  }

  /**
   * ENG-408: a block revokes every still-pending group invite between the
   * pair, in both directions, the same way `GroupsService`'s dissolve path
   * revokes a dead group's invites (`status: revoked`, `respondedAt` set).
   * Listens to `MEMBER_BLOCKED`, which both block entry points
   * (`SocialService.blockMember`, `ConnectionsService.respond('block')`)
   * emit post-commit, so messaging gains no module edge toward `social`
   * beyond the `BlockFilterService` it already imports. Unblocking restores
   * nothing: a revoked invite stays answered, and the inviter can send a
   * fresh one.
   *
   * Best-effort: a failure is logged and swallowed so the committed block
   * is never affected. `listMyInvites` hides any row that outlives it.
   */
  @OnEvent(MEMBER_BLOCKED)
  async handleMemberBlocked(payload: MemberBlockedEvent): Promise<void> {
    try {
      const { blockerId, blockedId } = payload;
      if (!blockerId || !blockedId || blockerId === blockedId) return;
      const respondedAt = new Date();
      await Promise.all([
        this.invites.update(
          {
            inviterId: blockerId,
            inviteeId: blockedId,
            status: GroupInviteStatus.Pending,
          },
          { status: GroupInviteStatus.Revoked, respondedAt },
        ),
        this.invites.update(
          {
            inviterId: blockedId,
            inviteeId: blockerId,
            status: GroupInviteStatus.Pending,
          },
          { status: GroupInviteStatus.Revoked, respondedAt },
        ),
      ]);
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'group-invites-revoke-on-block',
        error,
      );
    }
  }

  /**
   * `POST /group-invites/:inviteId/accept`: the invitee accepts. Re-checks
   * everything at accept time rather than trusting the state the invite was
   * created under: still pending and addressed to this caller, the group has
   * not since been dissolved, the cap (a pending invite counts toward it only
   * NOW, not when it was sent), and the block gate against the group's
   * current active roster. Seats the caller (reactivating a voluntarily-left
   * row, same as `GroupsService.addMembers`'s reactivation branch), posts a
   * `member_joined` pill (`value: 'invite'`), and marks the invite accepted.
   */
  async accept(
    inviteId: string,
    userId: string,
  ): Promise<ConversationResponse> {
    const invite = await this.invites.findOne({ where: { id: inviteId } });
    if (
      !invite ||
      invite.inviteeId !== userId ||
      invite.status !== GroupInviteStatus.Pending
    ) {
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite no longer exists',
        code: INVITE_NOT_FOUND_CODE,
      });
    }
    const convo = await this.conversations.findOne({
      where: { id: invite.conversationId },
    });
    if (!convo || convo.kind !== ConversationKind.Group) {
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite no longer exists',
        code: INVITE_NOT_FOUND_CODE,
      });
    }
    if (convo.dissolvedAt) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'This group has ended',
        code: GROUP_DISSOLVED_CODE,
      });
    }
    // Go together: defence in depth. `GroupsService` never creates an invite
    // for a matched group, so this only catches a row that slipped in some
    // other way; the roster of a matched group belongs to the matching engine.
    this.assertNotMatchedGroup(convo);
    const activeMemberUserIds = await this.activeMemberUserIds(convo.id);
    if (activeMemberUserIds.length + 1 > MAX_GROUP_MEMBERS) {
      throw new ConflictException({
        statusCode: 409,
        message: `A group can have at most ${MAX_GROUP_MEMBERS} members`,
        code: GROUP_FULL_CODE,
      });
    }
    const blocked = await this.blockFilter.blockedAgainstAnyOf(
      [userId],
      activeMemberUserIds,
    );
    if (blocked.has(userId)) {
      // SEC-159: answered exactly like an unknown invite (same 404, code and
      // message as the checks above), and the invite row is left as it is,
      // so accepting cannot tell the invitee that someone in the group has a
      // block with them.
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite no longer exists',
        code: INVITE_NOT_FOUND_CODE,
      });
    }
    const existingRow = await this.participants.findOne({
      where: { conversationId: convo.id, userId },
      // SEC-25: `seatParticipant` hands these to `reseatHistoryWindow`,
      // the absence gap columns included, so a second re-seat keeps the
      // first gap hidden.
      select: {
        id: true,
        clearedAt: true,
        leftAt: true,
        absenceStartedAt: true,
        absenceEndedAt: true,
      },
    });
    // A second `addMembers` call could have seated this exact invitee
    // directly (their policy read `connections` at that later moment, or a
    // prior-row check no longer applied) WHILE this invite sat pending and
    // unanswered. Accepting must never re-run `seatParticipant` over an
    // already-active row: doing so would blindly reset `role` back to
    // `member`, silently demoting an admin the second addMembers call (or a
    // promotion since) had already granted. Answer the invite (it WAS
    // accepted) without touching the participant row or posting a second
    // join pill; the caller is already seated with whatever role they
    // actually hold.
    if (existingRow && existingRow.leftAt == null) {
      const updateResult = await this.invites.update(
        { id: invite.id, status: GroupInviteStatus.Pending },
        { status: GroupInviteStatus.Accepted, respondedAt: new Date() },
      );
      if (!updateResult.affected) {
        // Lost a race (declined/revoked between the read above and here),
        // read consistently with the transactional branch below rather than
        // silently answering a caller whose invite no longer exists.
        throw new NotFoundException({
          statusCode: 404,
          message: 'That invite no longer exists',
          code: INVITE_NOT_FOUND_CODE,
        });
      }
      return this.buildGroupConversationResponse(convo, userId);
    }
    const systemMessage = await this.dataSource.transaction(async (manager) => {
      // ENG-239: the unlocked pre-transaction count above is only a fast
      // fail, so re-run it under a row lock on the conversation, immediately
      // before seating, so two callers racing at the ceiling (e.g. this
      // accept and a concurrent `joinByToken`/`addMembers`) can never both
      // commit and leave the group over `MAX_GROUP_MEMBERS`; the loser's
      // `GROUP_FULL` throw here rolls its own transaction back.
      await manager.findOne(Conversation, {
        where: { id: convo.id },
        lock: { mode: 'pessimistic_write' },
      });
      const activeCountNow = await manager.count(ConversationParticipant, {
        where: { conversationId: convo.id, leftAt: IsNull() },
      });
      if (activeCountNow + 1 > MAX_GROUP_MEMBERS) {
        throw new ConflictException({
          statusCode: 409,
          message: `A group can have at most ${MAX_GROUP_MEMBERS} members`,
          code: GROUP_FULL_CODE,
        });
      }
      const joinerIdentityId =
        await this.identities.resolveProfileIdentityId(userId);
      await this.seatParticipant(
        manager,
        convo.id,
        userId,
        joinerIdentityId,
        existingRow ?? null,
      );
      const updateResult = await manager.update(
        GroupInvite,
        { id: invite.id, status: GroupInviteStatus.Pending },
        { status: GroupInviteStatus.Accepted, respondedAt: new Date() },
      );
      if (!updateResult.affected) {
        // Lost a race (declined/revoked between the read above and here).
        throw new NotFoundException({
          statusCode: 404,
          message: 'That invite no longer exists',
          code: INVITE_NOT_FOUND_CODE,
        });
      }
      return this.insertJoinPill(
        manager,
        convo.id,
        userId,
        joinerIdentityId,
        'invite',
      );
    });
    await this.broadcastPill(systemMessage);
    this.emitBestEffort(CONVERSATION_CREATED, {
      conversationId: convo.id,
      memberUserIds: [userId],
    } satisfies ConversationCreatedEvent);
    return this.buildGroupConversationResponse(convo, userId);
  }

  /**
   * `POST /group-invites/:inviteId/decline`: the invitee declines. A past
   * accepted/declined/revoked row is never re-answered (re-checked here, not
   * just at read time), and the partial unique index still lets a FRESH
   * pending invite follow a decline later.
   */
  async decline(inviteId: string, userId: string): Promise<void> {
    const invite = await this.invites.findOne({ where: { id: inviteId } });
    if (
      !invite ||
      invite.inviteeId !== userId ||
      invite.status !== GroupInviteStatus.Pending
    ) {
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite no longer exists',
        code: INVITE_NOT_FOUND_CODE,
      });
    }
    await this.invites.update(
      { id: inviteId, status: GroupInviteStatus.Pending },
      { status: GroupInviteStatus.Declined, respondedAt: new Date() },
    );
  }

  /**
   * `DELETE /conversations/:id/invites/:inviteId`: owner/admin of THAT group
   * revokes a pending invite before it is answered.
   */
  async revoke(
    conversationId: string,
    inviteId: string,
    actorUserId: string,
  ): Promise<void> {
    const [actor, convo] = await Promise.all([
      this.participants.findOne({
        where: { conversationId, userId: actorUserId },
        select: { role: true, leftAt: true },
      }),
      this.conversations.findOne({
        where: { id: conversationId },
        select: { dissolvedAt: true },
      }),
    ]);
    if (
      !actor ||
      actor.leftAt ||
      (actor.role !== ConversationRole.Owner &&
        actor.role !== ConversationRole.Admin)
    ) {
      // Coded like every other refusal in this file, and mirroring
      // `MessageAnnotationsService`'s identical owner/admin gate for pins.
      throw new ForbiddenException({
        statusCode: 403,
        message: 'Only a group owner or admin may do that',
        code: GROUP_ROLE_REQUIRED_CODE,
      });
    }
    if (convo?.dissolvedAt) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'This group has ended',
        code: GROUP_DISSOLVED_CODE,
      });
    }
    const invite = await this.invites.findOne({
      where: { id: inviteId, conversationId },
    });
    if (!invite || invite.status !== GroupInviteStatus.Pending) {
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite no longer exists',
        code: INVITE_NOT_FOUND_CODE,
      });
    }
    await this.invites.update(
      { id: inviteId, status: GroupInviteStatus.Pending },
      { status: GroupInviteStatus.Revoked, respondedAt: new Date() },
    );
  }

  /**
   * `GET /conversations/join/:token`: an unauthenticated-membership preview
   * before the caller decides whether to `POST` the same path. 404s
   * `INVITE_LINK_INVALID` for an unknown token, a dissolved group, a caller
   * this group's `removeMember` removed, OR a caller blocked either way with
   * an active member alike; never distinguishes any of these, so a stale or
   * refused link reveals nothing about whether the group ever existed, let
   * alone its title/description/member count, the same gate `joinByToken`
   * itself enforces, just answered with the token's own indistinguishable
   * 404 rather than `REMOVED_FROM_GROUP`/`GROUP_ADD_REFUSED`.
   */
  async previewByToken(
    token: string,
    userId: string,
  ): Promise<GroupJoinPreview> {
    const convo = await this.conversations.findOne({
      where: { inviteToken: token, kind: ConversationKind.Group },
    });
    if (!convo || convo.dissolvedAt) {
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite link is no longer valid',
        code: INVITE_LINK_INVALID_CODE,
      });
    }
    const [activeMemberUserIds, callerRow] = await Promise.all([
      this.activeMemberUserIds(convo.id),
      this.participants.findOne({
        where: { conversationId: convo.id, userId },
        select: { leftAt: true, removedAt: true },
      }),
    ]);
    if (callerRow?.removedAt) {
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite link is no longer valid',
        code: INVITE_LINK_INVALID_CODE,
      });
    }
    const blocked = await this.blockFilter.blockedAgainstAnyOf(
      [userId],
      activeMemberUserIds,
    );
    if (blocked.has(userId)) {
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite link is no longer valid',
        code: INVITE_LINK_INVALID_CODE,
      });
    }
    const isMember = callerRow != null && callerRow.leftAt == null;
    // PRD-400: an expired or used-up link shows nothing about the group to
    // a newcomer. A current member still gets the preview, which carries
    // them into the group they already belong to.
    if (!isMember) {
      this.assertInviteLinkNotExpired(convo);
      this.assertInviteLinkHasUsesLeft(convo);
    }
    return {
      conversationId: convo.id,
      title: convo.title,
      avatarUrl: toImageUrl(convo.avatarUrl),
      description: convo.description,
      memberCount: activeMemberUserIds.length,
      isMember,
    };
  }

  /**
   * `POST /conversations/join/:token`: the caller joins voluntarily, so
   * their own `group_add_policy` is never consulted (this is not an add).
   * Idempotent for an already-active member; refuses `REMOVED_FROM_GROUP` for
   * a row an owner/admin removed (a voluntary leave, by contrast, IS
   * reactivable by a link: the member chose to go and the same member is
   * choosing to come back). Block gate + cap apply like `accept`, except that
   * a block is answered with the preview's 404 `INVITE_LINK_INVALID` (SEC-122).
   */
  async joinByToken(
    token: string,
    userId: string,
  ): Promise<ConversationResponse> {
    const convo = await this.conversations.findOne({
      where: { inviteToken: token, kind: ConversationKind.Group },
    });
    if (!convo || convo.dissolvedAt) {
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite link is no longer valid',
        code: INVITE_LINK_INVALID_CODE,
      });
    }
    // Go together: defence in depth. `requireGroupRole` refuses minting a
    // link on a matched group, so no live token should ever reach here.
    this.assertNotMatchedGroup(convo);
    const existingRow = await this.participants.findOne({
      where: { conversationId: convo.id, userId },
    });
    if (existingRow && existingRow.leftAt == null) {
      // PRD-353: a pending invite for a group the caller is now (already)
      // active in must not keep showing on their Requests tab, resolve
      // silently on Accept, or block a genuine future re-invite via the
      // pending unique index; see the transactional branch below for the
      // same write.
      await this.invites.update(
        {
          conversationId: convo.id,
          inviteeId: userId,
          status: GroupInviteStatus.Pending,
        },
        { status: GroupInviteStatus.Accepted, respondedAt: new Date() },
      );
      return this.buildGroupConversationResponse(convo, userId);
    }
    // PRD-400: past its 7-day window, or once its use cap is reached, the
    // link seats nobody new. Checked after the already-active branch above,
    // so a member who taps an old link still lands in their group and
    // consumes no use. The use check here is only a fast fail: the
    // conditional UPDATE inside the transaction below is what decides.
    this.assertInviteLinkNotExpired(convo);
    this.assertInviteLinkHasUsesLeft(convo);
    // Reads `removedAt`, NOT `removedBy`: `removedBy` carries an `ON DELETE
    // SET NULL` foreign key to the remover's own account, so it goes quietly
    // NULL once that account is deleted, and this gate would otherwise let a
    // removed member back in via a stale link the moment the remover left
    // the platform. `removedAt` carries no such FK.
    if (existingRow?.removedAt) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'You were removed from this group',
        code: REMOVED_FROM_GROUP_CODE,
      });
    }
    const activeMemberUserIds = await this.activeMemberUserIds(convo.id);
    if (activeMemberUserIds.length + 1 > MAX_GROUP_MEMBERS) {
      throw new ConflictException({
        statusCode: 409,
        message: `A group can have at most ${MAX_GROUP_MEMBERS} members`,
        code: GROUP_FULL_CODE,
      });
    }
    const blocked = await this.blockFilter.blockedAgainstAnyOf(
      [userId],
      activeMemberUserIds,
    );
    if (blocked.has(userId)) {
      // SEC-122: answered exactly like `previewByToken` answers a block (same
      // 404, code and message as an unknown token), so one direct join call
      // cannot tell a blocked member that someone in the group has a block
      // with them.
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite link is no longer valid',
        code: INVITE_LINK_INVALID_CODE,
      });
    }
    const systemMessage = await this.dataSource.transaction(async (manager) => {
      // ENG-239: the unlocked pre-transaction count above is only a fast
      // fail, so re-run it under a row lock on the conversation, immediately
      // before seating, so two callers racing at the ceiling (e.g. this join
      // and a concurrent `accept`/`addMembers`) can never both commit and
      // leave the group over `MAX_GROUP_MEMBERS`; the loser's `GROUP_FULL`
      // throw here rolls its own transaction back.
      await manager.findOne(Conversation, {
        where: { id: convo.id },
        lock: { mode: 'pessimistic_write' },
      });
      // PRD-400 (use cap): a double-submitted join (two taps, or a returning
      // former member's retry) can pass the unlocked already-active check
      // above twice. Under the lock, the second one sees the seat the first
      // committed and lands in the group like any already-active member,
      // taking no second use.
      const lockedCallerRow = await manager.findOne(ConversationParticipant, {
        where: { conversationId: convo.id, userId },
        select: { id: true, leftAt: true },
      });
      if (lockedCallerRow && lockedCallerRow.leftAt == null) {
        await manager.update(
          GroupInvite,
          {
            conversationId: convo.id,
            inviteeId: userId,
            status: GroupInviteStatus.Pending,
          },
          { status: GroupInviteStatus.Accepted, respondedAt: new Date() },
        );
        return null;
      }
      const activeCountNow = await manager.count(ConversationParticipant, {
        where: { conversationId: convo.id, leftAt: IsNull() },
      });
      if (activeCountNow + 1 > MAX_GROUP_MEMBERS) {
        throw new ConflictException({
          statusCode: 409,
          message: `A group can have at most ${MAX_GROUP_MEMBERS} members`,
          code: GROUP_FULL_CODE,
        });
      }
      // PRD-400 (use cap): take this join's use before seating, in the same
      // transaction, so a refused use leaves no seat behind.
      await this.consumeInviteLinkUse(manager, convo.id, token);
      const joinerIdentityId =
        await this.identities.resolveProfileIdentityId(userId);
      await this.seatParticipant(
        manager,
        convo.id,
        userId,
        joinerIdentityId,
        existingRow ?? null,
      );
      // PRD-353: a pending invite for this exact (conversation, invitee)
      // pair, if one happens to exist alongside the link, is answered by
      // this join too; see the idempotent branch above for the same write.
      await manager.update(
        GroupInvite,
        {
          conversationId: convo.id,
          inviteeId: userId,
          status: GroupInviteStatus.Pending,
        },
        { status: GroupInviteStatus.Accepted, respondedAt: new Date() },
      );
      return this.insertJoinPill(
        manager,
        convo.id,
        userId,
        joinerIdentityId,
        'link',
      );
    });
    if (!systemMessage) {
      // Already seated by a concurrent join of the caller's own.
      return this.buildGroupConversationResponse(convo, userId);
    }
    await this.broadcastPill(systemMessage);
    this.emitBestEffort(CONVERSATION_CREATED, {
      conversationId: convo.id,
      memberUserIds: [userId],
    } satisfies ConversationCreatedEvent);
    return this.buildGroupConversationResponse(convo, userId);
  }

  /**
   * PRD-400: refuse a join-by-link token whose `inviteTokenExpiresAt` has
   * passed with a coded 410 `INVITE_LINK_EXPIRED`. A live token with no
   * expiry is treated as expired too: every issue and rotation writes one,
   * and the migration gave every token live at deploy time its own, so a
   * missing value can only be a row nothing vouches for.
   */
  private assertInviteLinkNotExpired(convo: Conversation): void {
    const expiresAt = convo.inviteTokenExpiresAt;
    if (expiresAt == null || expiresAt.getTime() <= Date.now()) {
      throw new GoneException({
        statusCode: 410,
        message: 'This invite link has expired',
        code: INVITE_LINK_EXPIRED_CODE,
      });
    }
  }

  /**
   * PRD-400 (use cap): refuse a join-by-link token that has already seated
   * as many newcomers as its `inviteTokenMaxUses` allows, with the same 410
   * shape as an expired link and its own code `INVITE_LINK_USED_UP`. An
   * unlimited link (NULL cap) always passes.
   */
  private assertInviteLinkHasUsesLeft(convo: Conversation): void {
    if (isInviteLinkUsedUp(convo)) {
      throw this.inviteLinkUsedUpError();
    }
  }

  private inviteLinkUsedUpError(): GoneException {
    return new GoneException({
      statusCode: 410,
      message: 'This invite link has been used up',
      code: INVITE_LINK_USED_UP_CODE,
    });
  }

  /**
   * PRD-400 (use cap): take one use of the link inside the transaction that
   * seats the joiner. A single conditional UPDATE increments the count only
   * while the same token is still live and under its cap (an unlimited link
   * always matches), so two concurrent joins racing for the last use can
   * never both succeed: the loser's UPDATE matches no row, and its
   * `INVITE_LINK_USED_UP` throw rolls its own transaction back, seat and
   * all. Matching on the token too means a link rotated mid-join never has
   * a use taken from its fresh count. When the UPDATE matches no row, the
   * token is re-read through the same manager: a link rotated or turned off
   * mid-join answers the 404 `INVITE_LINK_INVALID` every other dead token
   * gets, and only a still-live token reports `INVITE_LINK_USED_UP`.
   */
  private async consumeInviteLinkUse(
    manager: EntityManager,
    conversationId: string,
    token: string,
  ): Promise<void> {
    const result = await manager
      .createQueryBuilder()
      .update(Conversation)
      .set({ inviteTokenUseCount: () => '"invite_token_use_count" + 1' })
      .where('"id" = :conversationId', { conversationId })
      .andWhere('"invite_token" = :token', { token })
      .andWhere(
        '("invite_token_max_uses" IS NULL OR "invite_token_use_count" < "invite_token_max_uses")',
      )
      .execute();
    if (result.affected) {
      return;
    }
    const currentConversation = await manager.findOne(Conversation, {
      where: { id: conversationId },
      select: { id: true, inviteToken: true },
    });
    if (currentConversation?.inviteToken !== token) {
      throw new NotFoundException({
        statusCode: 404,
        message: 'That invite link is no longer valid',
        code: INVITE_LINK_INVALID_CODE,
      });
    }
    throw this.inviteLinkUsedUpError();
  }

  /**
   * Go together: refuse any invite or link path into a matched group
   * (`Conversation.eventMatchGroupId` set) with the same coded 403
   * `GroupsService.requireGroupRole` uses for its member routes.
   */
  private assertNotMatchedGroup(convo: Conversation): void {
    if (convo.eventMatchGroupId) {
      throw new ForbiddenException({
        statusCode: 403,
        message: 'This group was formed by Go together and cannot be changed',
        code: MATCHED_GROUP_LOCKED_CODE,
      });
    }
  }

  /**
   * Reactivate-or-insert one participant row: the SAME contract
   * `GroupsService.addMembers`'s reactivation branch uses. SEC-25: the
   * history window comes from `reseatHistoryWindow`, so the member keeps
   * what they could read up to leaving (minus their own clear) and the
   * stretch they were away for becomes the seat's absence gap. `leftAt`
   * clears, role resets to `member`, and `removedBy` clears, so a re-seated
   * member reads as freshly added.
   *
   * A brand-new row carries `joinerIdentityId`, the joiner's own profile
   * identity (`conversation_participants.identity_id` is NOT NULL), and
   * PRD-400's join floor in `clearedAt` and `historyFloorAt`, the same one
   * `GroupsService.seatMembersInTransaction` writes. A reactivated row keeps
   * the identity it already holds.
   */
  private async seatParticipant(
    manager: EntityManager,
    conversationId: string,
    userId: string,
    joinerIdentityId: string,
    existing: Pick<
      ConversationParticipant,
      'id' | 'clearedAt' | 'leftAt' | 'absenceStartedAt' | 'absenceEndedAt'
    > | null,
  ): Promise<void> {
    if (existing) {
      // The gap ends just before this transaction's `member_joined` pill,
      // so the joiner still sees the pill announcing their return.
      const historyWindow = reseatHistoryWindow(
        existing,
        await readGroupJoinHistoryFloor(manager),
      );
      await manager.update(
        ConversationParticipant,
        { id: existing.id },
        {
          ...historyWindow,
          leftAt: null,
          role: ConversationRole.Member,
          // Both columns, together: `removedAt` is the durable record
          // `computeGroupLeftReason`/`joinByToken`'s own REMOVED_FROM_GROUP
          // gate actually read.
          removedBy: null,
          removedAt: null,
        },
      );
    } else {
      // PRD-400: a brand-new seat reads the group from its join onward,
      // floored just before this transaction's `member_joined` pill (see
      // `readGroupJoinHistoryFloor`).
      const joinHistoryFloor = await readGroupJoinHistoryFloor(manager);
      await manager.save(
        manager.create(ConversationParticipant, {
          conversationId,
          userId,
          identityId: joinerIdentityId,
          role: ConversationRole.Member,
          clearedAt: joinHistoryFloor,
          historyFloorAt: joinHistoryFloor,
        }),
      );
    }
  }

  /** Inserts the `member_joined` pill (actor = the joiner) inside the
   *  caller's transaction. `body` mirrors `GroupsService`'s own
   *  `SYSTEM_EVENT_FALLBACK['member_joined']` fallback text exactly.
   *
   *  Task 8: `CHK_messages_sender_identity` requires `senderIdentityId`
   *  whenever `senderId` is set. The joiner authors this pill as themselves,
   *  so it stamps their own profile identity, resolved once by the caller
   *  for both the seat and this pill. */
  private insertJoinPill(
    manager: EntityManager,
    conversationId: string,
    actorId: string,
    senderIdentityId: string,
    value: 'invite' | 'link',
  ): Promise<Message> {
    return manager.save(
      manager.create(Message, {
        conversationId,
        senderId: actorId,
        senderIdentityId,
        body: 'joined',
        kind: MessageKind.System,
        systemEvent: { type: 'member_joined', actorId, value },
      }),
    );
  }

  /**
   * Post-commit MESSAGE_CREATED fan-out for a `member_joined` pill: mirrors
   * `GroupsService.broadcastPill` exactly (same `buildPostResult` call, same
   * `actorIsMe`/`targetIsMe` stripping, same archived-at clear), best-effort:
   * the pill already persisted, so a relay failure here must not surface.
   */
  private async broadcastPill(message: Message): Promise<void> {
    try {
      const actorId = message.systemEvent?.actorId ?? message.senderId;
      if (!actorId) {
        return;
      }
      const { view, response } = await this.core.buildPostResult(
        message,
        actorId,
        false,
      );
      const broadcastResponse: MessageResponse = response.systemEvent
        ? {
            ...response,
            systemEvent: {
              ...response.systemEvent,
              actorIsMe: undefined,
              targetIsMe: undefined,
            },
          }
        : response;
      await this.participants
        .createQueryBuilder()
        .update(ConversationParticipant)
        .set({ archivedAt: null })
        .where('conversation_id = :conversationId', {
          conversationId: message.conversationId,
        })
        .andWhere('archived_at IS NOT NULL')
        .execute();
      this.eventEmitter.emit(MESSAGE_CREATED, {
        conversationId: message.conversationId,
        message: view,
        response: broadcastResponse,
      } satisfies MessageCreatedEvent);
    } catch {
      // best-effort: the pill persisted; a live relay failure is benign.
    }
  }

  private emitBestEffort(eventName: string, payload: unknown): void {
    try {
      this.eventEmitter.emit(eventName, payload);
    } catch {
      // best-effort: post-commit live fan-out never fails a committed write.
    }
  }

  private async activeMemberUserIds(conversationId: string): Promise<string[]> {
    const rows = await this.participants.find({
      where: { conversationId, leftAt: IsNull() },
      select: { userId: true },
    });
    return rows.map((row) => row.userId);
  }

  private async activeMemberCountsByConversation(
    conversationIds: string[],
  ): Promise<Map<string, number>> {
    if (!conversationIds.length) {
      return new Map();
    }
    const rows = await this.participants
      .createQueryBuilder('p')
      .select('p.conversation_id', 'conversationId')
      .addSelect('COUNT(*)', 'count')
      .where('p.conversation_id IN (:...conversationIds)', { conversationIds })
      .andWhere('p.left_at IS NULL')
      .groupBy('p.conversation_id')
      .getRawMany<{ conversationId: string; count: string }>();
    return new Map(rows.map((row) => [row.conversationId, Number(row.count)]));
  }

  /** SEC-159: every listed group's active member user ids, keyed by
   *  conversation, in one read for `listMyInvites`' block filter above. */
  private async activeMemberUserIdsByConversation(
    conversationIds: string[],
  ): Promise<Map<string, string[]>> {
    if (!conversationIds.length) {
      return new Map();
    }
    const rows = await this.participants.find({
      where: { conversationId: In(conversationIds), leftAt: IsNull() },
      select: { conversationId: true, userId: true },
    });
    const memberUserIdsByConversation = new Map<string, string[]>();
    for (const row of rows) {
      const memberUserIds =
        memberUserIdsByConversation.get(row.conversationId) ?? [];
      memberUserIds.push(row.userId);
      memberUserIdsByConversation.set(row.conversationId, memberUserIds);
    }
    return memberUserIdsByConversation;
  }

  /** The subset of `conversationIds` where `userId` already holds an ACTIVE
   *  participant row, for `listMyInvites`' belt-and-braces filter above. */
  private async myActiveConversationIds(
    userId: string,
    conversationIds: string[],
  ): Promise<Set<string>> {
    if (!conversationIds.length) {
      return new Set();
    }
    const rows = await this.participants.find({
      where: { conversationId: In(conversationIds), userId, leftAt: IsNull() },
      select: { conversationId: true },
    });
    return new Set(rows.map((row) => row.conversationId));
  }

  /**
   * Builds the frontend-contract `ConversationResponse` for the caller's own
   * view of the group they just accepted/joined into (or, for
   * `joinByToken`'s idempotent early return, one they were already active
   * in). Mirrors `GroupsService.toGroupConversationResponse` field-for-field
   * (see this file's own header doc for why the two are hand-kept-in-sync
   * mirrors rather than one shared method, avoiding a circular service
   * dependency), WITH ONE DELIBERATE GAP: `pendingInvites` is always `[]`
   * here, never populated even for an existing owner/admin who re-visits
   * their own join link (the idempotent path in `joinByToken`): a narrow
   * edge case this service accepts rather than duplicating `GroupsService`'s
   * own `pendingInvites` query for a caller who is never freshly seated as
   * owner/admin in the first place (`seatParticipant` always seats as
   * `member`), so the client's group-info panel (`GET /conversations`)
   * remains the authority for that list regardless.
   */
  private async buildGroupConversationResponse(
    convo: Conversation,
    userId: string,
  ): Promise<ConversationResponse> {
    const [participantRows, lastByConvo, unreadByConvo] = await Promise.all([
      this.participants.find({ where: { conversationId: convo.id } }),
      this.core.lastMessagesByConversation([convo.id], userId),
      this.core.unreadCountsByConversation([convo.id], userId),
    ]);
    const callerRow = participantRows.find((row) => row.userId === userId);
    const profiles = await this.profiles.find({
      where: { userId: In(participantRows.map((row) => row.userId)) },
    });
    const profileByUser = new Map(profiles.map((p) => [p.userId, p]));
    // SEC-26: one batched read of every member blocked either way with the
    // caller, alongside the privacy rows, so the roster withholds their
    // watermarks.
    const [privacyByUser, blockedUserIds] = await Promise.all([
      this.preferencesService.getMessagingPrivacyForUsers(
        participantRows.map((row) => row.userId),
      ),
      this.blockFilter.blockedUserIds(
        userId,
        participantRows.map((row) => row.userId),
      ),
    ]);
    const hasCallerLeft = callerRow?.leftAt != null;
    const activeMemberCount = participantRows.filter(
      (row) => row.leftAt == null,
    ).length;
    // PRD-423: spelled like every other response for this conversation, so
    // a matched Go together chat would name its members by first name only.
    const nameOptions = memberNameOptionsFor(convo);
    const members = hasCallerLeft
      ? []
      : this.core.buildMemberSummaries(
          participantRows,
          profileByUser,
          userId,
          privacyByUser,
          blockedUserIds,
          nameOptions,
        );
    const lastMessage = lastByConvo.get(convo.id) ?? null;
    const clearedAt = callerRow?.clearedAt ?? null;
    const clearedLastMessage =
      clearedAt && lastMessage && lastMessage.createdAt <= clearedAt
        ? null
        : lastMessage;
    const reactionsByMessage = await this.core.reactionSummariesByMessage(
      clearedLastMessage ? [clearedLastMessage.id] : [],
      userId,
    );
    const avatarCrops = await this.mediaCropService.getMany(
      convo.avatarUrl ? [convo.avatarUrl] : [],
    );
    const mentionByConvo = await this.core.hasUnreadMentionByConversation(
      [convo.id],
      userId,
      profileByUser.get(userId)?.slug,
      // PRD-423 (opaque member keys): a matched chat mentions by member key.
      nameOptions.isMatchedGroup ? [convo.id] : [],
    );
    const isOwnerOrAdmin =
      callerRow?.role === ConversationRole.Owner ||
      callerRow?.role === ConversationRole.Admin;
    return {
      id: convo.id,
      type: 'group',
      otherParticipant: null,
      // Members-only images: the preview renders an image or document by its
      // message reference on its own (`buildLastMessagePreview`), so this
      // caller, which passes no identity context, hands out no storage key.
      lastMessage: clearedLastMessage
        ? this.core.buildLastMessagePreview(
            clearedLastMessage,
            convo.id,
            profileByUser,
            reactionsByMessage.get(clearedLastMessage.id) ?? [],
            userId,
            undefined,
            undefined,
            nameOptions,
          )
        : null,
      unreadCount: unreadByConvo.get(convo.id) ?? 0,
      updatedAt: (
        clearedLastMessage?.createdAt ?? convo.createdAt
      ).toISOString(),
      otherLastReadAt: null,
      // PRD-351: mirrors `otherLastReadAt` above exactly. A group has no
      // single DM counterpart, so the list path's own group row sends null
      // unconditionally (see `ConversationsService.listConversations`, where
      // `first` is undefined for a group and `canSeeOtherReadState` is
      // therefore always false); this builder matches that same convention.
      otherLastReadInstant: null,
      myLastReadAt: callerRow?.lastReadAt?.toISOString() ?? null,
      otherDeliveredAt: null,
      otherParticipantId: null,
      replyRequiresConnection: false,
      connectedSince: null,
      kind: 'group',
      title: convo.title,
      avatarUrl: toImageUrl(convo.avatarUrl),
      avatarCrop: cropFor(convo.avatarUrl, avatarCrops),
      memberCount: activeMemberCount,
      members,
      // ENG-253: populated on EVERY response (unlike `members`, which this
      // builder empties out once the caller has left), see
      // `ConversationMemberPreview`'s own doc. Reuses `buildMemberPreview`,
      // the same active-members-only, `MAX_MEMBER_PREVIEW`-capped helper the
      // list path calls, instead of a parallel capped-slice.
      memberPreview: this.core.buildMemberPreview(
        participantRows,
        profileByUser,
        nameOptions,
      ),
      isOfficial: false,
      muted: callerRow?.muted ?? false,
      mutedUntil: callerRow?.mutedUntil?.toISOString() ?? null,
      hasUnreadMention: mentionByConvo.get(convo.id) ?? false,
      pinnedAt: callerRow?.pinnedAt?.toISOString() ?? null,
      favorite: callerRow?.favoritedAt != null,
      markedUnreadAt: callerRow?.markedUnreadAt?.toISOString() ?? null,
      hasLeft: callerRow?.leftAt != null,
      description: convo.description,
      dissolvedAt: convo.dissolvedAt?.toISOString() ?? null,
      eventMatchGroupId: convo.eventMatchGroupId,
      // PRD-423: the durable Go together marker, outlives eventMatchGroupId.
      isGoTogetherChat: convo.isGoTogetherChat,
      // PRD-423 (opaque member keys): how this chat names the caller.
      ...(nameOptions.isMatchedGroup
        ? { viewerMemberKey: memberIdFor(userId, nameOptions) }
        : {}),
      leftReason: computeGroupLeftReason({
        leftAt: callerRow?.leftAt,
        removedAt: callerRow?.removedAt,
        dissolvedAt: convo.dissolvedAt,
      }),
      inviteToken:
        !callerRow?.leftAt && !convo.dissolvedAt && isOwnerOrAdmin
          ? convo.inviteToken
          : null,
      inviteTokenExpiresAt:
        !callerRow?.leftAt &&
        !convo.dissolvedAt &&
        isOwnerOrAdmin &&
        convo.inviteToken
          ? (convo.inviteTokenExpiresAt?.toISOString() ?? null)
          : null,
      // PRD-400 (use cap): the link's cap and uses left, under exactly the
      // same rule as `inviteToken` above.
      ...inviteLinkUsageFields(
        convo,
        !callerRow?.leftAt && !convo.dissolvedAt && isOwnerOrAdmin,
      ),
      canManageInviteLink:
        !convo.eventMatchGroupId &&
        !hasCallerLeft &&
        !convo.dissolvedAt &&
        isOwnerOrAdmin,
      canTransferOwnership:
        !convo.eventMatchGroupId &&
        !hasCallerLeft &&
        !convo.dissolvedAt &&
        callerRow?.role === ConversationRole.Owner,
      canDissolve:
        !convo.eventMatchGroupId &&
        !hasCallerLeft &&
        !convo.dissolvedAt &&
        callerRow?.role === ConversationRole.Owner,
      // A caller who just joined/accepted is a plain `member`, never
      // owner/admin, so they never see anyone else's pending invites here.
      pendingInvites: [],
      ...this.core.groupCapabilities(callerRow?.role, hasCallerLeft),
    };
  }
}
