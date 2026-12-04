import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThanOrEqual, Repository } from 'typeorm';
import {
  ACCOUNT_REINSTATED,
  AccountReinstatedEvent,
} from '../ban-evasion/ban-evasion.events';
import { RemovalKind } from '../ban-evasion/entities/removed-account-signal.entity';
import { MemberLookup, MemberRef } from '../common/member-ref';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import { User, UserRole } from '../users/entities/user.entity';
import {
  banExpiryFromDays,
  CommunityBanDTO,
  CommunityBanListDTO,
  CommunityRuleOptionDTO,
  resolveRuleSnapshot,
  toCommunityBanDTO,
} from './community-bans-response';
import {
  COMMUNITY_BAN_AUDIT_ACTION,
  COMMUNITY_BAN_LIFTED_AUDIT_ACTION,
  CommunityGovernanceLogService,
} from './community-governance-log.service';
import { CommunityBanRatificationService } from './community-ban-ratification.service';
import { communityRefusal } from './community-refusals';
import {
  isCommunityOwnerLevelRole,
  loadEffectiveCommunityRole,
  resolveStaffCommunity,
  resolveStaffCommunityForRead,
} from './community-staff-access';
import { UpdateCommunityBanDto } from './dto/update-community-ban.dto';
import {
  CommunityBanRatification,
  CommunityBanRatificationStatus,
} from './entities/community-ban-ratification.entity';
import { CommunityBan } from './entities/community-ban.entity';
import { GovernanceLogAction } from './entities/community-governance-log.entity';
import {
  CommunityMember,
  RosterRole,
} from './entities/community-member.entity';
import { Community } from './entities/community.entity';

/**
 * Backs the READ, EDIT and LIFT side of `community_bans`
 * (`GET /communities/:slug/bans`,
 * `PATCH /communities/:slug/bans/:memberSlug`,
 * `DELETE /communities/:slug/bans/:memberSlug`).
 *
 * The write side, inserting the ban row when a moderator removes someone,
 * belongs to the moderation path in `CommunitiesService` and is deliberately
 * not duplicated here. What was missing is everything after that insert: a ban
 * that no one can list is a ban no one can review, and a ban that cannot be
 * lifted turns every moderation call into a permanent one. Moderators need to
 * be able to change their minds.
 *
 * `updateBan` is the second half of that (TS-10): a ban already in place can be
 * given an end date, shortened, extended, re-explained, or pointed at the house
 * rule it rests on, without being lifted and reapplied. Every ban written
 * before timed bans existed is permanent, and this is the route that turns one
 * of them into something a member can serve out.
 *
 * Standalone service + controller, the convention this module already follows
 * (`CommunityPulseService`, `CommunityInsightsService`). Owner, co-owner and
 * moderator on all three routes; lifting or shortening a ratified permanent
 * bar or an owner-placed ban is owner-level (SEC-40, `assertMayLoosenBan`).
 */
@Injectable()
export class CommunityBansService {
  private readonly logger = new Logger(CommunityBansService.name);

  constructor(
    @InjectRepository(Community)
    private readonly communities: Repository<Community>,
    @InjectRepository(CommunityMember)
    private readonly members: Repository<CommunityMember>,
    @InjectRepository(CommunityBan)
    private readonly bans: Repository<CommunityBan>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    // Read for the platform role of a ban's placer: a bar platform staff
    // wrote from the admin console stays owner-level to lift.
    @InjectRepository(User)
    private readonly users: Repository<User>,
    // SEC-40. Read to tell a bar a second signatory made permanent apart from
    // a permanent bar that predates the second signature.
    @InjectRepository(CommunityBanRatification)
    private readonly ratifications: Repository<CommunityBanRatification>,
    private readonly governanceLog: CommunityGovernanceLogService,
    // The barred member is told when their ban changes shape. A ban used to
    // reach them as nothing at all, which is what made "contact its
    // moderators" the only thing the product could say to them.
    private readonly notifications: NotificationsService,
    // PRD-25. `makePermanent` is the other door onto a permanent bar, and
    // leaving it open would have made the second signature a formality: one
    // moderator could bar for 30 days and then make it forever in a second
    // call. It now proposes the same hold the removal path does. Lifting a bar
    // withdraws any hold still open on it.
    private readonly banRatifications: CommunityBanRatificationService,
    // ENG-486. `liftBan` emits `ACCOUNT_REINSTATED` so `BanEvasionListener`
    // retires the signal row the original ban wrote. `EventEmitterModule` is
    // registered `@Global()` in `AppModule` (see `CommunitiesService`, which
    // already injects it the same way), so no module change is needed here.
    private readonly eventEmitter: EventEmitter2,
    // The staff resolvers ask whether a moderator took the community down.
    private readonly contentModeration: ContentModerationService,
  ) {}

