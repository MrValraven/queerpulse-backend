import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ConnectionsService } from '../connections/connections.service';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile } from '../users/entities/profile.entity';
import { UserStatus } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import {
  CohostInviteDetailView,
  toCohostInviteDetailView,
} from './cohost-invite-response';
import { cohostInviteError } from './cohost-invite-errors';
import { CreateCohostInviteDto } from './dto/create-cohost-invite.dto';
import {
  EventCohostInvite,
  EventCohostInviteStatus,
} from './entities/event-cohost-invite.entity';
import { EventRsvp, RsvpStatus } from './entities/event-rsvp.entity';
import { Event, EventStatus } from './entities/event.entity';
import { areAttendeeCountsWithheld } from './event-response';
import { hasEnded } from './event-timing';
import { EVENT_COHOST_INVITED, EventCohostInvitedEvent } from './event.events';
import { EventsService } from './events.service';

// Columns RETURNING (*) surfaces for a freshly-inserted invite row. Postgres
// returns snake_case columns here, mirroring EventInvitesService's
// InsertedInviteRow shape.
interface InsertedCohostInviteRow {
  id: string;
}

// SEC-117: one sentence per "nothing here" answer, so a hidden member and a
// hidden invite read exactly like the unknown ones.
const MEMBER_NOT_FOUND_MESSAGE = 'Member not found';
const INVITE_NOT_FOUND_MESSAGE = 'Invite not found';

@Injectable()
export class EventCohostInvitesService {
  constructor(
    @InjectRepository(EventCohostInvite)
    private readonly invites: Repository<EventCohostInvite>,
    @InjectRepository(Event) private readonly events: Repository<Event>,
    @InjectRepository(EventRsvp)
    private readonly rsvps: Repository<EventRsvp>,
    @InjectRepository(Profile)
    private readonly profiles: Repository<Profile>,
    private readonly usersService: UsersService,
    private readonly eventsService: EventsService,
    private readonly connectionsService: ConnectionsService,
    private readonly eventEmitter: EventEmitter2,
    // SEC-117: no invite crosses a block, in either direction.
    private readonly blockFilter: BlockFilterService,
  ) {}

  async createInvite(
    slug: string,
    inviterId: string,
    dto: CreateCohostInviteDto,
  ): Promise<{ id: string; status: EventCohostInviteStatus }> {
    const event = await this.events.findOne({ where: { slug } });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    if (!(await this.eventsService.isOrganizer(event.id, inviterId))) {
      throw new ForbiddenException('Only the host or a co-host can invite');
    }
    await this.assertEventTakesCohosts(event);
    const inviteeProfile = await this.profiles.findOne({
      where: { slug: dto.inviteeSlug },
    });
    if (!inviteeProfile) {
      throw new NotFoundException(MEMBER_NOT_FOUND_MESSAGE);
    }
    if (inviteeProfile.userId === inviterId) {
      throw new BadRequestException('You cannot invite yourself');
    }
    // SEC-117: a suspended or deactivated member, and a member blocked
    // either way with the inviter or the host, get the very answer an
    // unknown slug gets. A distinct refusal for either would tell any
    // organiser that a member is suspended, or that a block exists, which is
    // the oracle SEC-19 closed for connections.
    const inviteeUser = await this.usersService.findById(inviteeProfile.userId);
    if (
      !inviteeUser ||
      inviteeUser.status !== UserStatus.Active ||
      (await this.isBlockedWithOrganisers(
        event,
        inviterId,
        inviteeProfile.userId,
      ))
    ) {
      throw new NotFoundException(MEMBER_NOT_FOUND_MESSAGE);
    }
    // Checked after the answers above, so a hidden member never reaches a
    // roster answer. The roster itself is shown on the event page, so naming
    // it here tells the organiser nothing new.
    if (inviteeProfile.userId === event.hostId) {
      throw cohostInviteError('cohost_invite_invitee_is_host');
    }
    if (await this.eventsService.isOrganizer(event.id, inviteeProfile.userId)) {
      throw cohostInviteError('cohost_invite_already_cohost');
    }

    const result = await this.invites
      .createQueryBuilder()
      .insert()
      .into(EventCohostInvite)
      .values({
        eventId: event.id,
        inviterId,
        inviteeId: inviteeProfile.userId,
        role: dto.role,
        commitment: dto.commitment,
        message: dto.message ?? null,
        replyByDate: dto.replyByDate ? new Date(dto.replyByDate) : null,
        status: EventCohostInviteStatus.Pending,
      })
      .orIgnore()
      .returning('*')
      .execute();

    const insertedRows = (result.raw as InsertedCohostInviteRow[]) ?? [];
    const inserted = insertedRows[0];
    if (!inserted) {
      throw cohostInviteError('cohost_invite_already_pending');
    }

    this.eventEmitter.emit(EVENT_COHOST_INVITED, {
      eventId: event.id,
      eventSlug: event.slug,
      inviteId: inserted.id,
      inviterId,
      inviteeId: inviteeProfile.userId,
    } satisfies EventCohostInvitedEvent);

    return { id: inserted.id, status: EventCohostInviteStatus.Pending };
  }

