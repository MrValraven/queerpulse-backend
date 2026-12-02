import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { reportBackgroundError } from '../common/report-background-error';
import {
  CONNECTION_ACCEPTED,
  CONNECTION_REQUESTED,
  ConnectionAcceptedEvent,
  ConnectionRequestedEvent,
} from '../connections/connection.events';
import {
  EVENT_COHOST_INVITED,
  EVENT_COMMUNITY_INVITE_RESPONDED,
  EVENT_COMMUNITY_INVITED,
  EVENT_INVITE_ACCEPTED,
  EVENT_INVITE_REQUEST_DECLINED,
  EVENT_INVITE_REQUESTED,
  EVENT_INVITED,
  EVENT_LINEUP_ANSWERED,
  EVENT_LINEUP_INVITED,
  EVENT_RSVPED,
  EVENT_WAITLIST_PROMOTED,
  EventCohostInvitedEvent,
  EventCommunityInviteRespondedEvent,
  EventCommunityInvitedEvent,
  EventInviteAcceptedEvent,
  EventInviteRequestDeclinedEvent,
  EventInviteRequestedEvent,
  EventInvitedEvent,
  EventLineupAnsweredEvent,
  EventLineupInvitedEvent,
  EventRsvpedEvent,
  EventWaitlistPromotedEvent,
} from '../events/event.events';
import {
  INVITE_ACCEPTED,
  InviteAcceptedEvent,
} from '../membership/membership.events';
import { SubprofileMember } from '../subprofiles/entities/subprofile-member.entity';
import { Subprofile } from '../subprofiles/entities/subprofile.entity';
import {
  SUBPROFILE_CREATOR_CHANGED,
  SUBPROFILE_DELETED,
  SUBPROFILE_ENDORSED,
  SUBPROFILE_FOLLOWED,
  SUBPROFILE_INVITE_ACCEPTED,
  SUBPROFILE_INVITED,
  SUBPROFILE_MEMBER_REMOVED,
  SubprofileCreatorChangedEvent,
  SubprofileDeletedEvent,
  SubprofileEndorsedEvent,
  SubprofileFollowedEvent,
  SubprofileInviteAcceptedEvent,
  SubprofileInvitedEvent,
  SubprofileMemberRemovedEvent,
} from '../subprofiles/subprofile.events';
import {
  SECURITY_NEW_SIGN_IN,
  SecurityNewSignInEvent,
} from '../auth/security.events';
import { Profile } from '../users/entities/profile.entity';
import { USER_PROMOTED, UserPromotedEvent } from '../users/user.events';
import { VOUCH_CREATED, VouchCreatedEvent } from '../vouch/vouch.events';
import { NotificationType } from './entities/notification.entity';
import { NotificationsService } from './notifications.service';

@Injectable()
export class NotificationsListener {
  private readonly logger = new Logger(NotificationsListener.name);

  constructor(
    private readonly notifications: NotificationsService,
    // Read-only — only used to resolve a persona's CURRENT co-owner roster on
    // `subprofile.invite.accepted` (to fan the join notification out to
    // everyone but the joiner). No write path here; the roster write itself
    // lives entirely in `SubprofileInvitesService`.
    @InjectRepository(SubprofileMember)
    private readonly subprofileMembers: Repository<SubprofileMember>,
    // Read-only, resolving the new creator's display name on
    // `subprofile.creator.changed` so the row reads "Ana is now the creator"
    // rather than a bare id. Already registered in `NotificationsModule` for
    // `NotificationsService`'s own actor resolution, so no module change is
    // needed to add this second injection point.
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
  ) {}