  /**
   * Everyone currently barred from this community, newest ban first, for its
   * owner, co-owners and moderators.
   *
   * Expired bans are still listed, flagged `isExpired`. They no longer bar
   * anyone (every join path filters on the clock), and hiding them would erase
   * the record of a sanction that was served, which is precisely what a
   * reviewable ladder needs to keep.
   *
   * The community's current rules ride along so the panel can render a
   * citation picker without a second request. Staff-only route, and a
   * community's rules are already visible to its members.
   *
   * Both member and moderator profiles resolve through one batched
   * `MemberLookup.byUserIds` call rather than a query per row.
   */
  async listBySlug(slug: string, userId: string): Promise<CommunityBanListDTO> {
    const { community } = await resolveStaffCommunityForRead(
      this.communities,
      this.members,
      slug,
      userId,
      this.contentModeration,
    );

    const rules: CommunityRuleOptionDTO[] = (community.rules ?? [])
      .map((text, index) => ({ index, text: text.trim() }))
      .filter((rule) => rule.text.length > 0);

    // PRD-25. The lazy sweep runs here as well as on the ratification queue,
    // because this is the pane a community's staff open most often and the
    // hold's own status is otherwise only tidied when somebody remembers to
    // look at it. Nothing about the member's terms depends on it: the 30-day
    // bar is already on the row below.
    await this.banRatifications.expireDueHolds(community.id);

    const rows = await this.bans.find({
      where: { communityId: community.id },
      order: { createdAt: 'DESC' },
    });
    if (!rows.length) {
      return {
        bans: [],
        total: 0,
        rules,
        rulesVersion: community.rulesVersion,
      };
    }

    const pendingHoldIdByUserId =
      await this.banRatifications.pendingHoldIdsByTargetUser(community.id);

    const referencedUserIds = [
      ...new Set(
        rows
          .flatMap((row) => [row.userId, row.bannedByUserId])
          .filter((id): id is string => id !== null),
      ),
    ];
    const refByUserId: Map<string, MemberRef> = await new MemberLookup(
      this.profiles,
    ).byUserIds(referencedUserIds, { inactive: 'include' });

    const now = new Date();
    const bans: CommunityBanDTO[] = rows.map((row) =>
      toCommunityBanDTO(
        row,
        refByUserId.get(row.userId) ?? null,
        row.bannedByUserId
          ? (refByUserId.get(row.bannedByUserId) ?? null)
          : null,
        community.rulesVersion,
        now,
        pendingHoldIdByUserId.get(row.userId) ?? null,
      ),
    );
    return {
      bans,
      total: bans.length,
      rules,
      rulesVersion: community.rulesVersion,
    };
  }

