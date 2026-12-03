import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { EventAnnouncement } from './entities/event-announcement.entity';
import { EventBookmark } from './entities/event-bookmark.entity';
import { EventCohostInvite } from './entities/event-cohost-invite.entity';
import { EventCohost } from './entities/event-cohost.entity';
import { EventInvite } from './entities/event-invite.entity';
import { EventLineupEntry } from './entities/event-lineup-entry.entity';
import { EventPhoto } from './entities/event-photo.entity';
import { EventRsvp } from './entities/event-rsvp.entity';
import { EventSeries } from './entities/event-series.entity';
import { HiddenEventCommunity } from './entities/hidden-event-community.entity';
import { MemberEventReminderPreferences } from './entities/member-event-reminder-preferences.entity';

/**
 * `events` -> `eventPreferences`: the member's event settings (reminder lead
 * time, the default visibility of events they create, event emails), as one
 * object. Null when the member never changed one.
 */
@ExportContributor({ covers: [MemberEventReminderPreferences] })
export class EventPreferencesExportContributor implements DataExportContribution {
  readonly category = 'events';
  readonly archiveKey = 'eventPreferences';

  constructor(
    @InjectRepository(MemberEventReminderPreferences)
    private readonly eventPreferences: Repository<MemberEventReminderPreferences>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const preferences = await this.eventPreferences.findOne({
      where: { userId },
    });
    if (!preferences) return null;
    return {
      leadMinutes: preferences.leadMinutes,
      defaultEventVisibility: preferences.defaultEventVisibility,
      eventEmailsEnabled: preferences.eventEmailsEnabled,
      createdAt: preferences.createdAt.toISOString(),
      updatedAt: preferences.updatedAt.toISOString(),
    };
  }
}

/**
 * `events` -> `hiddenEventCommunities`: the communities the member keeps off
 * their upcoming events browse, oldest first, each community by id. The list
 * is private to the member, so it leaves in their archive alone.
 */
@ExportContributor({ covers: [HiddenEventCommunity] })
export class HiddenEventCommunitiesExportContributor implements DataExportContribution {
  readonly category = 'events';
  readonly archiveKey = 'hiddenEventCommunities';

  constructor(
    @InjectRepository(HiddenEventCommunity)
    private readonly hiddenEventCommunities: Repository<HiddenEventCommunity>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const hiddenRows = await this.hiddenEventCommunities.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    return hiddenRows.map((hiddenRow) => ({
      type: 'hiddenEventCommunity' as const,
      id: hiddenRow.id,
      communityId: hiddenRow.communityId,
      createdAt: hiddenRow.createdAt.toISOString(),
    }));
  }
}

/**
 * `events` -> `eventParticipation`: everything the member did around events
 * beyond the RSVP status the `events` key records.
 *
 *  - `rsvpDetails`   what they told the host with each RSVP: guests, access
 *                    and dietary needs, pronouns and their custom answer.
 *  - `bookmark`, `cohost`, `lineup`   events they bookmarked, co-host, or
 *                    are invited to or on the lineup of.
 *  - `invite`, `cohostInvite`   invites they sent and received, the other
 *                    person by id. A received co-host invite leaves out the
 *                    inviter's message, which stays in the inviter's archive.
 *  - `announcement`, `photo`, `series`   announcements they sent as a host,
 *                    captions of photos they uploaded, and the recurring
 *                    series they run.
 */
@ExportContributor({
  covers: [
    EventRsvp,
    EventBookmark,
    EventCohost,
    EventLineupEntry,
    EventInvite,
    EventCohostInvite,
    EventAnnouncement,
    EventPhoto,
    EventSeries,
  ],
})
export class EventParticipationExportContributor implements DataExportContribution {
  readonly category = 'events';
  readonly archiveKey = 'eventParticipation';

