import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource, EntityManager, In, MoreThan, Repository } from 'typeorm';
import { ConnectionsService } from '../connections/connections.service';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile } from '../users/entities/profile.entity';
import type { AcceptInviteDetailsDto } from './dto/accept-invite-details.dto';
import type { UpdateRsvpDetailsDto } from './dto/update-rsvp-details.dto';
import {
  EVENT_INVITE_ACCEPTED,
  EVENT_RSVPED,
  EVENT_WAITLIST_PROMOTED,
  EventInviteAcceptedEvent,
  EventRsvpedEvent,
  EventWaitlistPromotedEvent,
} from './event.events';
import { EventCapacityAlertsService } from './event-capacity-alerts.service';
import { RsvpDetailsView, toRsvpDetailsView } from './event-response';
import { EventAudienceGateService } from './event-audience-gate.service';
import { EventBan } from './entities/event-ban.entity';
import { EventCohost } from './entities/event-cohost.entity';
import {
  EventInvite,
  EventInviteSource,
  EventInviteStatus,
  OPEN_MEMBER_INVITE_STATUSES,
} from './entities/event-invite.entity';
import {
  EventRsvp,
  RsvpDetailsVisibility,
  RsvpStatus,
} from './entities/event-rsvp.entity';
import { Event, EventStatus, EventVisibility } from './entities/event.entity';
import { hasEnded } from './event-timing';
import {
  assertRsvpsOpen,
  MAX_RSVP_GUESTS,
  RSVP_GUEST_CAP_MESSAGE,
} from './gathering-extras';

/**
 * F61, the space rule by effective role: the host picked a waitlisted member
 * who no longer holds a role in the space leading the event, so the manual
 * promote refuses them. Their waitlist place stays, so a rejoin lets either
 * promote seat them later.
 */
export const WAITLIST_MEMBER_OUTSIDE_SPACE = 'WAITLIST_MEMBER_OUTSIDE_SPACE';

/** What an RSVP resolved to, as every RSVP route answers it. */
export interface RsvpResult {
  status: RsvpStatus;
  waitlistPosition: number | null;
}

/** A member invite this RSVP just answered, and who sent it. */
interface AcceptedMemberInvite {
  inviteId: string;
  inviterId: string;
}

/** One RSVP's result plus what its post-commit emits need, carried out of
 *  the transaction so nothing is announced before it commits. */
interface RsvpOutcome {
  result: RsvpResult;
  eventId: string;
  promoted: string[];
  notifyHost: boolean;
  hostId: string | null;
  eventSlug: string;
  eventTitle: string;
  eventVisibility: EventVisibility;
  // The member invite this RSVP accepted. `keepInviterNoticeIfVisible`
  // clears it inside the transaction when the inviter may not hear about it
  // (spec decision 7); what is left is announced after commit.
  acceptedMemberInvite: AcceptedMemberInvite | null;
  // The caller's RSVP visibility before this RSVP, NULL for a first RSVP.
  priorVisibility: RsvpDetailsVisibility | null;
}

// Raw row shape from the unlimited-capacity promotion UPDATE's RETURNING
// clause — column names are the actual (snake_case) DB columns, not the
// entity's camelCase.
interface PromotedRsvpRow {
  user_id: string;
}

// Raw RETURNING row of the invite auto-accept, in snake_case column names.
interface AcceptedInviteRow {
  id: string;
  inviter_id: string;
  source: EventInviteSource;
}

/** One occurrence's cancel result, carried back out of the series transaction
 *  so the promotion notices can be emitted after it commits. */
interface CancelledRsvpOutcome {
  eventId: string;
  eventSlug: string;
  promoted: string[];
  seriesId: string | null;
  seriesIndex: number | null;
}

@Injectable()
export class RsvpService {
  // One wording for every way of trying to give up the host's own seat
  // (stepping down to maybe, cancelling, being removed), so the client can
  // show the same explanation whichever button led there.
  private static readonly HOST_ALWAYS_GOING_MESSAGE =
    'The host is always going to their own event';

  constructor(
    private readonly dataSource: DataSource,
    private readonly eventEmitter: EventEmitter2,
    private readonly audienceGate: EventAudienceGateService,
    // Resolves a host/co-host's target-member `slug` (what the manage-
    // attendees UI has) to the `userId` an `EventRsvp` row is keyed by — see
    // `removeAttendee`/`promoteAttendee`. `UsersModule` (imported by
    // `EventsModule`) exports `TypeOrmModule`, so this repository is already
    // in scope with no module change.
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    // Plain (non-transactional) repos for `updateRsvpDetails` below. Most of
    // what it writes (every answer other than a guest-count raise, plus a
    // lowered or unchanged guest count) never touches capacity/waitlist
    // ordering, so it reads and saves through these with no lock. A RAISE is a
    // capacity change (ENG-431) and takes the same `pessimistic_write` event
    // lock every other capacity write in this service takes, via its own
    // `dataSource.transaction`: see `raiseGuestCountAndSave` below.
    @InjectRepository(Event) private readonly events: Repository<Event>,
    @InjectRepository(EventRsvp) private readonly rsvps: Repository<EventRsvp>,
    // LOC-08. A block was honoured when RENDERING an attendee list and never
    // checked on the way IN, so someone a member had blocked could still walk
    // onto their gathering's roster and simply not appear in the list they
    // were standing next to. Checked in `assertHostNotBlocked` now, in both
    // directions, and answered like a missing event (SEC-111).
    private readonly blockFilter: BlockFilterService,
    // "Last few spots" (PRD-18). Called post-commit whenever a seat is taken or
    // freed. Owns its own at-most-once claim and swallows its own failures, so
    // an alert can never fail somebody's RSVP.
    private readonly capacityAlerts: EventCapacityAlertsService,
    // Spec decision 7: an inviter hears that their member invite was accepted
    // under `connections` visibility only while the two are still connected.
    private readonly connectionsService: ConnectionsService,
  ) {}

  async rsvp(
    slug: string,
    userId: string,
    status: 'going' | 'maybe',
  ): Promise<RsvpResult> {
    const outcome = await this.dataSource.transaction(async (manager) => {
      const rsvpOutcome = await this.rsvpInManager(
        manager,
        slug,
        userId,
        status,
      );
      // A direct RSVP that answered a member invite keeps the visibility the
      // row already had. A first RSVP has none yet, and NULL reads as
      // everyone.
      return this.keepInviterNoticeIfVisible(
        rsvpOutcome,
        userId,
        rsvpOutcome.priorVisibility,
      );
    });
    this.emitRsvpOutcome(outcome, userId);
    return outcome.result;
  }