  /**
   * Revise a ban already in place (owner, co-owner or moderator): give it an
   * end date, make it permanent again, rewrite the reason, cite a house rule,
   * or drop a citation made in error. Shortening a ratified permanent bar or
   * an owner-placed ban is owner-level (see `assertMayLoosenBan`).
   *
   * The two pairs are mutually exclusive on purpose. `banDays` with
   * `makePermanent`, or `ruleIndex` with `clearRule`, is a request that
   * contradicts itself, and quietly resolving one of those is how a moderator
   * ends up having done something to a member's standing that they never
   * intended.
   *
   * `makePermanent` NO LONGER MAKES ANYTHING PERMANENT BY ITSELF (PRD-25). It
   * proposes the permanent bar to a second owner, co-owner or moderator, the
   * same hold the removal path opens, and the end date stays exactly where it
   * is until somebody signs. A community with nobody else who could sign is
   * refused outright rather than quietly granted: that is the case the second
   * signature exists for. The response carries `isPendingRatification` and
   * `ratificationId` so the panel can say what is now being waited on.
   *
   * Everything that changes is recorded in the community's governance log, in
   * `mod_audit_logs` (so the revised ban stays appealable), and told to the
   * member. A sanction whose terms move without the person serving it being
   * told is the unexplained enforcement the notification pipeline exists to
   * prevent.
   */
  async updateBan(
    slug: string,
    actorUserId: string,
    memberSlug: string,
    dto: UpdateCommunityBanDto,
  ): Promise<CommunityBanDTO> {
    if (dto.banDays !== undefined && dto.makePermanent) {
      throw communityRefusal('COMMUNITY_BAN_END_CONTRADICTION');
    }
    if (dto.ruleIndex !== undefined && dto.clearRule) {
      throw communityRefusal('COMMUNITY_BAN_RULE_CONTRADICTION');
    }

    const { community, role: actorRole } = await resolveStaffCommunity(
      this.communities,
      this.members,
      slug,
      actorUserId,
      this.contentModeration,
    );
    const ban = await this.findBanOr404(community.id, memberSlug);

    // SEC-40. A new end date earlier than the one in force (and any end date
    // at all on a permanent bar) shortens the ban, so it needs the rank that
    // placing the ban needed. Extending it, rewording it or citing a rule
    // stays open to every staff role.
    const nextExpiresAt =
      dto.banDays !== undefined ? banExpiryFromDays(dto.banDays) : undefined;
    const isShortening =
      nextExpiresAt !== undefined &&
      (ban.expiresAt === null || nextExpiresAt < ban.expiresAt);
    if (isShortening) {
      await this.assertMayLoosenBan(community, actorUserId, actorRole, ban);
    }

    // PRD-25. `makePermanent` is the second door onto a permanent bar, and it
    // no longer writes `expires_at = NULL` itself. Leaving it as a direct write
    // would have made the second signature a formality worth nothing: one
    // moderator bars for 30 days on the way out, then makes it forever in a
    // second call nobody has to countersign. It now proposes the same hold the
    // removal path opens, and the end date stays where it is until somebody
    // signs.
    //
    // A bar already permanent (every bar written before timed bars existed, and
    // every one that has been ratified) is left alone: it needs no second
    // signature, because it either got one or predates the requirement, and
    // re-proposing it would ask somebody to sign a decision already made.
    const isMakePermanentRequested =
      dto.makePermanent === true && ban.expiresAt !== null;
    if (
      isMakePermanentRequested &&
      !(await this.banRatifications.hasSecondEligibleSignatory(
        community.id,
        actorUserId,
      ))
    ) {
      // Refused up front, before anything is written. A community whose only
      // staff member is the person asking cannot make a bar permanent at all,
      // which is exactly the case the second signature exists for.
      throw communityRefusal('COMMUNITY_BAR_NO_SECOND_SIGNATORY');
    }

    const patch: Partial<CommunityBan> = {};

    if (nextExpiresAt !== undefined) {
      patch.expiresAt = nextExpiresAt;
    }

    if (dto.reason !== undefined) {
      patch.reason = dto.reason.trim() || null;
    }

    if (dto.ruleIndex !== undefined) {
      const snapshot = resolveRuleSnapshot(
        community.rules,
        community.rulesVersion,
        dto.ruleIndex,
      );
      if (!snapshot) {
        throw communityRefusal('COMMUNITY_BAN_RULE_STALE');
      }
      patch.ruleIndex = snapshot.ruleIndex;
      patch.ruleVersion = snapshot.ruleVersion;
      patch.ruleText = snapshot.ruleText;
    } else if (dto.clearRule) {
      patch.ruleIndex = null;
      patch.ruleVersion = null;
      patch.ruleText = null;
    }

    const hasColumnChange = Object.keys(patch).length > 0;
    if (!hasColumnChange && !isMakePermanentRequested) {
      throw communityRefusal(
        dto.makePermanent
          ? 'COMMUNITY_BAR_ALREADY_PERMANENT'
          : 'COMMUNITY_BAN_NOTHING_TO_CHANGE',
      );
    }

    if (hasColumnChange) {
      await this.bans.update({ id: ban.id }, patch);
    }
    const updated: CommunityBan = { ...ban, ...patch };

    const ratification = isMakePermanentRequested
      ? await this.banRatifications.proposePermanentBar({
          community,
          ban: updated,
          proposerUserId: actorUserId,
          reason: updated.reason,
        })
      : null;

    // Only a change to the ban's own columns is worth an audit row and a
    // message to the member. A proposal changes nothing they are serving, and
    // it writes its own governance entry inside `proposePermanentBar`.
    if (hasColumnChange) {
      await this.logBanUpdated(community.id, actorUserId, ban, updated);
      await this.notifyBanUpdated(community, updated);
    }

    // The hold this bar is waiting on, whether it was just proposed or was
    // already open before this edit. Reported either way so the panel never
    // shows a 30-day bar with no sign of the permanent one somebody asked for.
    let pendingHoldId = ratification?.id ?? null;
    if (pendingHoldId === null) {
      const pendingHoldIdByUserId =
        await this.banRatifications.pendingHoldIdsByTargetUser(community.id);
      pendingHoldId = pendingHoldIdByUserId.get(updated.userId) ?? null;
    }

    const memberRef = await new MemberLookup(this.profiles).byUserIds(
      [updated.userId],
      { inactive: 'include' },
    );
    return toCommunityBanDTO(
      updated,
      memberRef.get(updated.userId) ?? null,
      null,
      community.rulesVersion,
      new Date(),
      pendingHoldId,
    );
  }