  constructor(
    @InjectRepository(EventRsvp)
    private readonly rsvps: Repository<EventRsvp>,
    @InjectRepository(EventBookmark)
    private readonly bookmarks: Repository<EventBookmark>,
    @InjectRepository(EventCohost)
    private readonly cohosts: Repository<EventCohost>,
    @InjectRepository(EventLineupEntry)
    private readonly lineupEntries: Repository<EventLineupEntry>,
    @InjectRepository(EventInvite)
    private readonly eventInvites: Repository<EventInvite>,
    @InjectRepository(EventCohostInvite)
    private readonly cohostInvites: Repository<EventCohostInvite>,
    @InjectRepository(EventAnnouncement)
    private readonly announcements: Repository<EventAnnouncement>,
    @InjectRepository(EventPhoto)
    private readonly photos: Repository<EventPhoto>,
    @InjectRepository(EventSeries)
    private readonly series: Repository<EventSeries>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const byCreatedAt = { order: { createdAt: 'ASC' as const } };
    const [
      rsvps,
      bookmarks,
      cohosts,
      lineup,
      invites,
      cohostInvites,
      announcements,
      photos,
      series,
    ] = await Promise.all([
      this.rsvps.find({ where: { userId }, ...byCreatedAt }),
      this.bookmarks.find({ where: { userId }, ...byCreatedAt }),
      this.cohosts.find({ where: { userId }, ...byCreatedAt }),
      this.lineupEntries.find({ where: { userId }, ...byCreatedAt }),
      this.eventInvites.find({
        where: [{ inviterId: userId }, { inviteeId: userId }],
        ...byCreatedAt,
      }),
      this.cohostInvites.find({
        where: [{ inviterId: userId }, { inviteeId: userId }],
        ...byCreatedAt,
      }),
      this.announcements.find({ where: { authorId: userId }, ...byCreatedAt }),
      this.photos.find({ where: { uploaderId: userId }, ...byCreatedAt }),
      this.series.find({ where: { hostId: userId }, ...byCreatedAt }),
    ]);
    return [
      ...rsvps.map((rsvp) => ({
        type: 'rsvpDetails' as const,
        eventId: rsvp.eventId,
        guestCount: rsvp.guestCount,
        accessNeeds: rsvp.accessNeeds,
        dietaryNeeds: rsvp.dietaryNeeds,
        pronouns: rsvp.pronouns,
        customAnswer: rsvp.customAnswer,
        detailsVisibility: rsvp.visibility,
        checkedInAt: isoOrNull(rsvp.checkedInAt),
        removedByHostAt: isoOrNull(rsvp.removedByHostAt),
        updatedAt: rsvp.updatedAt.toISOString(),
      })),
      ...bookmarks.map((bookmark) => ({
        type: 'bookmark' as const,
        eventId: bookmark.eventId,
        createdAt: bookmark.createdAt.toISOString(),
      })),
      ...cohosts.map((cohost) => ({
        type: 'cohost' as const,
        eventId: cohost.eventId,
        createdAt: cohost.createdAt.toISOString(),
      })),
      ...lineup.map((entry) => ({
        type: 'lineup' as const,
        eventId: entry.eventId,
        role: entry.role,
        status: entry.status,
        createdAt: entry.createdAt.toISOString(),
      })),
      ...invites.map((invite) => {
        const isSent = invite.inviterId === userId;
        return {
          type: 'invite' as const,
          direction: isSent ? ('sent' as const) : ('received' as const),
          eventId: invite.eventId,
          counterpartyId: isSent ? invite.inviteeId : invite.inviterId,
          status: invite.status,
          createdAt: invite.createdAt.toISOString(),
        };
      }),
      ...cohostInvites.map((invite) => {
        const isSent = invite.inviterId === userId;
        return {
          type: 'cohostInvite' as const,
          direction: isSent ? ('sent' as const) : ('received' as const),
          eventId: invite.eventId,
          counterpartyId: isSent ? invite.inviteeId : invite.inviterId,
          role: invite.role,
          commitment: invite.commitment,
          message: isSent ? invite.message : null,
          replyByDate: isoOrNull(invite.replyByDate),
          status: invite.status,
          createdAt: invite.createdAt.toISOString(),
        };
      }),
      ...announcements.map((announcement) => ({
        type: 'announcement' as const,
        id: announcement.id,
        eventId: announcement.eventId,
        body: announcement.body,
        recipientCount: announcement.recipientCount,
        createdAt: announcement.createdAt.toISOString(),
      })),
      ...photos.map((photo) => ({
        type: 'photo' as const,
        id: photo.id,
        eventId: photo.eventId,
        storageKey: photo.storageKey,
        caption: photo.caption,
        createdAt: photo.createdAt.toISOString(),
      })),
      ...series.map((eventSeries) => ({
        type: 'series' as const,
        id: eventSeries.id,
        cadence: eventSeries.cadence,
        endType: eventSeries.endType,
        endCount: eventSeries.endCount,
        endUntil: isoOrNull(eventSeries.endUntil),
        occurrenceCount: eventSeries.occurrenceCount,
        createdAt: eventSeries.createdAt.toISOString(),
      })),
    ];
  }
}