  /**
   * An invitee accepting an invite from My Events or the event page: the RSVP
   * and the details they filled in commit together or not at all, so a
   * failed details write never leaves a bare RSVP behind.
   *
   * The RSVP runs first so the event lock is always taken before the invite
   * is read, the same order every other write on this event uses. That RSVP
   * flips the caller's pending invite to accepted; an invite that did not
   * flip (withdrawn, declined, or for another event) was no longer open, and
   * the whole transaction rolls back with a 409.
   */
  async acceptInviteRsvp(
    slug: string,
    userId: string,
    inviteId: string,
    details: AcceptInviteDetailsDto,
  ): Promise<RsvpResult> {
    const outcome = await this.dataSource.transaction(async (manager) => {
      const rsvpOutcome = await this.rsvpInManager(
        manager,
        slug,
        userId,
        'going',
      );
      const invite = await manager.findOne(EventInvite, {
        where: { id: inviteId, inviteeId: userId },
      });
      if (
        !invite ||
        invite.status !== EventInviteStatus.Accepted ||
        invite.eventId !== rsvpOutcome.eventId
      ) {
        throw new ConflictException('This invite is no longer open');
      }
      await manager.update(
        EventRsvp,
        { eventId: rsvpOutcome.eventId, userId },
        this.rsvpDetailsPatch(details),
      );
      // The inviter hears about the accept by the visibility chosen on it.
      return this.keepInviterNoticeIfVisible(
        rsvpOutcome,
        userId,
        details.visibility,
      );
    });
    this.emitRsvpOutcome(outcome, userId);
    return outcome.result;
  }

  /**
   * Spec decision 7: the member who sent the invite hears it was accepted
   * when the invitee lets them see it. `everyone` (or NULL, which reads as
   * everyone) always tells them, `connections` tells them only while the two
   * are still accepted connections, and `justMe` never does. Host invites
   * carry no notice at all.
   */
  private async keepInviterNoticeIfVisible(
    outcome: RsvpOutcome,
    inviteeId: string,
    visibility: RsvpDetailsVisibility | null,
  ): Promise<RsvpOutcome> {
    const accepted = outcome.acceptedMemberInvite;
    if (accepted === null) {
      return outcome;
    }
    const hidden = { ...outcome, acceptedMemberInvite: null };
    if (visibility === 'justMe') {
      return hidden;
    }
    if (visibility === 'connections') {
      const isConnected = await this.connectionsService.areConnected(
        accepted.inviterId,
        inviteeId,
      );
      return isConnected ? outcome : hidden;
    }
    return outcome;
  }

  // The body of an RSVP, run on the caller's transaction so `rsvp` and
  // `acceptInviteRsvp` share one set of rules. Emits nothing itself: the
  // caller hands the outcome to `emitRsvpOutcome` once the transaction has
  // committed.
  private async rsvpInManager(
    manager: EntityManager,
    slug: string,
    userId: string,
    status: 'going' | 'maybe',
  ): Promise<RsvpOutcome> {
    const event = await manager.findOne(Event, {
      where: { slug },
      lock: { mode: 'pessimistic_write' },
    });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    // SEC-111: ahead of every other answer, so a blocked member never learns
    // the event's status, schedule or cutoff either.
    await this.assertHostNotBlocked(manager, event, userId);
    if (event.status !== EventStatus.Published) {
      throw new BadRequestException('Event is not open for RSVPs');
    }
    // A gathering that has already happened takes no more RSVPs (PRD-183).
    // Nothing checked the clock here, so the roster kept growing after the
    // night: a member reading a past gathering's page could still press the
    // button, the host's door list gained a name nobody saw, and the seat
    // count for an event that is over went up. `hasEnded` reads `endAt` when
    // the host set one and falls back to `startAt`, so a gathering with no
    // stated end closes at its start time rather than staying open forever.
    if (hasEnded(event)) {
      throw new BadRequestException('This event has already happened');
    }
    const isOrganizer = await this.assertMayRsvp(manager, event, userId);
    // The HOST (never a co-host, who RSVPs like anyone else) always holds
    // a 'going' seat on their own gathering: `EventsService.create` gives
    // them one. 'maybe' would hand that seat back, so it is refused, and
    // 'going' below skips the capacity check and the waitlist entirely.
    const isHost = event.hostId === userId;
    if (isHost && status === 'maybe') {
      throw new BadRequestException(RsvpService.HOST_ALWAYS_GOING_MESSAGE);
    }

    const rsvpRepo = manager.getRepository(EventRsvp);
    const existing = await rsvpRepo.findOne({
      where: { eventId: event.id, userId },
    });

    // The host's RSVP cutoff (create-gathering v2). Once it passes, nobody
    // new joins the roster: no first RSVP, no revived cancelled one, and no
    // step up to going from maybe or from the waitlist, both of which claim
    // a seat the host has already stopped counting on. A member already
    // holding a live RSVP can still step DOWN to maybe or re-press what they
    // already hold, and cancelling runs through its own method. Organisers
    // are exempt, like every other host action on their own gathering.
    const holdsLiveRsvp = existing
      ? existing.status !== RsvpStatus.Cancelled
      : false;
    const isStepUpToGoing =
      status === 'going' &&
      (existing?.status === RsvpStatus.Maybe ||
        existing?.status === RsvpStatus.Waitlisted);
    if (!isOrganizer && (!holdsLiveRsvp || isStepUpToGoing)) {
      assertRsvpsOpen(event);
    }

    // Notify the host only on a member's *first* RSVP to this event (no row
    // yet, or a previously cancelled one being revived) — never on a
    // going↔maybe toggle of a live row, which would spam the host. A host
    // RSVPing to their own event notifies no one.
    // A NULL `hostId` is a gathering whose host erased their account
    // (`SetNullContentAuthorFksOnUserErasure1794610000000`): there is
    // nobody left to tell, so the notify path is skipped entirely.
    const notifyHost =
      event.hostId !== null &&
      event.hostId !== userId &&
      (!existing || existing.status === RsvpStatus.Cancelled);
    const hostRsvp = {
      notifyHost,
      hostId: event.hostId,
      eventSlug: event.slug,
      // Carried through `outcome` so the post-commit EVENT_RSVPED emit can
      // title + visibility-gate the profile activity row (see event.events.ts).
      eventTitle: event.title,
      eventVisibility: event.visibility,
      // Read before the write below, which never touches visibility.
      priorVisibility: existing?.visibility ?? null,
    };

    if (status === 'maybe') {
      // Stepping down from 'going' to 'maybe' frees a seat — pull the waitlist
      // up just as a cancellation would.
      const wasGoing = existing?.status === RsvpStatus.Going;
      await this.persistRsvp(rsvpRepo, existing, event.id, userId, {
        status: RsvpStatus.Maybe,
        waitlistPosition: null,
      });
      const acceptedMemberInvite = await this.acceptPendingInvite(
        manager,
        event.id,
        userId,
      );
      const promoted = wasGoing
        ? await this.promoteWaitlist(manager, event)
        : [];
      return {
        result: { status: RsvpStatus.Maybe, waitlistPosition: null },
        eventId: event.id,
        promoted,
        ...hostRsvp,
        acceptedMemberInvite,
      };
    }

    // 'going' — apply capacity → waitlist.
    //
    // SEATS, NOT ROWS (LOC-07). `guest_count` is the extra people an
    // attendee said they are bringing, and it never counted against
    // capacity: a 20-seat gathering where ten members each brought a
    // plus-one reported ten free seats while thirty people arrived. The
    // capacity check now measures the same number the response reports as
    // `seatsTaken`: one seat per going member, plus their declared guests.
    const seatsTaken = await this.goingSeatCount(rsvpRepo, event.id);
    // An existing 'going' row for this user shouldn't count against
    // capacity — neither their own seat nor the guests they already
    // declared, which are about to be re-counted below.
    const alreadyGoing = existing?.status === RsvpStatus.Going;
    const mySeats = 1 + (existing?.guestCount ?? 0);
    const effectiveSeats = alreadyGoing ? seatsTaken - mySeats : seatsTaken;

    let resolved: RsvpStatus;
    let waitlistPosition: number | null = null;

    // The host is exempt: their seat is theirs by right of running the
    // gathering, so they are seated even on a full roster (a host whose
    // row was lost, or who reached here from an older gathering made before
    // hosts were seated automatically) and are never waitlisted or turned
    // away by the "Allow waitlist" toggle below.
    if (
      !isHost &&
      event.capacity !== null &&
      effectiveSeats + mySeats > event.capacity
    ) {
      // Full. A re-RSVP by someone already waitlisted keeps their spot — never
      // send them to the back of the line for pressing the button again.
      if (existing?.status === RsvpStatus.Waitlisted) {
        // Nothing is written for a re-press, but a pending invite still
        // counts as answered, so accepting one from here stays possible.
        const acceptedMemberInvite = await this.acceptPendingInvite(
          manager,
          event.id,
          userId,
        );
        return {
          result: {
            status: RsvpStatus.Waitlisted,
            waitlistPosition: existing.waitlistPosition,
          },
          eventId: event.id,
          promoted: [] as string[],
          // Already waitlisted — `notifyHost` is already false here (existing
          // row), so re-pressing the button never re-notifies the host.
          ...hostRsvp,
          acceptedMemberInvite,
        };
      }
      // The host turned off the manage-dashboard "Allow waitlist" toggle
      // (`Event.allowWaitlist`) — a full event stays full rather than
      // silently enqueueing someone the host doesn't want to run a
      // waitlist for. Strictly `=== false` (not falsy): a row loaded before
      // this column existed, or a test/mock fixture that never sets it,
      // must keep the historical "always waitlist" behavior rather than
      // silently start rejecting.
      if (event.allowWaitlist === false) {
        throw new BadRequestException('This event is full');
      }
      resolved = RsvpStatus.Waitlisted;
      const maxPos = await rsvpRepo
        .createQueryBuilder('r')
        .select('MAX(r.waitlist_position)', 'max')
        .where('r.event_id = :id AND r.status = :s', {
          id: event.id,
          s: RsvpStatus.Waitlisted,
        })
        .getRawOne<{ max: number | null }>();
      waitlistPosition = (maxPos?.max ?? 0) + 1;
    } else {
      resolved = RsvpStatus.Going;
    }

    await this.persistRsvp(rsvpRepo, existing, event.id, userId, {
      status: resolved,
      waitlistPosition,
    });
    const acceptedMemberInvite = await this.acceptPendingInvite(
      manager,
      event.id,
      userId,
    );
    return {
      result: { status: resolved, waitlistPosition },
      eventId: event.id,
      promoted: [] as string[],
      ...hostRsvp,
      acceptedMemberInvite,
    };
  }