  /**
   * Lift one ban (owner, co-owner or moderator). The row is deleted, which
   * every join path reads as "not barred". A ratified permanent bar or an
   * owner-placed ban is owner-level to lift (see `assertMayLoosenBan`).
   *
   * Lifting a ban does NOT put the member back on the roster. It reopens the
   * door; walking through it is still their decision, through the community's
   * ordinary join path and whatever review that path carries. This is the same
   * no-consent-less-roster-adds rule the invite path follows.
   */
  async liftBan(
    slug: string,
    actorUserId: string,
    memberSlug: string,
  ): Promise<{ ok: true }> {
    const { community, role: actorRole } = await resolveStaffCommunity(
      this.communities,
      this.members,
      slug,
      actorUserId,
      this.contentModeration,
    );

    const ban = await this.findBanOr404(community.id, memberSlug);
    // SEC-40. Lifting needs the rank that placing the ban needed.
    await this.assertMayLoosenBan(community, actorUserId, actorRole, ban);

    await this.bans.delete({ id: ban.id });
    // PRD-25. Close the door the hold left open. Without this a bar could be
    // lifted on Tuesday and made permanent on Wednesday by a second moderator
    // signing a hold nobody had told about the lift, which would re-bar
    // somebody a colleague had deliberately let back in.
    await this.banRatifications.withdrawPendingHold(community.id, ban.userId);
    await this.logBanLifted(community.id, actorUserId, ban);

    // ENG-486. The bar is gone; retire the ban-evasion signal it left behind
    // so a future applicant who is actually this member back again reads
    // clean against a ban that no longer exists. Emitted after the lift has
    // committed, best effort: a listener failure leaves one stale signal row
    // for a reviewer to judge on its merits, while a failure that rolled back
    // the lift would re-bar somebody this moderator just let back in.
    const reinstated: AccountReinstatedEvent = {
      userId: ban.userId,
      removalKind: RemovalKind.CommunityBan,
      communityId: community.id,
      reinstatedAt: new Date(),
    };
    this.eventEmitter.emit(ACCOUNT_REINSTATED, reinstated);

    return { ok: true };
  }

