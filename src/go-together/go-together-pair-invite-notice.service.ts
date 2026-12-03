import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ConnectionsService } from '../connections/connections.service';
import type { Event } from '../events/entities/event.entity';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { BlockFilterService } from '../social/block-filter.service';
import { EventMatchEntry } from './entities/event-match-entry.entity';
import { isOpenToPairInvites } from './go-together-card';
import { GoTogetherEligibilityService } from './go-together-eligibility.service';

type InviteEvent = Pick<Event, 'id' | 'slug' | 'title'>;

/**
 * ENG-739: sends the friend the pair invite notification at most once per
 * invite. The inviter's entry carries `pairInviteNotifiedAt`; the stamp is
 * claimed with a conditional update first, so the opt-in call and the
 * reconcile sweep can never both send it. A new invite to someone else
 * starts with the stamp cleared (`GoTogetherEntryService.optIn`).
 *
 * ENG-750: `wokenInviteSentAt` is set only by the reconcile sweep waking a
 * dormant invite. The notification then says so in its payload
 * (`isWokenInvite: true` plus `invitedAt`, an ISO time), so the push reads
 * as an invite sent earlier and carries the time it was sent. A payload flag
 * keeps this a copy change with no new notification type or column.
 */
export async function sendPairInviteNoticeOnce(
  entries: Repository<EventMatchEntry>,
  notifications: NotificationsService,
  event: InviteEvent,
  inviterId: string,
  partnerId: string,
  now: Date = new Date(),
  wokenInviteSentAt: Date | null = null,
): Promise<boolean> {
  const claim = await entries.update(
    {
      eventId: event.id,
      userId: inviterId,
      pairPartnerId: partnerId,
      pairStatus: 'pending',
      status: 'waiting',
      pairInviteNotifiedAt: IsNull(),
    },
    { pairInviteNotifiedAt: now },
  );
  if ((claim.affected ?? 0) === 0) return false;
  await notifications.create(
    partnerId,
    NotificationType.GoTogetherPairInvite,
    {
      eventId: event.id,
      eventSlug: event.slug,
      eventTitle: event.title,
      actorId: inviterId,
      ...(wokenInviteSentAt
        ? {
            isWokenInvite: true,
            invitedAt: wokenInviteSentAt.toISOString(),
          }
        : {}),
    },
    inviterId,
  );
  return true;
}

/**
 * SEC-118 stores a pair invite as dormant while the friend could not answer
 * it (not going, unverified, restricted, grouped, or in another accepted
 * pair). The reconcile pass calls `wakeDormant` every five minutes: each
 * pending invite whose friend is now open, and whose two members are still
 * connected with no block either way, gets its one notification, the moment
 * the invite reaches the friend's card.
 */
@Injectable()
export class GoTogetherPairInviteNoticeService {
  constructor(
    @InjectRepository(EventMatchEntry)
    private readonly entries: Repository<EventMatchEntry>,
    private readonly eligibility: GoTogetherEligibilityService,
    private readonly connections: ConnectionsService,
    private readonly blockFilter: BlockFilterService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Returns how many friends were notified. `liveEntries` are the event's
   *  waiting, grouped and unmatched entries the reconcile pass already read;
   *  `skippedUserIds` are inviters that pass just withdrew. */
  async wakeDormant(
    event: InviteEvent,
    liveEntries: EventMatchEntry[],
    skippedUserIds: ReadonlySet<string>,
    now: Date,
  ): Promise<number> {
    const dormantInvites = liveEntries.filter(
      (entry): entry is EventMatchEntry & { pairPartnerId: string } =>
        entry.status === 'waiting' &&
        entry.pairStatus === 'pending' &&
        entry.pairPartnerId !== null &&
        entry.pairInviteNotifiedAt === null &&
        !skippedUserIds.has(entry.userId),
    );
    if (dormantInvites.length === 0) return 0;

    const partnerIds = dormantInvites.map((entry) => entry.pairPartnerId);
    const partnerBlockers = await this.eligibility.memberBlockers(
      event.id,
      partnerIds,
      now,
    );
    const entryByUserId = new Map(
      liveEntries.map((entry) => [entry.userId, entry]),
    );

    let notifiedCount = 0;
    for (const invite of dormantInvites) {
      const partnerId = invite.pairPartnerId;
      const isPartnerOpen = isOpenToPairInvites(
        partnerBlockers.get(partnerId) ?? null,
        entryByUserId.get(partnerId) ?? null,
        invite.userId,
      );
      if (!isPartnerOpen) continue;
      if (!(await this.isInvitablePair(invite.userId, partnerId))) continue;
      // ENG-750: the inviter's entry was last written when they sent (or
      // repeated) the invite, so `updatedAt` as read before this claim is
      // when the friend was asked. A later write to that entry can only move
      // it closer to now.
      const isSent = await sendPairInviteNoticeOnce(
        this.entries,
        this.notifications,
        event,
        invite.userId,
        partnerId,
        now,
        invite.updatedAt,
      );
      if (isSent) notifiedCount += 1;
    }
    return notifiedCount;
  }

  /** The same pair test the invite and accept calls use (SEC-118). */
  private async isInvitablePair(
    inviterId: string,
    partnerId: string,
  ): Promise<boolean> {
    const [isConnected, isBlocked] = await Promise.all([
      this.connections.areConnected(inviterId, partnerId),
      this.blockFilter.isBlockedEitherWay(inviterId, partnerId),
    ]);
    return isConnected && !isBlocked;
  }
}
