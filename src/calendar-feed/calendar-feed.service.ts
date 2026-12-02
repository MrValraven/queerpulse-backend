import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { EventRsvp, RsvpStatus } from '../events/entities/event-rsvp.entity';
import { Event, EventStatus } from '../events/entities/event.entity';
import { gatheringPath } from '../events/event-paths';

/** RFC 5545 text escaping: backslash, semicolon, comma, then newlines;
 *  mirrors the FE's own `escapeText` (`myEvents.ics.ts`) so both ICS
 *  producers in this codebase agree on the same escaping. */
function escapeText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r\n|\r|\n/g, '\\n');
}

// RFC 5545 §3.1: no content line may exceed 75 OCTETS, excluding the CRLF.
// Longer lines are split, with each continuation starting with a single space
// that the parser strips back out. The space counts toward the 75, hence 74
// octets of payload per continuation.
const MAX_CONTENT_LINE_OCTETS = 75;

/**
 * Folds one content line to RFC 5545's 75-octet limit.
 *
 * Measured in UTF-8 OCTETS (one character can span several) and never split
 * mid-character: a gathering titled with an emoji or a Portuguese accent
 * would otherwise be cut
 * through the middle of a multi-byte sequence and arrive as mojibake. Titles
 * run to 200 characters and venues to 300 (`CreateEventDto`), so unfolded
 * `SUMMARY:`/`LOCATION:` lines routinely broke the limit and strict parsers
 * truncated or dropped the whole event.
 */
function foldLine(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= MAX_CONTENT_LINE_OCTETS) {
    return line;
  }
  const folded: string[] = [];
  let current = '';
  let currentOctets = 0;
  // The first line gets the full 75; every continuation spends one octet on
  // its leading space.
  let budget = MAX_CONTENT_LINE_OCTETS;
  // Iterating the string yields whole code points, so a surrogate pair stays
  // intact; the octet count then keeps whole UTF-8 sequences intact too.
  for (const character of line) {
    const characterOctets = encoder.encode(character).length;
    if (currentOctets + characterOctets > budget) {
      folded.push(current);
      current = '';
      currentOctets = 0;
      budget = MAX_CONTENT_LINE_OCTETS - 1;
    }
    current += character;
    currentOctets += characterOctets;
  }
  folded.push(current);
  return folded
    .map((part, index) => (index === 0 ? part : ` ${part}`))
    .join('\r\n');
}

/** `Date` -> the RFC 5545 UTC "basic format" timestamp (`YYYYMMDDTHHMMSSZ`).
 *  Always UTC (unlike the FE's client-side export, which emits floating local
 *  time): a server-generated feed has no single "local" timezone to assume,
 *  since the subscribing calendar app could be anywhere. */