  /**
   * SEC-40. Lifting or shortening a ban needs the rank that placing it
   * needed. Any moderator used to be able to undo any ban, including a bar a
   * second signatory had made permanent and a ban the owner placed on a
   * moderator they removed, so one moderator could undo a control that took
   * two signatures or owner rank to set.
   *
   * Owner-level actors (owner, co-owner) pass every case. A moderator is
   * refused, each with its own reason code, when:
   *
   *  - the bar is permanent BECAUSE a second signatory ratified it
   *    (`RATIFIED_BAR_NEEDS_OWNER_LEVEL`). A permanent bar that predates the
   *    second signature was one moderator's to place and stays one
   *    moderator's to lift. Making a bar permanent still goes through the
   *    ratification hold, whoever asks.
   *  - an owner-level member placed the ban
   *    (`OWNER_PLACED_BAN_NEEDS_OWNER_LEVEL`). The ban row records who placed
   *    it and leaves out the role its target held, and removing a moderator
   *    or a co-owner is owner-level only (`CommunitiesService.removeMember`), so
   *    the placer's rank is the evidence on file. The placer's CURRENT rank is
   *    read: the community's owner of record, or an owner-level effective
   *    role. A placer who has since left or stepped down leaves an ordinary
   *    ban behind.
   *  - the ban is a permanent bar platform staff placed
   *    (`STAFF_PLACED_BAN_NEEDS_OWNER_LEVEL`), read off the placer's current
   *    platform role. An admin-console bar writes no ratification row, so
   *    this is what keeps it owner-level. The placer may still lift or
   *    shorten their own bar.
   *
   * Moderators keep full control of the bans they and their fellow
   * moderators placed.
   */
  private async assertMayLoosenBan(
    community: Community,
    actorUserId: string,
    actorRole: RosterRole,
    ban: CommunityBan,
  ): Promise<void> {
    if (isCommunityOwnerLevelRole(actorRole)) return;

    if (
      ban.expiresAt === null &&
      (await this.isRatifiedPermanentBar(community.id, ban))
    ) {
      throw new ForbiddenException({
        code: 'RATIFIED_BAR_NEEDS_OWNER_LEVEL',
        message:
          'A second signatory made this bar permanent, so only the owner or a co-owner can lift it or give it an end date.',
      });
    }

    if (await this.wasPlacedByOwnerLevel(community, ban)) {
      throw new ForbiddenException({
        code: 'OWNER_PLACED_BAN_NEEDS_OWNER_LEVEL',
        message:
          'The owner or a co-owner placed this ban, so only the owner or a co-owner can lift it or shorten it.',
      });
    }

    if (
      ban.expiresAt === null &&
      ban.bannedByUserId !== actorUserId &&
      (await this.wasPlacedByPlatformStaff(ban))
    ) {
      throw new ForbiddenException({
        code: 'STAFF_PLACED_BAN_NEEDS_OWNER_LEVEL',
        message:
          'Platform staff placed this ban, so only the owner or a co-owner can lift it or shorten it.',
      });
    }
  }

  /**
   * Whether a second signatory ratified a permanent bar on this member AFTER
   * the ban row in force was written. The time floor keeps a hold ratified
   * on an earlier, since-lifted ban from counting toward this one.
   */
  private async isRatifiedPermanentBar(
    communityId: string,
    ban: CommunityBan,
  ): Promise<boolean> {
    const ratifiedHoldCount = await this.ratifications.count({
      where: {
        communityId,
        targetUserId: ban.userId,
        status: CommunityBanRatificationStatus.Ratified,
        decidedAt: MoreThanOrEqual(ban.createdAt),
      },
    });
    return ratifiedHoldCount > 0;
  }

  /** Whether the member who placed this ban holds owner-level rank here now. */
  private async wasPlacedByOwnerLevel(
    community: Community,
    ban: CommunityBan,
  ): Promise<boolean> {
    if (ban.bannedByUserId === null) return false;
    if (ban.bannedByUserId === community.ownerId) return true;
    const placerRole = await loadEffectiveCommunityRole(
      this.members,
      community,
      ban.bannedByUserId,
    );
    return placerRole !== null && isCommunityOwnerLevelRole(placerRole);
  }

  /**
   * Whether platform staff (a platform Moderator or Admin) placed this ban.
   * A permanent bar written from the admin console carries no ratification
   * row and its placer is usually off the roster, so the placer's platform
   * role is the evidence that keeps it owner-level to lift.
   */
  private async wasPlacedByPlatformStaff(ban: CommunityBan): Promise<boolean> {
    if (ban.bannedByUserId === null) return false;
    const placer = await this.users.findOne({
      where: { id: ban.bannedByUserId },
      select: { id: true, role: true },
    });
    return (
      placer !== null &&
      (placer.role === UserRole.Moderator || placer.role === UserRole.Admin)
    );
  }