  // The post-commit half of an RSVP: waitlist promotions, the "last few
  // spots" check and the host's notice. Never called before the transaction
  // that produced `outcome` has committed.
  private emitRsvpOutcome(outcome: RsvpOutcome, userId: string): void {
    this.emitPromotions(outcome.eventId, outcome.eventSlug, outcome.promoted);
    // A seat was taken (going) or handed back (maybe), so the gathering may
    // have just crossed into its last few spots, or back out of them. After
    // commit, and deliberately not awaited: the member's RSVP is done, and this
    // is a side effect that reads its own committed truth.
    void this.capacityAlerts.onSeatsChanged(outcome.eventId);
    // After commit (a mid-transaction emit would survive a rollback): tell the
    // host someone RSVPed. Fire-and-forget on the same bus as the waitlist
    // promotions above; the listener writes + pushes the notification.
    if (outcome.notifyHost && outcome.hostId !== null) {
      this.eventEmitter.emit(EVENT_RSVPED, {
        eventId: outcome.eventId,
        eventSlug: outcome.eventSlug,
        hostId: outcome.hostId,
        rsvperId: userId,
        eventTitle: outcome.eventTitle,
        eventVisibility: outcome.eventVisibility,
      } satisfies EventRsvpedEvent);
    }
    // After commit: tell the member who sent the invite this RSVP answered.
    // Set only when spec decision 7 lets them see it.
    const accepted = outcome.acceptedMemberInvite;
    if (accepted !== null) {
      this.eventEmitter.emit(EVENT_INVITE_ACCEPTED, {
        eventId: outcome.eventId,
        eventSlug: outcome.eventSlug,
        eventTitle: outcome.eventTitle,
        inviteId: accepted.inviteId,
        inviterId: accepted.inviterId,
        inviteeId: userId,
      } satisfies EventInviteAcceptedEvent);
    }
  }