function toICSDateUTC(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

// A gathering with no explicit end time still needs a bounded calendar block:
// two hours is a reasonable default for a supper club / mixer / meetup, and
// matches how long a typical unbounded gathering actually runs.
const DEFAULT_DURATION_MS = 2 * 60 * 60 * 1000;

// The taxonomy code a moderator takedown is recorded under for a gathering,
// the same value `EventsService.SUBJECT_TYPE` uses for the public
// browse/search/detail gate. Kept as its own constant here because that one
// is private to `EventsService`.
const EVENT_MODERATION_SUBJECT_TYPE = 'event';

// ENG-705: the token-addressed feed is refetched on every calendar poll, so it
// carries a bounded window. Every upcoming or still-running event stays, plus
// this much recent past, which is what a subscriber scrolls back to.
const FEED_RECENT_PAST_DAYS = 90;
const FEED_RECENT_PAST_MS = FEED_RECENT_PAST_DAYS * 24 * 60 * 60 * 1000;

// ENG-705: hard ceiling on entries in one feed response, soonest first.
const FEED_MAX_EVENTS = 500;

@Injectable()
export class CalendarFeedService {
  constructor(
    @InjectRepository(Event) private readonly events: Repository<Event>,
    private readonly configService: ConfigService,
    // ENG-482: a taken-down gathering must drop out of this feed the same way
    // it drops out of the public browse/search surfaces
    // (`EventsService.excludeModeratedEvents`).
    private readonly contentModeration: ContentModerationService,
  ) {}

  /** Builds the member's feed as an RFC 5545 `VCALENDAR` string: the
   *  published events they're going to or maybe attending, soonest first.
   *  ENG-705: the window keeps every upcoming event, every event still in
   *  progress, and the last `FEED_RECENT_PAST_DAYS` days of past events,
   *  capped at `FEED_MAX_EVENTS`. The window is applied in SQL on the event's
   *  start (and end) columns, so older RSVPs are never loaded.
   *
   *  ENG-482: a gathering a moderator has hidden or removed is dropped before
   *  the feed is built, UNLESS the member subscribing is that gathering's own
   *  host (`event.hostId === userId`, checked in the visibility filter below),
   *  since the host still manages the event through its hosting context.
   *  `EventsService.assertCanView` extends that same detail-page carve-out to
   *  a co-host too; this feed checks only `hostId`, so a co-host's own
   *  subscription still drops the event. `hostId` is nullable on the entity,
   *  so a gathering with no host simply never qualifies for the carve-out
   *  either way. */
  async buildFeed(userId: string): Promise<string> {
    const now = new Date();
    const recentPastStart = new Date(now.getTime() - FEED_RECENT_PAST_MS);
    // `UQ_event_rsvps` holds one RSVP per member per event, so the inner join
    // never multiplies rows and a plain LIMIT is exact.
    const events = await this.events
      .createQueryBuilder('event')
      .innerJoin(
        EventRsvp,
        'rsvp',
        'rsvp.eventId = event.id AND rsvp.userId = :userId AND rsvp.status IN (:...rsvpStatuses)',
        { userId, rsvpStatuses: [RsvpStatus.Going, RsvpStatus.Maybe] },
      )
      .where('event.status = :publishedStatus', {
        publishedStatus: EventStatus.Published,
      })
      // Upcoming and recent past by start, plus anything still running by
      // its end (an event with no end that started over the window ago has
      // long finished under the default duration).
      .andWhere('(event.startAt >= :recentPastStart OR event.endAt >= :now)', {
        recentPastStart,
        now,
      })
      .orderBy('event.startAt', 'ASC')
      .limit(FEED_MAX_EVENTS)
      .getMany();
    if (events.length === 0) {
      return this.wrap([]);
    }
    const moderationStates = await this.contentModeration.statesFor(
      EVENT_MODERATION_SUBJECT_TYPE,
      events.map((event) => event.id),
    );
    const visibleEvents = events.filter((event) => {
      if (event.hostId === userId) return true;
      const moderation = moderationStates.get(event.id);
      return !moderation?.hidden && !moderation?.removed;
    });
    return this.wrap(visibleEvents);
  }

  private wrap(events: Event[]): string {
    const frontendUrl = this.configService.get<string>('app.frontendUrl');
    const now = toICSDateUTC(new Date());
    const lines: string[] = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//QueerPulse//Calendar Feed//EN',
      'CALSCALE:GREGORIAN',
      // Hints most calendar clients honour for a periodically-refreshed feed
      // (Google Calendar / Apple Calendar both re-poll a webcal-style URL on
      // their own schedule regardless, but these are the standard hints).
      'X-WR-CALNAME:QueerPulse',
      'REFRESH-INTERVAL;VALUE=DURATION:PT12H',
    ];
    for (const event of events) {
      const start = event.startAt;
      const end =
        event.endAt ?? new Date(start.getTime() + DEFAULT_DURATION_MS);
      lines.push('BEGIN:VEVENT');
      lines.push(`UID:${event.id}@queerpulse.app`);
      lines.push(`DTSTAMP:${now}`);
      lines.push(`DTSTART:${toICSDateUTC(start)}`);
      lines.push(`DTEND:${toICSDateUTC(end)}`);
      lines.push(`SUMMARY:${escapeText(event.title)}`);
      const location = event.isOnline ? 'Online' : (event.venue ?? '');
      if (location) lines.push(`LOCATION:${escapeText(location)}`);
      if (frontendUrl) {
        // Mirrors the reminder push's own deep link (`event-reminders.service.ts`).
        // `/gatherings/<slug>`, never `/events/<slug>`: the latter is not a route,
        // so this line used to 404 whoever opened the entry from Google or Apple
        // Calendar (PRD-180).
        lines.push(`URL:${frontendUrl}${gatheringPath(event.slug)}`);
      }
      lines.push('END:VEVENT');
    }
    lines.push('END:VCALENDAR');
    // Fold at the join, so every line the feed emits is bounded regardless of
    // which branch above pushed it.
    return lines.map(foldLine).join('\r\n');
  }
}
