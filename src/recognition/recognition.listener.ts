import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { reportBackgroundError } from '../common/report-background-error';
import {
  COMMUNITY_POST_CREATED,
  CommunityPostCreatedEvent,
} from '../communities/community.events';
import {
  CONNECTION_ACCEPTED,
  ConnectionAcceptedEvent,
} from '../connections/connection.events';
import { EVENT_RSVPED, EventRsvpedEvent } from '../events/event.events';
import {
  FORUM_THREAD_CREATED,
  ForumThreadCreatedEvent,
} from '../forum/forum.events';
import { VOUCH_CREATED, VouchCreatedEvent } from '../vouch/vouch.events';
import {
  VOLUNTEER_SESSION_COMPLETED,
  VolunteerSessionCompletedEvent,
} from '../volunteering/volunteering.events';
import { RecognitionAwardingService } from './recognition-awarding.service';

/**
 * Hybrid event-driven trigger for the recognition/XP engine. The on-read
 * recompute in `MyRecognitionController` (throttled to once per 5 minutes)
 * stays as the fallback: it is the only path that catches time-based badges
 * like decade/sustainer that have no triggering event. This listener ALSO
 * kicks a throttled recompute right after a high-signal action, so a
 * member's XP/badges/notifications update promptly instead of waiting for
 * their next `GET /me/recognition`.
 *
 * Every handler recomputes only the member(s) directly affected by that
 * event, and routes through `safeRecompute` so a recognition failure can
 * never break the emitting domain flow (vouching, connecting, RSVPing,
 * posting, starting a thread, having a volunteer session confirmed).
 */
@Injectable()
export class RecognitionListener {
  private readonly logger = new Logger(RecognitionListener.name);

  constructor(private readonly awarding: RecognitionAwardingService) {}

  @OnEvent(VOUCH_CREATED)
  async onVouchCreated(event: VouchCreatedEvent): Promise<void> {
    // `vouchCount` in the scoring signals is the outbound count (vouches
    // GIVEN, mirroring the "vouch for someone else" getting-started step —
    // see recognition-awarding.service.ts's gatherSignals), so it's the
    // voucher's own stats that change here, not the vouchee's.
    await this.safeRecompute('recognition-on-vouch-created', event.voucherId);
  }

  @OnEvent(CONNECTION_ACCEPTED)
  async onConnectionAccepted(event: ConnectionAcceptedEvent): Promise<void> {
    // connectionCount changes for both sides of the new connection.
    await Promise.all([
      this.safeRecompute(
        'recognition-on-connection-accepted',
        event.requesterId,
      ),
      this.safeRecompute(
        'recognition-on-connection-accepted',
        event.addresseeId,
      ),
    ]);
  }

  @OnEvent(EVENT_RSVPED)
  async onEventRsvped(event: EventRsvpedEvent): Promise<void> {
    await this.safeRecompute('recognition-on-event-rsvped', event.rsvperId);
  }

  @OnEvent(COMMUNITY_POST_CREATED)
  async onCommunityPostCreated(
    event: CommunityPostCreatedEvent,
  ): Promise<void> {
    await this.safeRecompute(
      'recognition-on-community-post-created',
      event.authorId,
    );
  }

  @OnEvent(FORUM_THREAD_CREATED)
  async onForumThreadCreated(event: ForumThreadCreatedEvent): Promise<void> {
    await this.safeRecompute(
      'recognition-on-forum-thread-created',
      event.authorId,
    );
  }

  /**
   * The contribution side (SUS-05). A poster confirmed a volunteer session,
   * so `volunteerSessions` changed for the VOLUNTEER, never for the person
   * who confirmed it: attesting to someone else's work is not itself the
   * work, and paying the confirmer would put an incentive on confirming.
   *
   * No `attended` gate here on purpose. `gatherSignals` counts only sessions
   * recorded as attended, so a recompute after a no-show is already a no-op,
   * and one exit path is easier to keep correct than two.
   */
  @OnEvent(VOLUNTEER_SESSION_COMPLETED)
  async onVolunteerSessionCompleted(
    event: VolunteerSessionCompletedEvent,
  ): Promise<void> {
    await this.safeRecompute(
      'recognition-on-volunteer-session-completed',
      event.volunteerId,
    );
  }

  private async safeRecompute(job: string, userId: string): Promise<void> {
    try {
      await this.awarding.recomputeByUserId(userId);
    } catch (error) {
      reportBackgroundError(this.logger, job, error);
    }
  }
}