  // Every `create`/`createForRecipients` call below passes the acting member as
  // the trailing `actorId` argument so `NotificationsService` can suppress the
  // notification when that actor is blocked/muted by the recipient (see that
  // method's doc comment for why this is enforced at write time). The two
  // system-generated types — `PromotedToMember` and `WaitlistPromoted` — pass
  // no actor on purpose: they are the platform telling you about your own
  // status, with no member behind them to filter on.
  @OnEvent(CONNECTION_REQUESTED)
  async onConnectionRequested(e: ConnectionRequestedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.addresseeId,
        NotificationType.ConnectionRequest,
        { connectionId: e.connectionId, fromUserId: e.requesterId },
        e.requesterId,
      );
      if (e.introducedBy) {
        await this.notifications.create(
          e.introducedBy,
          NotificationType.IntroductionMade,
          {
            connectionId: e.connectionId,
            requesterId: e.requesterId,
            addresseeId: e.addresseeId,
          },
          e.requesterId,
        );
      }
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-connection-requested',
        error,
      );
    }
  }

  @OnEvent(CONNECTION_ACCEPTED)
  async onConnectionAccepted(e: ConnectionAcceptedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.requesterId,
        NotificationType.ConnectionAccepted,
        { connectionId: e.connectionId, byUserId: e.addresseeId },
        e.addresseeId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-connection-accepted',
        error,
      );
    }
  }

  @OnEvent(VOUCH_CREATED)
  async onVouchCreated(e: VouchCreatedEvent): Promise<void> {
    try {
      // The voucher's id rides in the payload only for a NAMED vouch, so an
      // anonymous vouch is never attributed in the bell or push (the row reads
      // as "Someone"), while the block/mute gate still fires: the `actorId`
      // argument is always the voucher. Same split `SafeSpaceVouch` uses.
      await this.notifications.create(
        e.voucheeId,
        NotificationType.VouchReceived,
        e.anonymous ? {} : { voucherId: e.voucherId },
        e.voucherId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-vouch-created',
        error,
      );
    }
  }

  @OnEvent(USER_PROMOTED)
  async onUserPromoted(e: UserPromotedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.userId,
        NotificationType.PromotedToMember,
        {},
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-user-promoted',
        error,
      );
    }
  }

  // New direct messages deliberately do NOT create a bell notification: the
  // Messages inbox (with its own unread count) is the sole surface for them.
  // Adding a `NewMessage` row per message duplicated that inbox and flooded the
  // bell on any active thread. The `NewMessage` enum value + its frontend
  // rendering stay for the demo-mode mock list; nothing writes it in live mode.

  @OnEvent(EVENT_INVITED)
  async onEventInvited(e: EventInvitedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.inviteeId,
        NotificationType.EventInvite,
        {
          source: 'event_invite',
          eventId: e.eventId,
          eventSlug: e.eventSlug,
          inviteId: e.inviteId,
          inviterId: e.inviterId,
        },
        e.inviterId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-event-invited',
        error,
      );
    }
  }

  // An invite-only event: the organisers decide, so each one gets a request
  // with the inviter as actor (block and mute apply through `actorId`).
  @OnEvent(EVENT_INVITE_REQUESTED)
  async onEventInviteRequested(e: EventInviteRequestedEvent): Promise<void> {
    try {
      await this.notifications.createForRecipients(
        e.organiserIds,
        NotificationType.EventInviteRequest,
        {
          source: 'member_invite_request',
          actorId: e.inviterId,
          eventSlug: e.eventSlug,
          eventTitle: e.eventTitle,
          inviteId: e.inviteId,
        },
        e.inviterId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-event-invite-requested',
        error,
      );
    }
  }

  // The host declined the request. The inviter hears it with no actor, so the
  // organiser who decided stays unnamed.
  @OnEvent(EVENT_INVITE_REQUEST_DECLINED)
  async onEventInviteRequestDeclined(
    e: EventInviteRequestDeclinedEvent,
  ): Promise<void> {
    try {
      await this.notifications.create(
        e.inviterId,
        NotificationType.EventInviteRequestDeclined,
        {
          source: 'member_invite_reply',
          eventSlug: e.eventSlug,
          eventTitle: e.eventTitle,
          inviteId: e.inviteId,
        },
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-event-invite-request-declined',
        error,
      );
    }
  }

  // The invitee said yes; the inviter hears it with the invitee as actor.
  @OnEvent(EVENT_INVITE_ACCEPTED)
  async onEventInviteAccepted(e: EventInviteAcceptedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.inviterId,
        NotificationType.EventInviteAccepted,
        {
          source: 'member_invite_reply',
          actorId: e.inviteeId,
          eventSlug: e.eventSlug,
          eventTitle: e.eventTitle,
          inviteId: e.inviteId,
        },
        e.inviteeId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-event-invite-accepted',
        error,
      );
    }
  }

  // Deep-links via `payload.source === 'cohost_invite'`: its own discriminator
  // so `sourceHrefFromPayload` (frontend) can route this to
  // `/gatherings/:slug/co-host-invite/:inviteId`, distinct from the plain
  // gathering page that `event`/`event_rsvp` notifications resolve to.
  @OnEvent(EVENT_COHOST_INVITED)
  async onEventCohostInvited(e: EventCohostInvitedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.inviteeId,
        NotificationType.EventCohostInvite,
        {
          source: 'cohost_invite',
          eventSlug: e.eventSlug,
          inviteId: e.inviteId,
        },
        e.inviterId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-event-cohost-invited',
        error,
      );
    }
  }

  // Lineup invites (2026-10-06). `source: 'lineup_invite'` routes the row to
  // the invite page (`/gatherings/:slug/lineup-invite/:inviteId`) on the
  // client; `inviteId` is the lineup row id. `actorId` names the inviting
  // organizer through `ACTOR_PAYLOAD_KEY` and stays off the client payload.
  @OnEvent(EVENT_LINEUP_INVITED)
  async onEventLineupInvited(e: EventLineupInvitedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.inviteeId,
        NotificationType.EventLineupInvite,
        {
          actorId: e.inviterId,
          source: 'lineup_invite',
          eventSlug: e.eventSlug,
          inviteId: e.entryId,
          role: e.role,
        },
        e.inviterId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-event-lineup-invited',
        error,
      );
    }
  }

  // The performer's answer reaches the organizer who invited them, with the
  // performer as actor, and opens the gathering's Manage page.
  @OnEvent(EVENT_LINEUP_ANSWERED)
  async onEventLineupAnswered(e: EventLineupAnsweredEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.recipientId,
        e.outcome === 'accepted'
          ? NotificationType.EventLineupAccepted
          : NotificationType.EventLineupDeclined,
        {
          actorId: e.performerId,
          source: 'lineup_reply',
          eventSlug: e.eventSlug,
          role: e.role,
        },
        e.performerId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-event-lineup-answered',
        error,
      );
    }
  }

  // Guest communities (2026-10-08). Every owner, co-owner and mod of the
  // invited community hears about it; `EventCommunitiesService` resolved
  // that roster and left the inviter out. `source: 'community_collab_invite'`
  // routes the row to `/collab-invites/:inviteId`. `actorId` names the
  // inviting organiser through `ACTOR_PAYLOAD_KEY`. A withheld (private) lead
  // arrives as null and its key stays off the payload.
  @OnEvent(EVENT_COMMUNITY_INVITED)
  async onEventCommunityInvited(
    invited: EventCommunityInvitedEvent,
  ): Promise<void> {
    try {
      if (!invited.recipientUserIds.length) return;
      await this.notifications.createForRecipients(
        invited.recipientUserIds,
        NotificationType.EventCommunityInvite,
        {
          actorId: invited.inviterId,
          source: 'community_collab_invite',
          inviteId: invited.inviteId,
          eventSlug: invited.eventSlug,
          eventTitle: invited.eventTitle,
          communitySlug: invited.communitySlug,
          communityName: invited.communityName,
          ...(invited.leadCommunityName
            ? { leadCommunityName: invited.leadCommunityName }
            : {}),
        },
        invited.inviterId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-event-community-invited',
        error,
      );
    }
  }

  // The guest team's answer reaches the gathering's organisers (host and
  // co-hosts, minus the responder), with the responder as actor. Opens the
  // gathering page on the client.
  @OnEvent(EVENT_COMMUNITY_INVITE_RESPONDED)
  async onEventCommunityInviteResponded(
    responded: EventCommunityInviteRespondedEvent,
  ): Promise<void> {
    try {
      if (!responded.recipientUserIds.length) return;
      await this.notifications.createForRecipients(
        responded.recipientUserIds,
        NotificationType.EventCommunityInviteResponse,
        {
          actorId: responded.responderId,
          source: 'community_collab_response',
          eventSlug: responded.eventSlug,
          eventTitle: responded.eventTitle,
          communitySlug: responded.communitySlug,
          communityName: responded.communityName,
          decision: responded.decision,
        },
        responded.responderId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-event-community-invite-responded',
        error,
      );
    }
  }

  @OnEvent(EVENT_WAITLIST_PROMOTED)
  async onWaitlistPromoted(e: EventWaitlistPromotedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.userId,
        NotificationType.WaitlistPromoted,
        { eventId: e.eventId, eventSlug: e.eventSlug },
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-waitlist-promoted',
        error,
      );
    }
  }

  @OnEvent(EVENT_RSVPED)
  async onEventRsvped(e: EventRsvpedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.hostId,
        NotificationType.EventRsvp,
        {
          actorId: e.rsvperId,
          source: 'event',
          eventId: e.eventId,
          eventSlug: e.eventSlug,
          eventTitle: e.eventTitle,
        },
        e.rsvperId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-event-rsvped',
        error,
      );
    }
  }

  @OnEvent(INVITE_ACCEPTED)
  async onInviteAccepted(e: InviteAcceptedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.inviterId,
        NotificationType.InviteAccepted,
        { actorId: e.newMemberId },
        e.newMemberId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-invite-accepted',
        error,
      );
    }
  }

  // The endorser and the follower stay out of the payload: the row names the
  // persona only, so the bell reads "someone endorsed <persona>".
  @OnEvent(SUBPROFILE_ENDORSED)
  async onSubprofileEndorsed(e: SubprofileEndorsedEvent): Promise<void> {
    try {
      const subprofileName = await this.subprofileNameOf(e.subprofileId);
      await this.notifications.create(
        e.ownerId,
        NotificationType.PersonaEndorsed,
        {
          subprofileId: e.subprofileId,
          ...(subprofileName ? { subprofileName } : {}),
        },
        e.endorserId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-subprofile-endorsed',
        error,
      );
    }
  }

  @OnEvent(SUBPROFILE_FOLLOWED)
  async onSubprofileFollowed(e: SubprofileFollowedEvent): Promise<void> {
    try {
      const subprofileName = await this.subprofileNameOf(e.subprofileId);
      await this.notifications.create(
        e.ownerId,
        NotificationType.PersonaFollowed,
        {
          subprofileId: e.subprofileId,
          ...(subprofileName ? { subprofileName } : {}),
        },
        e.followerId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-subprofile-followed',
        error,
      );
    }
  }

  @OnEvent(SUBPROFILE_INVITED)
  async onSubprofileInvited(e: SubprofileInvitedEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.invitedUserId,
        NotificationType.SubprofileInvite,
        {
          subprofileId: e.subprofileId,
          // Written under the key the allowlist forwards and the bell copy
          // interpolates.
          subprofileName: e.displayName,
          invitedByUserId: e.invitedByUserId,
        },
        e.invitedByUserId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-subprofile-invited',
        error,
      );
    }
  }

  // Fans out to every CURRENT co-owner of the persona except the member who
  // just joined — one batched roster query, one batched insert
  // (`createForRecipients`), regardless of how many co-owners there are.
  @OnEvent(SUBPROFILE_INVITE_ACCEPTED)
  async onSubprofileInviteAccepted(
    e: SubprofileInviteAcceptedEvent,
  ): Promise<void> {
    try {
      const members = await this.subprofileMembers.find({
        where: { subprofileId: e.subprofileId },
        select: { userId: true },
      });
      const recipientIds = members
        .map((member) => member.userId)
        .filter((userId) => userId !== e.joinedUserId);
      if (!recipientIds.length) {
        return;
      }
      // One name lookup for the whole fan-out, however many co-owners it has.
      const subprofileName = await this.subprofileNameOf(e.subprofileId);
      await this.notifications.createForRecipients(
        recipientIds,
        NotificationType.SubprofileCoOwnerJoined,
        {
          subprofileId: e.subprofileId,
          joinedUserId: e.joinedUserId,
          ...(subprofileName ? { subprofileName } : {}),
        },
        e.joinedUserId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-subprofile-invite-accepted',
        error,
      );
    }
  }

  // A persona's creator deleted it — tell every co-owner (the creator is
  // already excluded from `coOwnerIds` at the emit site). The persona row is
  // gone, so the payload carries its name for display; block/mute still applies
  // via the deleting creator as the actor.
  @OnEvent(SUBPROFILE_DELETED)
  async onSubprofileDeleted(e: SubprofileDeletedEvent): Promise<void> {
    try {
      if (!e.coOwnerIds.length) {
        return;
      }
      await this.notifications.createForRecipients(
        e.coOwnerIds,
        NotificationType.SubprofileDeleted,
        { subprofileName: e.displayName },
        e.deletedByUserId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-subprofile-deleted',
        error,
      );
    }
  }

  // A persona's creator removed a co-owner — tell that one member. Mirrors
  // `onSubprofileDeleted`: the persona still exists but is no longer theirs, so
  // the payload carries its name for display and the removing creator is the
  // actor (`removedByUserId`) so block/mute filtering applies.
  @OnEvent(SUBPROFILE_MEMBER_REMOVED)
  async onSubprofileMemberRemoved(
    e: SubprofileMemberRemovedEvent,
  ): Promise<void> {
    try {
      await this.notifications.createForRecipients(
        [e.removedUserId],
        NotificationType.SubprofileMemberRemoved,
        { subprofileName: e.displayName },
        e.removedByUserId,
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-subprofile-member-removed',
        error,
      );
    }
  }

  /**
   * A device this member has not signed in from before just signed in
   * (`AuthService.issueTokens`).
   *
   * NO ACTOR ARGUMENT, unlike almost everything above: there is no other member
   * involved, so there is nobody for the block/mute gate to filter on. The
   * member's own switch (`member_preferences.login_alerts_enabled`) is checked
   * at the emit site instead, which is why this handler applies no gate of its
   * own — if the event reached here, the member asked to hear about it.
   *
   * The payload is the whole alert: a coarse device name, when it happened, and
   * the session's family id. `source: 'security'` is what deep-links the row to
   * `/account/sessions`, the one place the member can end the session. Nothing
   * here is precise enough to identify a machine or to out anyone from a push
   * preview.
   */
  @OnEvent(SECURITY_NEW_SIGN_IN)
  async onSecurityNewSignIn(e: SecurityNewSignInEvent): Promise<void> {
    try {
      await this.notifications.create(
        e.userId,
        NotificationType.SecurityNewSignIn,
        {
          source: 'security',
          deviceLabel: e.deviceLabel,
          signedInAt: e.signedInAt.toISOString(),
          familyId: e.familyId,
        },
      );
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-security-new-sign-in',
        error,
      );
    }
  }

  /**
   * A persona's creator role transferred to its longest-standing remaining
   * co-owner (Phase 2, option A): the creator left, or their account was
   * erased. The orphan repair migrations (`1821500400000` and its rerun
   * `1821700000000`) hand orphaned personas over and send none.
   * `e.memberUserIds` is every remaining member, the successor included.
   *
   * NO ACTOR ARGUMENT, on purpose: the departing creator must never be able
   * to suppress this by a block or mute against any remaining member, and the
   * payload never names them either, keeping this focused on the role change
   * itself.
   *
   * ONE VALUE, TWO FAN-OUTS. The successor's own row carries `isYou: true` so
   * the client can render "You are now the creator of X"; every other
   * remaining member gets `isYou: false` and reads the successor's name
   * instead.
   */
  @OnEvent(SUBPROFILE_CREATOR_CHANGED)
  async onSubprofileCreatorChanged(
    e: SubprofileCreatorChangedEvent,
  ): Promise<void> {
    try {
      const successorProfile = await this.profiles.findOne({
        where: { userId: e.newCreatorUserId },
      });
      const newCreatorName = successorProfile
        ? `${successorProfile.firstName} ${successorProfile.lastName}`.trim()
        : 'Member';
      const otherMemberIds = e.memberUserIds.filter(
        (userId) => userId !== e.newCreatorUserId,
      );

      await this.notifications.createForRecipients(
        [e.newCreatorUserId],
        NotificationType.SubprofileCreatorChanged,
        {
          subprofileName: e.displayName,
          newCreatorName,
          isYou: true,
        },
      );

      if (otherMemberIds.length) {
        await this.notifications.createForRecipients(
          otherMemberIds,
          NotificationType.SubprofileCreatorChanged,
          {
            subprofileName: e.displayName,
            newCreatorName,
            isYou: false,
          },
        );
      }
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-on-subprofile-creator-changed',
        error,
      );
    }
  }

  /**
   * The persona's current display name, for the copy of the persona rows whose
   * domain events carry only an id. Read through the injected repository's
   * entity manager, so `NotificationsModule` needs no new registration.
   *
   * Every recipient of these rows owns or co-owns the persona, so its name is
   * already theirs to read. Best-effort: a persona gone by the time the event
   * lands, or a failed read (sent to `reportBackgroundError`), yields `null`, the payload
   * omits the field, and
   * the row falls back to its generic wording while still being delivered.
   */
  private async subprofileNameOf(subprofileId: string): Promise<string | null> {
    try {
      const subprofile = await this.subprofileMembers.manager.findOne(
        Subprofile,
        {
          where: { id: subprofileId },
          select: { id: true, displayName: true },
        },
      );
      return subprofile?.displayName ?? null;
    } catch (error) {
      reportBackgroundError(
        this.logger,
        'notifications-persona-name-read',
        error,
      );
      return null;
    }
  }
}