  async getById(id: string, viewerId: string): Promise<CohostInviteDetailView> {
    const invite = await this.invites.findOne({ where: { id } });
    if (!invite) {
      throw new NotFoundException(INVITE_NOT_FOUND_MESSAGE);
    }
    if (invite.inviterId !== viewerId && invite.inviteeId !== viewerId) {
      throw new ForbiddenException('This invite is not visible to you');
    }
    const event = await this.events.findOne({
      where: { id: invite.eventId },
    });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    const isCountWithheld = await this.isAttendeeCountWithheldFor(
      event,
      viewerId,
    );
    const [
      inviter,
      goingCount,
      waitlistCount,
      mutualCounts,
      hostedEventsCount,
    ] = await Promise.all([
      this.profiles.findOne({ where: { userId: invite.inviterId } }),
      isCountWithheld
        ? null
        : this.rsvps.count({
            where: { eventId: event.id, status: RsvpStatus.Going },
          }),
      isCountWithheld
        ? null
        : this.rsvps.count({
            where: { eventId: event.id, status: RsvpStatus.Waitlisted },
          }),
      this.connectionsService.visibleMutualCountsByUserIds(invite.inviteeId, [
        invite.inviterId,
      ]),
      this.events.count({
        where: { hostId: invite.inviterId, status: EventStatus.Published },
      }),
    ]);
    if (!inviter) {
      throw new NotFoundException('Inviter not found');
    }
    return toCohostInviteDetailView(
      invite,
      event,
      inviter,
      goingCount,
      waitlistCount,
      hostedEventsCount,
      mutualCounts.get(invite.inviterId) ?? 0,
    );
  }

  async respond(
    id: string,
    userId: string,
    action: 'accept' | 'decline',
  ): Promise<{ id: string; status: EventCohostInviteStatus }> {
    const invite = await this.invites.findOne({ where: { id } });
    if (!invite) {
      throw new NotFoundException(INVITE_NOT_FOUND_MESSAGE);
    }
    if (invite.inviteeId !== userId) {
      throw new ForbiddenException('This invite is not addressed to you');
    }
    if (invite.status !== EventCohostInviteStatus.Pending) {
      throw new ConflictException('This invite has already been answered');
    }
    // SEC-117: accepting re-checks what sending checked, since the invite
    // may have waited a while. Declining stays open: clearing an invite off
    // your own list is always yours to do.
    if (action === 'accept') {
      await this.assertStillAcceptable(invite);
    }
    invite.status =
      action === 'accept'
        ? EventCohostInviteStatus.Accepted
        : EventCohostInviteStatus.Declined;
    // ONE transaction for both writes. Accepting used to save the invite and
    // then insert the roster row separately, so a failure in between left an
    // `accepted` invite with no `event_cohosts` row — and because a non-pending
    // invite 409s above, the invitee could never retry their way out of it.
    // The roster insert is idempotent (`orIgnore`), so a retry after a rollback
    // is safe.
    const saved = await this.invites.manager.transaction(async (manager) => {
      const persisted = await manager.save(EventCohostInvite, invite);
      if (action === 'accept') {
        await this.eventsService.addCohostByUserId(
          invite.eventId,
          invite.inviteeId,
          manager,
        );
      }
      return persisted;
    });
    return { id: saved.id, status: saved.status };
  }

  // --- internals ---

  /** A cancelled, taken down or finished event takes no new co-hosts. Each
   *  answers with a code that names it. */
  private async assertEventTakesCohosts(event: Event): Promise<void> {
    if (event.status === EventStatus.Cancelled) {
      throw cohostInviteError('cohost_invite_event_cancelled');
    }
    if (await this.eventsService.isTakenDown(event.id)) {
      throw cohostInviteError('cohost_invite_event_taken_down');
    }
    if (hasEnded(event)) {
      throw cohostInviteError('cohost_invite_event_ended');
    }
  }

  /** A block either way between the invitee and the inviter, or the invitee
   *  and the host when a co-host sent the invite. A co-host seat works
   *  beside the host, so a block with either one rules it out. */
  private async isBlockedWithOrganisers(
    event: Event,
    inviterId: string,
    inviteeId: string,
  ): Promise<boolean> {
    if (await this.blockFilter.isBlockedEitherWay(inviterId, inviteeId)) {
      return true;
    }
    if (event.hostId === null || event.hostId === inviterId) return false;
    return this.blockFilter.isBlockedEitherWay(event.hostId, inviteeId);
  }

  /**
   * The accept-time recheck. A block that appeared since the invite was sent
   * answers exactly like an invite that does not exist, so accepting never
   * reveals it. A gone event answers the same way. A cancelled, taken down
   * or finished event names its state.
   */
  private async assertStillAcceptable(
    invite: EventCohostInvite,
  ): Promise<void> {
    const event = await this.events.findOne({
      where: { id: invite.eventId },
    });
    if (
      !event ||
      (await this.isBlockedWithOrganisers(
        event,
        invite.inviterId,
        invite.inviteeId,
      ))
    ) {
      throw new NotFoundException(INVITE_NOT_FOUND_MESSAGE);
    }
    await this.assertEventTakesCohosts(event);
  }

  /** The `Event.showAttendeeCount` gate for the invite detail. The invitee is
   *  not an organiser until they accept, and still reads the invite after a
   *  decline, expiry or revoke, so a hidden tally stays hidden from them. The
   *  organiser lookup runs only when the host hid the count. */
  private async isAttendeeCountWithheldFor(
    event: Event,
    viewerId: string,
  ): Promise<boolean> {
    if (event.showAttendeeCount) return false;
    const isOrganizerViewing =
      event.hostId === viewerId ||
      (await this.eventsService.isOrganizer(event.id, viewerId));
    return areAttendeeCountsWithheld(event, isOrganizerViewing);
  }
}