  /**
   * `scope` (MSG-10) — for an occurrence that belongs to a series, `'future'`
   * also cancels the CALLER'S OWN RSVP (never anyone else's) on every later
   * occurrence in the series, exactly mirroring the demo prototype's
   * "leave whole series" choice (`SeriesScopeModal`, queerpulse FE) with a
   * real backend behind it. `'this'` (the default) is unchanged prior
   * behavior — cancels only this one event's RSVP.
   */
  async cancelRsvp(
    slug: string,
    userId: string,
    scope: 'this' | 'future' = 'this',
  ): Promise<{ ok: true }> {
    // ONE transaction for the whole series. Each occurrence used to get its
    // own, so a throw part-way through a `'future'` cancel left the member
    // still on the roster for the rest of the series (and any waitlist
    // promotions those cancels had already triggered stood), with an error and
    // no way to tell which occurrences went through. Siblings are locked in
    // `seriesIndex` order so two members leaving the same series concurrently
    // take the row locks in the same order rather than deadlocking.
    const outcomes = await this.dataSource.transaction(async (manager) => {
      const results: CancelledRsvpOutcome[] = [];
      // The occurrence the member pressed "cancel" on is refused outright
      // when they host it. Later siblings only KEEP the host's seat: a series
      // is normally one host's throughout, so the primary throw already
      // covers them, but a co-host who inherited one date after the original
      // host's account was erased can still be an ordinary attendee of the
      // rest, and leaving those should not fail on the one date they now run.
      const primary = await this.cancelRsvpOne(manager, slug, userId, 'reject');
      results.push(primary);
      if (
        scope === 'future' &&
        primary.seriesId &&
        primary.seriesIndex !== null
      ) {
        const siblings = await manager.find(Event, {
          where: {
            seriesId: primary.seriesId,
            seriesIndex: MoreThan(primary.seriesIndex),
          },
          order: { seriesIndex: 'ASC' },
        });
        for (const sibling of siblings) {
          results.push(
            await this.cancelRsvpOne(manager, sibling.slug, userId, 'keep'),
          );
        }
      }
      return results;
    });

    // Promotion notices ride out only once the cancels they follow from have
    // actually committed — a rolled-back transaction must not leave someone
    // told they got a seat.
    for (const outcome of outcomes) {
      this.emitPromotions(outcome.eventId, outcome.eventSlug, outcome.promoted);
      // Seats came back. Releasing the spent "last few spots" claim here is
      // what lets a gathering that empties and fills again earn a second alert.
      void this.capacityAlerts.onSeatsChanged(outcome.eventId);
    }
    return { ok: true };
  }

  // The actual single-event RSVP cancel — everything `cancelRsvp()` did
  // before MSG-10 added series scope, plus the event's own series linkage so
  // the public method above can find later siblings without a second lookup.
  // Runs on the CALLER'S transaction (see `cancelRsvp`) and emits nothing
  // itself, so the whole series commits or rolls back as one.
  //
  // `onOwnGathering` is what happens when the caller HOSTS this occurrence,
  // whose seat they always hold (see `rsvp`): `'reject'` refuses the cancel
  // with a 400, `'keep'` leaves the seat as it is and moves on. `cancelRsvp`
  // explains which occurrence gets which.
  private async cancelRsvpOne(
    manager: EntityManager,
    slug: string,
    userId: string,
    onOwnGathering: 'reject' | 'keep',
  ): Promise<CancelledRsvpOutcome> {
    const event = await manager.findOne(Event, {
      where: { slug },
      lock: { mode: 'pessimistic_write' },
    });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    const isHost = event.hostId === userId;
    if (isHost && onOwnGathering === 'reject') {
      throw new BadRequestException(RsvpService.HOST_ALWAYS_GOING_MESSAGE);
    }

    const rsvpRepo = manager.getRepository(EventRsvp);
    const mine = await rsvpRepo.findOne({
      where: { eventId: event.id, userId },
    });
    if (isHost || !mine || mine.status === RsvpStatus.Cancelled) {
      return {
        eventId: event.id,
        eventSlug: event.slug,
        promoted: [],
        seriesId: event.seriesId,
        seriesIndex: event.seriesIndex,
      };
    }
    const wasGoing = mine.status === RsvpStatus.Going;
    mine.status = RsvpStatus.Cancelled;
    mine.waitlistPosition = null;
    // The MEMBER ended this one. Explicitly cleared, not merely left alone:
    // changing your mind must never leave you looking removed, or a member
    // who cancels once could never come back (LOC-08).
    mine.removedByHostAt = null;
    mine.checkedInAt = null;
    await rsvpRepo.save(mine);
    // Leaving takes the member's open invites with them. Invitees who already
    // accepted keep their own RSVP.
    await this.withdrawOpenMemberInvites(manager, event.id, userId);

    // A freed 'going' seat pulls the head(s) of the waitlist up.
    const promoted = wasGoing ? await this.promoteWaitlist(manager, event) : [];
    return {
      eventId: event.id,
      eventSlug: event.slug,
      promoted,
      seriesId: event.seriesId,
      seriesIndex: event.seriesIndex,
    };
  }

  // Re-runs waitlist promotion for an event out of band — e.g. after its
  // capacity is increased. Own transaction + row lock so it composes safely with
  // concurrent RSVP mutations.
  async reconcileWaitlist(slug: string): Promise<void> {
    const result = await this.dataSource.transaction(async (manager) => {
      const event = await manager.findOne(Event, {
        where: { slug },
        lock: { mode: 'pessimistic_write' },
      });
      if (!event) {
        return null;
      }
      const promoted = await this.promoteWaitlist(manager, event);
      return promoted.length
        ? { eventId: event.id, eventSlug: event.slug, promoted }
        : null;
    });
    if (result) {
      this.emitPromotions(result.eventId, result.eventSlug, result.promoted);
    }
  }

  /**
   * Host/co-host-initiated removal of an attendee — `DELETE
   * /events/:slug/attendees/:memberSlug`. Cancels whichever active RSVP the
   * target member holds (going, maybe, or waitlisted) and, exactly like a
   * member cancelling their own RSVP, pulls the waitlist head(s) up when a
   * 'going' seat was freed. Idempotent: removing someone with no active RSVP
   * (or already-cancelled) is a no-op.
   */
  async removeAttendee(
    slug: string,
    actorId: string,
    memberSlug: string,
  ): Promise<{ ok: true }> {
    const targetUserId = await this.resolveMemberUserId(memberSlug);
    const result = await this.dataSource.transaction(async (manager) => {
      const event = await manager.findOne(Event, {
        where: { slug },
        lock: { mode: 'pessimistic_write' },
      });
      if (!event) {
        throw new NotFoundException('Event not found');
      }
      await this.assertOrganizer(manager, event, actorId);
      // The host's seat is held for the life of the gathering (see `rsvp`),
      // so a co-host cannot take it away through the door list, and the host
      // cannot remove themselves this way around the cancel guard either.
      // `EventBansService` refuses to ban the host for the same reason.
      if (event.hostId === targetUserId) {
        throw new BadRequestException(RsvpService.HOST_ALWAYS_GOING_MESSAGE);
      }

      const rsvpRepo = manager.getRepository(EventRsvp);
      const target = await rsvpRepo.findOne({
        where: { eventId: event.id, userId: targetUserId },
      });
      if (!target || target.status === RsvpStatus.Cancelled) {
        return null;
      }
      const wasGoing = target.status === RsvpStatus.Going;
      target.status = RsvpStatus.Cancelled;
      target.waitlistPosition = null;
      // THE HOST ended this one (LOC-08). Without this stamp the row was
      // indistinguishable from a self-cancellation, so the removed member
      // could press "going" again a second later and removal was worth
      // nothing. `assertMayRsvp` reads it.
      target.removedByHostAt = new Date();
      target.checkedInAt = null;
      await rsvpRepo.save(target);
      // A removed member can no longer bring anyone, so their open invites
      // go with them, exactly as when they cancel themselves.
      await this.withdrawOpenMemberInvites(manager, event.id, targetUserId);

      const promoted = wasGoing
        ? await this.promoteWaitlist(manager, event)
        : [];
      return { eventId: event.id, eventSlug: event.slug, promoted };
    });

    if (result) {
      this.emitPromotions(result.eventId, result.eventSlug, result.promoted);
    }
    return { ok: true };
  }