  /**
   * The ban on `memberSlug` in this community, or a 404.
   *
   * Resolved straight off `profiles`, not through `MemberLookup`, which
   * restricts to ACTIVE users: a banned member may well be suspended, and a
   * moderator must still be able to act on the community-level ban on them.
   */
  private async findBanOr404(
    communityId: string,
    memberSlug: string,
  ): Promise<CommunityBan> {
    const profile = await this.profiles.findOne({
      where: { slug: memberSlug },
      select: { userId: true },
    });
    const ban = profile
      ? await this.bans.findOne({
          where: { communityId, userId: profile.userId },
        })
      : null;
    if (!ban) {
      throw communityRefusal('COMMUNITY_BAN_NOT_FOUND');
    }
    return ban;
  }

  /**
   * Audit entries for a lift that has already committed: the community's own
   * governance log, plus the `mod_audit_logs` mirror that keeps the decision
   * inside the appeal path's reach.
   *
   * Own try/catch, the contract `CommunityOwnerOrphanService` and
   * `CommunityAutoFreezeService` both follow: the ban is already gone, and a
   * failed log write must not be reported to the moderator as a failed lift.
   */
  private async logBanLifted(
    communityId: string,
    actorUserId: string,
    ban: CommunityBan,
  ): Promise<void> {
    try {
      await this.governanceLog.log({
        communityId,
        actorUserId,
        action: GovernanceLogAction.BanLifted,
        targetUserId: ban.userId,
        metadata: {
          bannedAt: ban.createdAt.toISOString(),
          bannedByUserId: ban.bannedByUserId,
          banReason: ban.reason,
          banExpiresAt: ban.expiresAt?.toISOString() ?? null,
          ...(ban.ruleText !== null
            ? {
                ruleIndex: ban.ruleIndex,
                ruleVersion: ban.ruleVersion,
                ruleText: ban.ruleText,
              }
            : {}),
        },
      });
    } catch (error) {
      this.logger.warn(
        `Ban on user ${ban.userId} in community ${communityId} was lifted, but the governance log entry could not be written: ${String(error)}.`,
      );
    }
    await this.governanceLog.logModerationAudit({
      actorUserId,
      action: COMMUNITY_BAN_LIFTED_AUDIT_ACTION,
      targetUserId: ban.userId,
      note: ban.reason,
    });
  }

  /** The same pair of audit entries for a revision. */
  private async logBanUpdated(
    communityId: string,
    actorUserId: string,
    before: CommunityBan,
    after: CommunityBan,
  ): Promise<void> {
    try {
      await this.governanceLog.log({
        communityId,
        actorUserId,
        action: GovernanceLogAction.MemberBanned,
        targetUserId: after.userId,
        metadata: {
          revised: true,
          fromExpiresAt: before.expiresAt?.toISOString() ?? null,
          toExpiresAt: after.expiresAt?.toISOString() ?? null,
          reason: after.reason,
          ruleIndex: after.ruleIndex,
          ruleVersion: after.ruleVersion,
          ruleText: after.ruleText,
        },
      });
    } catch (error) {
      this.logger.warn(
        `Ban on user ${after.userId} in community ${communityId} was revised, but the governance log entry could not be written: ${String(error)}.`,
      );
    }
    await this.governanceLog.logModerationAudit({
      actorUserId,
      action: COMMUNITY_BAN_AUDIT_ACTION,
      targetUserId: after.userId,
      note: after.reason,
      duration: after.expiresAt ? after.expiresAt.toISOString() : null,
    });
  }

  /**
   * Tell the barred member their ban changed, carrying the reason, the new end
   * date where there is one, and the rule it rests on.
   *
   * Best effort, like every other notify helper in this module: the revision
   * has already committed and a send failure must never surface as a failed
   * edit. No `actorId` is passed, so the bell never names which moderator
   * acted, matching the original ban notification.
   */
  private async notifyBanUpdated(
    community: Community,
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
      );
    } catch {
      // Intentionally ignored: the revision already committed.
    }
  }
}
