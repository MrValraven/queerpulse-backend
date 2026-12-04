import { Raw } from 'typeorm';
import { toImageUrlByReference } from '../common/image-url';
import { eventCoverPhotoReference } from '../storage/public-media-reference';
import {
  Event,
  EventStatus,
  EventVisibility,
} from '../events/entities/event.entity';
import { outsideEverySpaceSql } from '../events/event-read-surfaces';
import type { ItemStructured } from './entities/subprofile-item.entity';

// The public face of an event a `flash_days` item links to: the picker's
// option and the read side's `linkedEvent`. Hand-mapped field by field, so
// the event's `address` and `arrivalNotes` (the exact door) stay on the row.
export interface FlashDayEventRef {
  // The frontend links to `/gatherings/<slug>`.
  slug: string;
  title: string;
  // ISO string of `event.startAt`.
  startsAt: string;
  // ISO string of `event.endAt`, or null when the event has no end.
  endsAt: string | null;
  venue: string | null;
  neighbourhood: string | null;
  isOnline: boolean;
  // `event.coverImageUrl` resolved through `toImageUrlByReference`.
  imageUrl: string | null;
}

export function toFlashDayEventRef(
  event: Pick<
    Event,
    | 'id'
    | 'slug'
    | 'title'
    | 'startAt'
    | 'endAt'
    | 'venue'
    | 'neighbourhood'
    | 'isOnline'
    | 'coverImageUrl'
  >,
): FlashDayEventRef {
  return {
    slug: event.slug,
    title: event.title,
    startsAt: event.startAt.toISOString(),
    endsAt: event.endAt ? event.endAt.toISOString() : null,
    venue: event.venue ?? null,
    neighbourhood: event.neighbourhood ?? null,
    isOnline: event.isOnline,
    // SEC-04: the cover's key names its uploader; render by reference.
    imageUrl: toImageUrlByReference(
      event.coverImageUrl,
      eventCoverPhotoReference(event.id),
    ),
  };
}

// The event slug a `flash_days` item stores, trimmed. A missing, blank or
// non-string slug reads as no link.
export function flashDayEventSlugOf(
  structured: ItemStructured | null | undefined,
): string | null {
  const eventSlug: unknown = structured?.flashDay?.eventSlug;
  if (typeof eventSlug !== 'string') {
    return null;
  }
  const trimmedSlug = eventSlug.trim();
  return trimmedSlug.length ? trimmedSlug : null;
}

// A flash day may link only to an event anyone can see: published, with
// visibility `public`, and hosted outside every space (F49). Members-only,
// network, community and invite-only events, drafts and cancelled events all
// fail here. The space fact needs the lead community, which these rows do not
// carry, so every read of a linkable event applies it in the query: the
// picker's query builder through `flashDayOutsideEverySpaceSql`, the
// `find`-based save and read checks through `flashDayEventIdOutsideEverySpace`.
export function isLinkableFlashDayEvent(
  event: Pick<Event, 'status' | 'visibility'>,
): boolean {
  return (
    event.status === EventStatus.Published &&
    event.visibility === EventVisibility.Public
  );
}

// The space fact of the flash day rule (F49) for a query builder over
// `eventAlias`: a persona page is readable by anyone, signed out included, so
// a space's event (a lead community with a `parent_id`) is never linkable, the
// excluded-for-everyone form of the space rule. Binds no parameter.
export function flashDayOutsideEverySpaceSql(eventAlias: string): string {
  return outsideEverySpaceSql(eventAlias);
}

// The same space fact as a `find` option on `Event.id`, for the reads that
// load events with `find` (`where: { id: flashDayEventIdOutsideEverySpace() }`).
// The rule reads the row again by primary key under the plain alias
// `flash_day_event`, since the `find()` alias is not one `outsideEverySpaceSql`
// accepts. One query: the space subquery runs inside it.
export function flashDayEventIdOutsideEverySpace() {
  return Raw(
    (eventIdColumn) =>
      `EXISTS (SELECT 1 FROM "events" "flash_day_event" WHERE "flash_day_event"."id" = ${eventIdColumn} AND ${outsideEverySpaceSql('flash_day_event')})`,
  );
}