  /**
   * Host/co-host-initiated manual promotion — `POST
   * /events/:slug/waitlist/:memberSlug/promote`. Unlike the automatic FIFO
   * sweep in `promoteWaitlist` (which always admits the head of the queue),
   * this lets the host pick a specific waitlisted member out of order — the
   * same 'going' capacity check the automatic path enforces (via the same
   * `pessimistic_write` row lock), just for one targeted attendee instead of
   * a bulk sweep. The member's `waitlist_position` is simply cleared rather
   * than renumbering everyone behind them: the automatic sweep only ever
   * reads positions in ascending order, so a gap changes nothing about who's
   * "next".
   */
  async promoteAttendee(
    slug: string,
    actorId: string,
    memberSlug: string,
  ): Promise<{ ok: true }> {
    const targetUserId = await this.resolveMemberUserId(memberSlug);
    const result = await this.dataSource.transaction(async (manager) => {
      const event = await manager.findOne(Event, {
        where: { slug },
        lock: { mode: 'pessimistic_write' },
      });
      if (!event) {
        throw new NotFoundException('Event not found');
      }
      await this.assertOrganizer(manager, event, actorId);

      const rsvpRepo = manager.getRepository(EventRsvp);
      const target = await rsvpRepo.findOne({
        where: { eventId: event.id, userId: targetUserId },
      });
      if (!target || target.status !== RsvpStatus.Waitlisted) {
        throw new BadRequestException('That member is not on the waitlist');
      }
      // F61: a member who left the space leading the event keeps their
      // waitlist place and gets no seat. Nothing is written, so a rejoin
      // lets the host (or the sweep) promote them later.
      const [admittedTarget] = await this.waitersInsideHostingSpace(event, [
        target,
      ]);
      if (!admittedTarget) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: WAITLIST_MEMBER_OUTSIDE_SPACE,
          message:
            'That member no longer has a role in the space hosting this event, so they cannot be promoted',
        });
      }
      if (event.capacity !== null) {
        // Seats, not rows (LOC-07) — and the promoted member's own party has
        // to fit, not just their single row.
        const seatsTaken = await this.goingSeatCount(rsvpRepo, event.id);
        const seatsNeeded = 1 + target.guestCount;
        if (seatsTaken + seatsNeeded > event.capacity) {
          throw new BadRequestException('The event is at capacity');
        }
      }
      target.status = RsvpStatus.Going;
      target.waitlistPosition = null;
      await rsvpRepo.save(target);
      return { eventId: event.id, eventSlug: event.slug };
    });

    this.eventEmitter.emit(EVENT_WAITLIST_PROMOTED, {
      eventId: result.eventId,
      eventSlug: result.eventSlug,
      userId: targetUserId,
    } satisfies EventWaitlistPromotedEvent);
    return { ok: true };
  }

  /**
   * `PATCH /events/:slug/rsvp/details` — the caller's own RSVP only ("Anything
   * we should know?": guest count, access/dietary needs, visibility). Every
   * field is optional so a partial edit doesn't clobber the rest; only fields
   * actually present in `dto` are written.
   */
  async updateRsvpDetails(
    slug: string,
    userId: string,
    dto: UpdateRsvpDetailsDto,
  ): Promise<RsvpDetailsView> {
    const event = await this.events.findOne({ where: { slug } });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    // SEC-111: an RSVP held from before a block answers like a missing event
    // too. Cancelling stays open (`cancelRsvp`), so a member can still leave.
    await this.assertHostNotBlocked(this.dataSource.manager, event, userId);
    const rsvp = await this.rsvps.findOne({
      where: { eventId: event.id, userId },
    });
    if (!rsvp || rsvp.status === RsvpStatus.Cancelled) {
      throw new NotFoundException(
        'You do not have an active RSVP to this event',
      );
    }
    const mightRaiseGuestCount =
      dto.guestCount !== undefined && dto.guestCount > rsvp.guestCount;
    // ENG-431: a raise is a capacity change, exactly like a fresh RSVP, so it
    // has to run under the same `pessimistic_write` event lock `rsvp()`
    // takes for its own capacity check. Without it, two concurrent raises, or
    // a raise racing a fresh RSVP, can each read the same "seats free"
    // snapshot outside any lock and both pass, pushing the gathering over
    // capacity.
    // These plain reads only decide whether a raise is even possible; the
    // locked path below re-reads both rows fresh once it holds the lock,
    // since either one can have moved between this read and that one.
    // Lowering the count, leaving it unchanged, or editing any other field
    // never adds a seat, so it stays on the plain repositories, unlocked,
    // exactly as before.
    if (mightRaiseGuestCount) {
      return this.dataSource.transaction((manager) =>
        this.raiseGuestCountAndSave(manager, slug, userId, dto),
      );
    }
    // Only the edited columns are written. A `save` of the whole row would
    // put back a `status`, `waitlistPosition` or `guestCount` that a
    // promotion or a locked raise committed after the plain read above.
    const patch = this.rsvpDetailsPatch(dto);
    if (Object.keys(patch).length > 0) {
      await this.rsvps.update({ id: rsvp.id }, patch);
    }
    return toRsvpDetailsView({ ...rsvp, ...patch });
  }

  // The locked half of `updateRsvpDetails`, taken only when the plain read
  // above found a possible guest-count raise. Re-reads the event (under the
  // same `pessimistic_write` lock `rsvp()` takes) and the caller's RSVP fresh
  // through the transaction's manager, then re-derives whether this is really
  // a raise against those fresh values before applying the same cutoff and
  // capacity checks `updateRsvpDetails` always ran, so a lock never changes
  // what gets refused or accepted, only what it's compared against.
  private async raiseGuestCountAndSave(
    manager: EntityManager,
    slug: string,
    userId: string,
    dto: UpdateRsvpDetailsDto,
  ): Promise<RsvpDetailsView> {
    const event = await manager.findOne(Event, {
      where: { slug },
      lock: { mode: 'pessimistic_write' },
    });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    const rsvpRepo = manager.getRepository(EventRsvp);
    const rsvp = await rsvpRepo.findOne({
      where: { eventId: event.id, userId },
    });
    if (!rsvp || rsvp.status === RsvpStatus.Cancelled) {
      throw new NotFoundException(
        'You do not have an active RSVP to this event',
      );
    }
    const isGuestCountRaise =
      dto.guestCount !== undefined && dto.guestCount > rsvp.guestCount;
    // A raise brings more people onto a roster the host may already have
    // closed, so past the RSVP cutoff it is refused like any other way on
    // (`assertRsvpsOpen`'s doc). Organisers are exempt, as they are in
    // `rsvp()`. The organiser lookup runs only on a raise.
    if (
      isGuestCountRaise &&
      !(await this.isOrganizerOf(manager, event, userId))
    ) {
      assertRsvpsOpen(event);
    }
    // The guest cap counts the unnamed guests plus the member's open invites
    // (pending, awaiting the host), so a raise and an invite created at the
    // same moment cannot together pass it: both hold this event lock. Only a
    // raise is checked, so a saved count above the cap from before it existed
    // can be resent or lowered.
    if (isGuestCountRaise && dto.guestCount !== undefined) {
      const openInvites = await manager.count(EventInvite, {
        where: {
          eventId: event.id,
          inviterId: userId,
          source: EventInviteSource.Member,
          status: In(OPEN_MEMBER_INVITE_STATUSES),
        },
      });
      if (dto.guestCount + openInvites > MAX_RSVP_GUESTS) {
        throw new BadRequestException(RSVP_GUEST_CAP_MESSAGE);
      }
    }
    // Raising the guest count is a capacity change (LOC-07): every extra
    // guest occupies a seat, so an unchecked edit here would walk straight
    // past the check `rsvp()` performs. Only a RAISE is checked, and only for
    // a 'going' row: lowering always fits, and a waitlisted member is not
    // taking a seat yet.
    if (
      isGuestCountRaise &&
      dto.guestCount !== undefined &&
      rsvp.status === RsvpStatus.Going &&
      event.capacity !== null
    ) {
      const seatsTaken = await this.goingSeatCount(rsvpRepo, event.id);
      const extraSeats = dto.guestCount - rsvp.guestCount;
      if (seatsTaken + extraSeats > event.capacity) {
        throw new BadRequestException(
          'There is not enough room left for that many guests',
        );
      }
    }
    Object.assign(rsvp, this.rsvpDetailsPatch(dto));
    const saved = await rsvpRepo.save(rsvp);
    return toRsvpDetailsView(saved);
  }

  // Shared by both `updateRsvpDetails` and its locked raise path: every field
  // actually present in `dto` is written, so a partial edit never clobbers
  // the rest.
  private rsvpDetailsPatch(dto: UpdateRsvpDetailsDto): Partial<EventRsvp> {
    return {
      ...(dto.guestCount !== undefined ? { guestCount: dto.guestCount } : {}),
      ...(dto.accessNeeds !== undefined
        ? { accessNeeds: dto.accessNeeds }
        : {}),
      ...(dto.dietaryNeeds !== undefined
        ? { dietaryNeeds: dto.dietaryNeeds }
        : {}),
      ...(dto.visibility !== undefined ? { visibility: dto.visibility } : {}),
      // Trimmed, and a blank answer clears the stored one, so an emptied
      // field reads as "no answer".
      ...(dto.pronouns !== undefined
        ? { pronouns: RsvpService.blankToNull(dto.pronouns) }
        : {}),
      ...(dto.customAnswer !== undefined
        ? { customAnswer: RsvpService.blankToNull(dto.customAnswer) }
        : {}),
    };
  }

  // The same trim-then-blank-is-null rule `EventsService.blankToNull` applies
  // to a gathering's own optional strings, for the attendee's answers.
  private static blankToNull(value: string | null | undefined): string | null {
    if (value === null || value === undefined) return null;
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }

  // --- internals ---

  // The one organiser rule in this service: the host, or a member holding a
  // co-host row. It opens no transaction of its own and reads through the
  // manager it is handed, so `assertMayRsvp` and `assertOrganizer` keep reading
  // under their transaction's event lock while `updateRsvpDetails`, which
  // takes no lock, passes the plain data-source manager. Short-circuits on the
  // host, so only a non-host costs a query.
  private async isOrganizerOf(
    manager: EntityManager,
    event: Event,
    userId: string,
  ): Promise<boolean> {
    if (event.hostId === userId) return true;
    return manager.exists(EventCohost, {
      where: { eventId: event.id, userId },
    });
  }

  // SEC-111 (LOC-08): a block in EITHER direction between this member and
  // the host. A blocked member showing up in person is the failure that
  // matters, so the RSVP is refused. The refusal is the exact answer a slug
  // with no event behind it gets: the event detail already reads as missing
  // to this member (`EventsService.assertCanView`), and any other answer
  // would tell them the block exists. Organisers keep their own event: the
  // host is never blocked from themself, and a co-host is let through after
  // a single row check that only runs when a block was found.
  private async assertHostNotBlocked(
    manager: EntityManager,
    event: Event,
    userId: string,
  ): Promise<void> {
    if (event.hostId === null || event.hostId === userId) return;
    const isBlocked = await this.blockFilter.isBlockedEitherWay(
      userId,
      event.hostId,
    );
    if (!isBlocked) return;
    if (await this.isOrganizerOf(manager, event, userId)) return;
    throw new NotFoundException('Event not found');
  }

  // Manager-scoped organizer check (host or co-host) — mirrors
  // `EventsService.isOrganizer`/`assertOrganizer` but reads through the
  // SAME transaction/lock as the event row this call is gating, matching
  // `assertMayRsvp`'s reasoning above.
  private async assertOrganizer(
    manager: EntityManager,
    event: Event,
    userId: string,
  ): Promise<void> {
    const isOrganizer = await this.isOrganizerOf(manager, event, userId);
    if (!isOrganizer) {
      throw new ForbiddenException('Only the host or a co-host can do that');
    }
  }

  private async resolveMemberUserId(memberSlug: string): Promise<string> {
    const profile = await this.profiles.findOne({
      where: { slug: memberSlug },
    });
    if (!profile) {
      throw new NotFoundException('Member not found');
    }
    return profile.userId;
  }

  // Enforces the SAME gathering-audience-scope gate `EventsService
  // .assertCanView` applies to reads — see `EventAudienceGateService`'s class
  // doc. Fixed 2026-08-13 (fix round 1): before this, ONLY `invite_only` was
  // special-cased here and the event was loaded with no visibility check at
  // all, so a member with a guessable slug could RSVP into a
  // `network`/`extended_network`/`community` gathering they could not even
  // view. `isOrganizer` is computed the same way it always was for the prior
  // invite-only-only check (host, or a co-host row — via `manager`, so it
  // reads through the SAME transaction/lock as the event row this call is
  // gating) and handed to the shared gate, which then evaluates the tier
  // predicate itself (via its own injected `ConnectionsService`/
  // `CommunityMembershipService`/`EventInvite`/`EventRsvp` — deliberately NOT
  // `manager`-scoped, since these are read-only membership checks with no
  // write-race to guard against, unlike the capacity/waitlist logic this
  // transaction's `pessimistic_write` lock actually protects).
  //
  // Resolves to whether the caller organises this gathering, so `rsvp` can
  // exempt organisers from the RSVP cutoff without a second lookup.
  private async assertMayRsvp(
    manager: EntityManager,
    event: Event,
    userId: string,
  ): Promise<boolean> {
    const isOrganizer = await this.isOrganizerOf(manager, event, userId);
    await this.audienceGate.assertViewable(event, userId, isOrganizer);

    // ── LOC-08: the host's own door ──────────────────────────────────────
    // An organiser can always reach their own gathering, so neither check
    // below can lock a host out of an event they are running.
    if (isOrganizer) return true;

    // A ban is one host saying "not at my table", scoped to this gathering.
    // Answered with an explicit, renderable message rather than a 404: the
    // member already knows the gathering exists (they were on the page), and
    // pretending otherwise would just make them press the button again.
    const isBanned = await manager.exists(EventBan, {
      where: { eventId: event.id, userId },
    });
    if (isBanned) {
      throw new ForbiddenException('The host has removed you from this event');
    }

    // A block between this member and the host is refused earlier, by
    // `assertHostNotBlocked`, before any of the checks above can answer.

    // Removed by the host earlier (LOC-08 hole 1). A cancelled row used to
    // read as "never RSVPed", so pressing the button again put the member
    // straight back on the roster and removal was worth nothing. A member who
    // cancelled THEMSELVES is untouched by this: `cancelRsvpOne` clears the
    // stamp, so changing your mind twice is still allowed.
    const removed = await manager.getRepository(EventRsvp).findOne({
      where: { eventId: event.id, userId },
    });
    if (
      removed &&
      removed.status === RsvpStatus.Cancelled &&
      removed.removedByHostAt !== null
    ) {
      throw new ForbiddenException('The host has removed you from this event');
    }
    return false;
  }

  // Promotes waitlist heads to 'going' while seats remain (or unconditionally
  // when capacity is unlimited). No-op unless the event is published. Returns the
  // ids of every promoted member so the caller can notify them.
  //
  // F61: when a community leads the event, a waiter the space rule refuses is
  // passed over and keeps their place (`waitersInsideHostingSpace`).
  //
  // Bulk, not per-attendee: this runs under the caller's `pessimistic_write`
  // lock on the Event row, so every extra round trip here extends how long
  // that lock (and every other RSVP mutation on this event) is held. The old
  // shape did one count()+findOne()+save() per promoted attendee — for an
  // unlimited-capacity event with a long waitlist, that walked the whole
  // waitlist one row at a time inside the lock.
  private async promoteWaitlist(
    manager: EntityManager,
    event: Event,
  ): Promise<string[]> {
    if (event.status !== EventStatus.Published) {
      return [];
    }
    const rsvpRepo = manager.getRepository(EventRsvp);

    if (event.capacity === null) {
      if (RsvpService.hasLeadCommunity(event)) {
        // F61: a community leads the event, so only the waiters the space
        // rule admits are promoted. The waiting rows are read first, then
        // their space roles, then one UPDATE by id. A refused member keeps
        // their row and place untouched.
        const waiting = await rsvpRepo.find({
          where: { eventId: event.id, status: RsvpStatus.Waitlisted },
          select: { id: true, userId: true },
        });
        const admittedWaiters = await this.waitersInsideHostingSpace(
          event,
          waiting,
        );
        if (!admittedWaiters.length) {
          return [];
        }
        const admittedWaiterIds = admittedWaiters.map((rsvp) => rsvp.id);
        const admittedResult = await rsvpRepo
          .createQueryBuilder()
          .update(EventRsvp)
          .set({ status: RsvpStatus.Going, waitlistPosition: null })
          .where('id IN (:...admittedWaiterIds)', { admittedWaiterIds })
          .andWhere('status = :waitlisted', {
            waitlisted: RsvpStatus.Waitlisted,
          })
          .returning('*')
          .execute();
        return (admittedResult.raw as PromotedRsvpRow[]).map(
          (row) => row.user_id,
        );
      }
      // Unlimited capacity — every waitlisted attendee is promoted, so there's
      // no need to know the seat count or the promotion order up front: one
      // bulk UPDATE clears the whole waitlist in a single round trip.
      const promotionResult = await rsvpRepo
        .createQueryBuilder()
        .update(EventRsvp)
        .set({ status: RsvpStatus.Going, waitlistPosition: null })
        .where('event_id = :eventId', { eventId: event.id })
        .andWhere('status = :waitlisted', {
          waitlisted: RsvpStatus.Waitlisted,
        })
        .returning('*')
        .execute();
      return (promotionResult.raw as PromotedRsvpRow[]).map(
        (row) => row.user_id,
      );
    }

    // Finite capacity — only as many seats as are actually free. One SELECT
    // (ordered by waitlist_position, so the earliest waiters win the freed
    // seats) picks the exact rows to promote, then one bulk UPDATE by id
    // flips all of them at once.
    //
    // SEATS, NOT ROWS (LOC-07): both sides of this subtraction now count
    // declared guests. Two free seats admit one waiting member bringing a
    // friend, or two waiting alone, and never two members bringing four
    // people between them.
    const seatsTaken = await this.goingSeatCount(rsvpRepo, event.id);
    const freeSeats = event.capacity - seatsTaken;
    if (freeSeats <= 0) {
      return [];
    }
    const waitingRows = await rsvpRepo.find({
      where: { eventId: event.id, status: RsvpStatus.Waitlisted },
      order: { waitlistPosition: 'ASC' },
    });
    // F61: a member the space rule refuses is skipped, keeping their row and
    // place, and the next admitted waiter takes the seat. The filter keeps
    // queue order.
    const waitingInOrder = await this.waitersInsideHostingSpace(
      event,
      waitingRows,
    );
    // Strictly in queue order, and a party that does not fit does NOT let a
    // smaller party behind it jump the line: the member at the head of the
    // waitlist keeps their place until the room genuinely has room for them.
    const waitlistHeads: EventRsvp[] = [];
    let remainingSeats = freeSeats;
    for (const waiting of waitingInOrder) {
      const seatsNeeded = 1 + waiting.guestCount;
      if (seatsNeeded > remainingSeats) break;
      waitlistHeads.push(waiting);
      remainingSeats -= seatsNeeded;
    }
    if (!waitlistHeads.length) {
      return [];
    }
    const waitlistHeadIds = waitlistHeads.map((rsvp) => rsvp.id);
    await rsvpRepo
      .createQueryBuilder()
      .update(EventRsvp)
      .set({ status: RsvpStatus.Going, waitlistPosition: null })
      .where('id IN (:...waitlistHeadIds)', { waitlistHeadIds })
      .execute();
    return waitlistHeads.map((rsvp) => rsvp.userId);
  }

  /** Whether a community leads `event`. Only then can the space rule refuse
   *  anyone, so an event with no lead community skips every role read. */
  private static hasLeadCommunity(event: Event): boolean {
    return event.communityId !== null && event.communityId !== undefined;
  }

  /**
   * `waiters` without the ones the space rule refuses (F61, the effective-role
   * rule `EventAudienceGateService.candidatesInsideHostingSpaces` applies for
   * reminders and announcements): when a space leads `event`, its host and
   * co-hosts pass and anyone else needs an effective role in the space.
   * Keeps the input order, so the FIFO sweep stays FIFO. No read at all when
   * no community leads the event or nobody is waiting.
   *
   * Lock order: the caller holds the `pessimistic_write` lock on the event
   * row and has already read the waiting rows under it. The gate reads the
   * communities, rosters and co-host rows through its own repositories as
   * plain snapshot SELECTs, which take no row locks and never wait on one,
   * so they cannot deadlock with this transaction. The write that follows is
   * by id, on rows this transaction already read under the event lock.
   */
  private async waitersInsideHostingSpace<Waiter extends { userId: string }>(
    event: Event,
    waiters: Waiter[],
  ): Promise<Waiter[]> {
    if (!RsvpService.hasLeadCommunity(event) || !waiters.length) {
      return waiters;
    }
    const admittedByEventId =
      await this.audienceGate.candidatesInsideHostingSpaces(
        [event],
        new Map([[event.id, waiters.map((waiter) => waiter.userId)]]),
      );
    const admittedUserIds = admittedByEventId.get(event.id);
    if (!admittedUserIds) {
      return [];
    }
    return waiters.filter((waiter) => admittedUserIds.has(waiter.userId));
  }

  /**
   * How many SEATS this event's 'going' RSVPs occupy: one per member, plus
   * every extra guest they declared (`event_rsvps.guest_count`).
   *
   * The single definition of "how full is it" on the write side, matching
   * `EventsService.rosterCounts` on the read side. Before LOC-07 both were a
   * plain row count, so a gathering could be sold as having ten free seats to
   * thirty people.
   */
  private async goingSeatCount(
    rsvpRepo: Repository<EventRsvp>,
    eventId: string,
  ): Promise<number> {
    const row = await rsvpRepo
      .createQueryBuilder('r')
      .select('COUNT(*) + COALESCE(SUM(r.guest_count), 0)', 'seats')
      .where('r.event_id = :eventId', { eventId })
      .andWhere('r.status = :status', { status: RsvpStatus.Going })
      .getRawOne<{ seats: string | null }>();
    return Number(row?.seats ?? 0);
  }

  private async persistRsvp(
    rsvpRepo: Repository<EventRsvp>,
    existing: EventRsvp | null,
    eventId: string,
    userId: string,
    next: { status: RsvpStatus; waitlistPosition: number | null },
  ): Promise<void> {
    if (existing) {
      existing.status = next.status;
      existing.waitlistPosition = next.waitlistPosition;
      // Reaching here means `assertMayRsvp` let them through, so any earlier
      // host removal has been lifted (or was never there). Clearing it keeps
      // "was this row ended by the host" answerable about the CURRENT row
      // rather than about its history (LOC-08).
      existing.removedByHostAt = null;
      await rsvpRepo.save(existing);
    } else {
      await rsvpRepo.save(
        rsvpRepo.create({
          eventId,
          userId,
          status: next.status,
          waitlistPosition: next.waitlistPosition,
        }),
      );
    }
  }

  // A direct RSVP answers any pending invite the caller holds for this event,
  // so "Invited by" and the inviter's guest cap read the same as if they had
  // pressed accept. Runs under the caller's event lock. Returns the invite it
  // accepted when a member sent it, so the inviter can be told after commit.
  private async acceptPendingInvite(
    manager: EntityManager,
    eventId: string,
    inviteeId: string,
  ): Promise<AcceptedMemberInvite | null> {
    const result = await manager
      .createQueryBuilder()
      .update(EventInvite)
      .set({ status: EventInviteStatus.Accepted })
      .where('event_id = :eventId', { eventId })
      .andWhere('invitee_id = :inviteeId', { inviteeId })
      .andWhere('status = :pending', { pending: EventInviteStatus.Pending })
      .returning('*')
      .execute();
    const rows = (result.raw as AcceptedInviteRow[] | undefined) ?? [];
    const memberRow = rows.find(
      (row) => row.source === EventInviteSource.Member,
    );
    return memberRow
      ? { inviteId: memberRow.id, inviterId: memberRow.inviter_id }
      : null;
  }

  // Withdraws every invite this member sent that is still open (pending, or
  // awaiting the host). Accepted invites stay as they are. Runs on the
  // caller's transaction, under its event lock.
  private async withdrawOpenMemberInvites(
    manager: EntityManager,
    eventId: string,
    inviterId: string,
  ): Promise<void> {
    await manager
      .createQueryBuilder()
      .update(EventInvite)
      .set({ status: EventInviteStatus.Withdrawn })
      .where('event_id = :eventId', { eventId })
      .andWhere('inviter_id = :inviterId', { inviterId })
      .andWhere('source = :member', { member: EventInviteSource.Member })
      .andWhere('status IN (:...openStatuses)', {
        openStatuses: [...OPEN_MEMBER_INVITE_STATUSES],
      })
      .execute();
  }

  private emitPromotions(
    eventId: string,
    eventSlug: string,
    userIds: string[],
  ): void {
    for (const userId of userIds) {
      this.eventEmitter.emit(EVENT_WAITLIST_PROMOTED, {
        eventId,
        eventSlug,
        userId,
      } satisfies EventWaitlistPromotedEvent);
    }
  }
}
