import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { isUniqueViolation } from '../common/db-errors';
import { escapeLikeTerm } from '../common/like-escape';
import {
  type ExtractedMentions,
  extractMentions,
  mentionsAddedIn,
  mentionTokensText,
} from '../common/mentions';
import { truncateCharacters } from '../common/text-characters';
import {
  EVENT_DISCOVERY_SEARCH_COLUMNS,
  EVENT_SEARCH_COLUMNS,
  foldedHaystack,
  foldedSearchTerm,
  PROFILE_NAME_SEARCH_COLUMNS,
} from '../search/search-text';
import { checkImageSlot } from '../storage/image-slot/check-image-slot';
import { IMAGE_SLOT_POLICIES } from '../storage/image-slot/image-slot-policy';
import { actorFromLookup, presentActorIds } from '../common/nullable-actor';
import { normalizePage, paginate } from '../common/pagination';
import { randomBytes } from 'node:crypto';
import { slugify } from '../common/slug.util';
import {
  EntityManager,
  In,
  LessThanOrEqual,
  MoreThan,
  Not,
  Raw,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import {
  CommunityMembershipService,
  type CommunityTierRef,
} from '../communities/community-membership.service';
import { isCommunityStaffRole } from '../communities/community-staff-access';
import { RosterRole } from '../communities/entities/community-member.entity';
import { AccessTier } from '../communities/entities/community.entity';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import {
  AttachableListingRef,
  ListingLookupService,
} from '../listings/listing-lookup.service';
import {
  ListingRunByService,
  RunByListingRef,
} from '../listings/listing-run-by.service';
import {
  ListingAccessibilityAnswer,
  normalizeAccessibilityAnswers,
} from '../listings/listing-accessibility';
import { MediaCropService } from '../media-crops/media-crops.service';
import { MentionNotificationService } from '../mentions/mention-notification.service';
import { EVENT_MENTION_EXCERPT_LENGTH } from '../mentions/mention-source-freshness';
import {
  Notification,
  NotificationType,
} from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile } from '../users/entities/profile.entity';
import { UserStatus } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { invitedByByInvitee } from './attendee-invited-by';
import {
  excludeSelfHiddenAttendees,
  restrictToAttendeesVisibleTo,
} from './attendee-roster-visibility';
import {
  AttendeeArrivalFilter,
  AttendeeStatusFilter,
} from './dto/list-attendees.query';
import type { EventCostFilter } from './dto/list-events.query';
import type {
  RecurrenceCadence,
  RecurrenceEndType,
} from './dto/recurrence.dto';
import {
  areAttendeeCountsWithheld,
  AttendeesPageDTO,
  CommunityUpcomingEventSummary,
  CreatedEventDetail,
  EventDetail,
  EventDetailGuestCommunity,
  EventOrganizerView,
  EventSummary,
  EventSummaryCommunityRef,
  toAttendeeView,
  toEventAnnouncementView,
  toEventSummary,
  toEventVenueAttachmentView,
  toOrganizerView,
  toEventCareFields,
  toRsvpDetailsView,
  UpdatedEventDetail,
  withholdHiddenAttendeeCounts,
} from './event-response';
import {
  DEFAULT_RSVP_QUESTIONS,
  mergeRsvpQuestions,
  type ContentNote,
  type CostKind,
  type GatheringTheme,
  type RsvpCutoff,
  type RsvpQuestions,
} from './gathering-extras';
import { EventAudienceGateService } from './event-audience-gate.service';
import { EventBookmarksService } from './event-bookmarks.service';
import {
  EventReadScope,
  EventReadScopeService,
} from './event-read-scope.service';
import {
  EVENT_MODERATION_SUBJECT_TYPE,
  eventReadFindWhere,
} from './event-read-surfaces';
import { EventAnnouncement } from './entities/event-announcement.entity';
import { EventCohost } from './entities/event-cohost.entity';
import {
  EventCommunity,
  EventCommunityStatus,
} from './entities/event-community.entity';
import {
  acceptedGuestExistsSql,
  isPrivateCommunityWithheld,
  toCommunityHostingFields,
} from './event-community-hosting';
import { ENDED_SQL, UPCOMING_OR_UNDERWAY_SQL } from './event-schedule-sql';
import {
  countCostFacets,
  countFamilyFacets,
  countHoodFacets,
  countTypeFacets,
  countWhenFacets,
  discoveryFromSql,
  discoveryToSql,
  FAMILY_FACET_KEY_SQL,
  FREE_COST_SQL,
  HOOD_FACET_KEY_SQL,
  PAID_COST_SQL,
  TYPE_FACET_KEY_SQL,
  type EventBrowseFacetGroup,
  type EventBrowseFacets,
  type EventWhenWindow,
} from './event-browse-facets';
import {
  HOSTED_OR_COHOSTED_BY_MEMBER_SQL,
  MEMBER_PROFILE_PAST_LIMIT,
  MEMBER_PROFILE_UPCOMING_LIMIT,
  memberEventRole,
  type ProfileEventsResponse,
  SERIES_FOLD_KEY_SQL,
} from './member-profile-events';
import {
  ADMITTING_INVITE_STATUSES,
  EventInvite,
  EventInviteSource,
  EventInviteStatus,
} from './entities/event-invite.entity';
import { EventRsvp, RsvpStatus } from './entities/event-rsvp.entity';
import {
  PREVIEW_STAND_IN_VIEWER_ID,
  previewRsvpRow,
  previewRsvpStatus,
  type DetailPreview,
  type GuestPreviewRole,
} from './event-preview';
import { isAttendanceCleared } from './event-attendance-window';
import {
  EventSeries,
  EventSeriesCadence,
  EventSeriesEndType,
} from './entities/event-series.entity';
import { EventSlugHistory } from './entities/event-slug-history.entity';
import { eventSlugError } from './event-slug-errors';
import {
  Event,
  EventStatus,
  EventVenueConfirmation,
  EventVisibility,
} from './entities/event.entity';
import {
  GatheringFamily,
  stripDisallowedDetails,
  type FormatDetails,
} from './gathering-family';
import { toCsvRow } from '../common/csv';
import {
  EVENT_CANCELLED,
  EVENT_DELETING,
  type EventCancelledEvent,
  type EventDeletingEvent,
} from './event.events';
import {
  eventHasAdultsRounds,
  readEventQuizshowSummary,
} from '../quizshow/quizshow-event-reads';
import { quizshowError } from '../quizshow/quizshow-errors';
import { RsvpService } from './rsvp.service';
import { seatHostAsGoing } from './host-seat';
import { occurrenceStartAt } from './series-occurrences';
import {
  eventScheduleProblem,
  MAX_GATHERING_SPAN_DAYS,
} from './event-schedule-rules';
import { houseMusicEventError } from './house-music-event-errors';
import {
  cohostSeatRefusalFor,
  isHouseAccountId,
  lockCohostSeatsForMember,
} from './house-music-events';

/** Edit/cancel scope for a recurring occurrence — see `SeriesScopeQuery`'s doc. */
export type SeriesScope = 'this' | 'future';

/** Extra inputs for `EventsService.update` that only the admin path sets. */
export interface EventUpdateOptions {
  /** Whose uploads a new cover is checked against. Defaults to the acting user. */
  uploaderUserId?: string;
}

/** The three lists `listHostedInFamily` splits a host's events into. */
export type HostedEventBucket = 'upcoming' | 'past' | 'cancelled';

/**
 * What one occurrence's patch changed, handed back by `applyUpdate` so its
 * caller can run the side effects AFTER the transaction commits.
 *
 * `applyUpdate` used to reconcile the waitlist and notify attendees inline. In
 * a `scope: 'future'` series edit that meant both fired per occurrence, mid
 * loop, before the rest of the series was written — and waitlist reconciliation
 * opens its own transaction with a `pessimistic_write` lock, which must never
 * nest inside the one doing the writes.
 */
interface AppliedEventUpdate {
  event: Event;
  /** Capacity grew on a published event, so seats may have opened up. */
  shouldReconcileWaitlist: boolean;
  /** `startAt` / location fields that moved, empty when nothing notifiable did. */
  materialChanges: string[];
  /** LOC-16: this patch left the gathering attached to a directory listing
   *  that has never been asked about it, and the gathering can now reach that
   *  venue's public page. Raised AFTER the transaction commits, like every
   *  other notification here: an ask that cannot be un-sent must not describe
   *  a write that rolled back. `null` when there is nothing to ask. */
  venueOwnerToNotify: AttachableListingRef | null;
  /** The mentions this patch should notify, spelled as tokens for
   *  `MentionNotificationService.notify`: every mention in the description
   *  when the patch published the gathering, only the newly added ones when
   *  it edited a published description, and '' otherwise (a draft, a
   *  cancelled gathering, or an unchanged description). Fanned out after the
   *  transaction commits, like the rest of this record. */
  descriptionMentionText: string;
}

export interface CreateEventInput {
  title: string;
  description: string;
  startAt: string;
  endAt?: string;
  timezone: string;
  venue?: string;
  // `null` (update only — `create()` treats it the same as absent, since
  // there's no existing link to detach) explicitly detaches the venue from a
  // directory listing; a uuid resolves+validates it (400 if not a live
  // listing); absent (the `Partial` in `UpdateEventInput` below) leaves it
  // unchanged on update. Mirrors `communitySlug` below in shape.
  listingId?: string | null;
  // "Run by": a listing the host owns or co-manages, independent of the
  // venue above. Same absent/null/uuid three-way; a new uuid is checked by
  // `ListingRunByService.assertCanRunGatherings`.
  runByListingId?: string | null;
  isOnline?: boolean;
  onlineUrl?: string;
  capacity?: number;
  visibility?: EventVisibility;
  status?: EventStatus.Draft | EventStatus.Published;
  coverImageUrl?: string;
  // ── Where it actually is (LOC-04) — see `Event.address`'s doc. Same
  // absent/null/value three-way as `communitySlug` below on update; `create()`
  // treats null/''/absent alike.
  address?: string | null;
  arrivalNotes?: string | null;
  neighbourhood?: string | null;
  language?: string | null;
  eventType?: string | null;
  // The gathering's family and the answers to the one or two questions it
  // raises. Same absent/null/value three-way as `eventType` above.
  gatheringFamily?: GatheringFamily | null;
  formatDetails?: FormatDetails | null;
  accessibility?: {
    answers?: Partial<Record<string, ListingAccessibilityAnswer>>;
    note?: string;
  };
  // Free-text door price (LOC-18). Display only; no payment code anywhere.
  cost?: string | null;
  // Care (create-gathering v2). Vocabularies in `./gathering-extras.ts`.
  // `costKind: 'free'` stores `cost` as null. Arrays replace wholesale on
  // update and `null` clears them; `rsvpQuestions` merges per key.
  costKind?: CostKind | null;
  // How a guest pays the host. Display only, like `cost`: trimmed, blank
  // stored as null, and both stored as null when `costKind` is `free`.
  paymentUrl?: string | null;
  paymentInstructions?: string | null;
  // Where guests RSVP on another site. Display only: trimmed, blank stored as
  // null, and a link makes the service store `capacity` as null.
  externalRsvpUrl?: string | null;
  themes?: GatheringTheme[] | null;
  contentNotes?: ContentNote[] | null;
  houseRules?: string | null;
  rsvpCutoff?: RsvpCutoff | null;
  rsvpQuestions?: Partial<RsvpQuestions> | null;
  customRsvpQuestion?: string | null;
  // `null`/`''` (update only — `create()` treats them the same as absent,
  // since there's no existing community to detach from) explicitly clears
  // `communityId`; a non-empty slug resolves/authorizes it; absent (the
  // `Partial` in `UpdateEventInput` below) leaves it unchanged on update.
  communitySlug?: string | null;
  // Manage-dashboard "Options" toggles — see `Event.allowWaitlist`'s doc.
  allowWaitlist?: boolean;
  showAttendeeCount?: boolean;
  // Optional repeat rule (MSG-10) — see `RecurrenceDto`'s doc. CREATE-only;
  // `UpdateEventInput` (below) never carries this.
  recurrence?: {
    cadence: RecurrenceCadence;
    endType: RecurrenceEndType;
    endCount?: number;
    endUntil?: string;
  };
}

/** What `EventsService.buildNewEventEntity` takes beside the host's input:
 *  the schedule of this one row and every value the caller already resolved
 *  and authorized (the audience, the community, the venue and "run by"
 *  links, the venue owner stamp, the series slot). `create` fills it per
 *  occurrence; `EventBatchService.createBatch` fills it per date. */
export interface ResolvedNewEventFields {
  startAt: Date;
  endAt: Date | null;
  visibility: EventVisibility;
  status: EventStatus;
  communityId: string | null;
  listingId: string | null;
  runByListingId: string | null;
  venueOwnerNotifiedAt: Date | null;
  seriesId: string | null;
  seriesIndex: number | null;
}

/**
 * Whether a gathering's venue is the same listing it names as "Run by".
 * Storing a `runByListingId` requires that the host owns or co-manages that
 * business (`ListingRunByService.assertCanRunGatherings`, and
 * `clearUnmanagedFutureRunByLinks` once they stop), so the host has already
 * shown they speak for the venue. Such an attachment is confirmed when it is
 * written, and its owner is never asked to consent to their own gathering
 * (`EventVenueConfirmation`). Shared by `create`, `update` and
 * `EventBatchService.createBatch`.
 */
export function isVenueTheRunByListing(
  listingId: string | null,
  runByListingId: string | null,
): boolean {
  return listingId !== null && listingId === runByListingId;
}

export type UpdateEventInput = Partial<Omit<CreateEventInput, 'recurrence'>>;
export type EventListFilter =
  'upcoming' | 'going' | 'hosting' | 'waitlisted' | 'past' | 'saved';

/** `EventsService.list`'s options. See the method's doc for which branch
 *  honours which; `includeHidden` is read by the 'upcoming' branch only. */
export interface EventListOptions {
  hostSlug?: string;
  excludeSlug?: string;
  from?: string;
  to?: string;
  hood?: string;
  family?: GatheringFamily;
  type?: string;
  q?: string;
  cost?: EventCostFilter;
  /** Lists events from the communities the viewer hid too. */
  includeHidden?: boolean;
}

/**
 * Which lead communities a page of events may name to its viewer, read once
 * per page by `EventsService.resolveLeadCommunities`. `refById` holds every
 * lead the page names; `withheldEventIds` the events whose lead is withheld
 * from this viewer (`isPrivateCommunityWithheld`).
 */
interface LeadCommunityVisibility {
  refById: ReadonlyMap<string, CommunityTierRef>;
  withheldEventIds: ReadonlySet<string>;
}

/** What `buildUpcomingBrowseQuery` is scoped by besides the filters, read
 *  once per request by `resolveUpcomingBrowseScope`. `hostId` is set only
 *  for a `hostSlug` request. `readScope` is the opened `browseUpcoming` (or
 *  `browseUpcomingShowingHidden`) surface. */
interface UpcomingBrowseScope {
  now: Date;
  readScope: EventReadScope;
  hostId?: string;
}

/** `GET /events?facets=true`: one upcoming browse page with its honest
 *  `total`, and `facets` on the first page (`EventsService.listBrowsePage`). */
export interface EventBrowsePage {
  items: EventSummary[];
  total: number;
  page: number;
  pageSize: number;
  facets?: EventBrowseFacets;
}

const PAGE_SIZE = 20;

// Hard cap on how many `Event` rows one series creates up front (a year of
// weekly occurrences). Keeps the "generate everything now, no cron job"
// design (see `EventSeries`'s class doc) bounded regardless of how far out
// an `endUntil` date is, or how large an `endCount` is requested.
const MAX_OCCURRENCES = 52;

// Global search's accent-folded haystack over a gathering's title, venue and
// description, so "Joao" finds "João". Snake_case DB columns under the `e`
// alias `searchByText` builds on.
const EVENT_SEARCH_HAYSTACK = foldedHaystack('e', EVENT_SEARCH_COLUMNS);

// The browse box's haystack: the same three columns plus `neighbourhood`, so
// "Principe Real" typed into search finds a gathering in "Príncipe Real".
const EVENT_DISCOVERY_SEARCH_HAYSTACK = foldedHaystack(
  'e',
  EVENT_DISCOVERY_SEARCH_COLUMNS,
);

// Postgres unique-violation SQLSTATE. TypeORM surfaces it either directly on the
// QueryFailedError or on the wrapped driverError depending on the path.
// null capacity means unlimited. "Increased" = strictly more seats than before:
// a bigger number, or a number lifted to unlimited. Shrinking never promotes.
function capacityIncreased(
  oldCapacity: number | null,
  newCapacity: number | null,
): boolean {
  if (oldCapacity === null) return false; // already unlimited — nothing to free
  if (newCapacity === null) return true; // finite → unlimited
  return newCapacity > oldCapacity;
}

@Injectable()
export class EventsService {
  constructor(
    // Reads `retention.eventAttendanceDays` so `rosterCounts` stops reporting a
    // check-in count on exactly the gatherings the retention sweep has cleared.
    private readonly config: ConfigService,
    @InjectRepository(Event) private readonly events: Repository<Event>,
    @InjectRepository(EventCohost)
    private readonly cohosts: Repository<EventCohost>,
    @InjectRepository(EventRsvp) private readonly rsvps: Repository<EventRsvp>,
    @InjectRepository(EventInvite)
    private readonly invites: Repository<EventInvite>,
    @InjectRepository(EventSeries)
    private readonly eventSeries: Repository<EventSeries>,
    // Host announcements (LOC-06) — read here so an event's detail can carry
    // "we moved to the back room" on the page itself, not only in a
    // notification that has since scrolled away. Writing them belongs to
    // `EventAnnouncementsService`.
    @InjectRepository(EventAnnouncement)
    private readonly announcements: Repository<EventAnnouncement>,
    // Guest communities (2026-10-08): the accepted guests on a detail, the
    // community lane's guest rows, and the guest row a lead move removes.
    // Writing invites and answers belongs to `EventCommunitiesService`.
    @InjectRepository(EventCommunity)
    private readonly eventCommunities: Repository<EventCommunity>,
    @InjectRepository(Profile) private readonly profiles: Repository<Profile>,
    private readonly usersService: UsersService,
    private readonly rsvpService: RsvpService,
    private readonly notifications: NotificationsService,
    private readonly blockFilter: BlockFilterService,
    private readonly contentModeration: ContentModerationService,
    private readonly membership: CommunityMembershipService,
    private readonly bookmarks: EventBookmarksService,
    // Which events each list and the detail gate show a viewer: the surfaces
    // in `EVENT_READ_SURFACES`. `ConnectionsService` and the audience gate's
    // read checks are reached through it.
    private readonly readScope: EventReadScopeService,
    // Batched crop lookup (`MediaCropService.getMany`) for `coverImageUrl`'s
    // sibling `coverCrop`.
    private readonly mediaCropService: MediaCropService,
    // Resolves+validates an optional `listingId` against a real, live
    // directory listing — see `CreateEventInput.listingId`.
    private readonly listingLookup: ListingLookupService,
    // `remove()` announces an imminent hard delete through `emitAsync` and
    // waits for it, so modules whose rows the cascade removes (Go together's
    // matched groups) wind down first without this module importing them.
    private readonly eventEmitter: EventEmitter2,
    // Tagging `@member`, `b/business` and the other sigils in a description
    // notifies them once the gathering is published
    // (`notifyDescriptionMentions`).
    private readonly mentions: MentionNotificationService,
    // "Run by": who may name a listing as running a gathering, and the line
    // every summary and detail carries. From `ListingLookupModule`, which
    // this module already imports.
    private readonly runByListings: ListingRunByService,
    // Every slug a renamed event answered to before: `loadEventOr404` falls
    // back to it, and `generateUniqueSlug` never hands one of them out again.
    @InjectRepository(EventSlugHistory)
    private readonly slugHistory: Repository<EventSlugHistory>,
    // The space rule per recipient for the update and cancel bells
    // (`stakeholdersInsideHostingSpaces`), as the reminders and announcements
    // apply it. The gate reads repositories, `ConnectionsService` and
    // `CommunityMembershipService` only, so no cycle runs back here.
    private readonly audienceGate: EventAudienceGateService,
  ) {}

  private readonly logger = new Logger(EventsService.name);

  async create(
    hostId: string,
    dto: CreateEventInput,
  ): Promise<CreatedEventDetail> {
    const startAt = new Date(dto.startAt);
    const endAt = dto.endAt ? new Date(dto.endAt) : null;
    this.assertScheduleValid(startAt, endAt, { rejectPast: true });
    // The cover is served by public photo reference, which 404s any key
    // outside `isPublicPhotoKey`. Nothing is stored yet, so such a key is
    // refused with its reason code before anything is written.
    checkImageSlot(
      hostId,
      dto.coverImageUrl,
      [],
      IMAGE_SLOT_POLICIES['public-photo-unchecked-owner'],
    );

    // Hosting a gathering with a community puts the community's name on it
    // ("with Queer Runners Lisboa"), whatever its `visibility`, so it takes
    // standing to speak for the community: owner, co-owner or mod. A plain
    // member gets a 403, an outsider of a private community the usual 404.
    let communityId: string | null = null;
    if (dto.communitySlug) {
      communityId = await this.membership.assertOwnerOrModBySlug(
        dto.communitySlug,
        hostId,
      );
    }
    const visibility = dto.visibility ?? EventVisibility.Public;
    if (visibility === EventVisibility.Community && !communityId) {
      throw new BadRequestException(
        'Community-only events require a community',
      );
    }

    // LOC-16. The venue is resolved to a full ref (id, slug, name, owner) so
    // the attachment can ask its owner for consent below. The attachment
    // itself starts PENDING: until the owner confirms, the gathering is
    // withheld from the anonymous, CDN-cached version of that venue's page.
    const venueListing = dto.listingId
      ? await this.assertAttachableListing(dto.listingId)
      : null;
    const listingId = venueListing?.id ?? null;
    // "Run by": only a host who owns or co-manages the listing may name it.
    // Checked once for the whole create call, before anything is written, and
    // copied onto every occurrence of a series below.
    const runByListingId = dto.runByListingId
      ? (
          await this.runByListings.assertCanRunGatherings(dto.runByListingId, [
            hostId,
          ])
        ).id
      : null;
    const visibilityReachesVenuePage =
      visibility === EventVisibility.Public ||
      visibility === EventVisibility.Members;
    const status = dto.status ?? EventStatus.Published;
    // The ask is raised once, for the whole create call. A weekly series
    // creates twelve rows, and twelve bells for one decision is not an ask,
    // it is a flood, so every occurrence is stamped as already-asked and one
    // notification names the first of them. A venue the host also names as
    // "Run by" is confirmed on the row itself (`isVenueTheRunByListing`), so
    // there is nobody left to ask.
    const shouldAskVenueOwner =
      venueListing !== null &&
      venueListing.ownerId !== null &&
      !isVenueTheRunByListing(listingId, runByListingId) &&
      status === EventStatus.Published &&
      visibilityReachesVenuePage;

    // MSG-10 — a `recurrence` rule expands this one create() call into a
    // whole series: `resolveOccurrences` computes every occurrence's own
    // start/end up front (capped at `MAX_OCCURRENCES`), an `EventSeries` row
    // is created to hold the repeat rule, and one independent `Event` row is
    // written per occurrence below — each fully RSVPable/editable/cancelable
    // on its own via the normal slug-keyed endpoints. No `recurrence` (the
    // common case) is exactly the prior single-event behavior: one
    // occurrence, no series.
    const occurrences = this.resolveOccurrences(
      startAt,
      endAt,
      dto.timezone,
      dto.recurrence,
    );
    let seriesId: string | null = null;
    if (occurrences.length > 1 && dto.recurrence) {
      const series = await this.eventSeries.save(
        this.eventSeries.create({
          hostId,
          cadence: dto.recurrence.cadence as EventSeriesCadence,
          endType: dto.recurrence.endType as EventSeriesEndType,
          endCount:
            dto.recurrence.endType === 'count'
              ? (dto.recurrence.endCount ?? null)
              : null,
          endUntil:
            dto.recurrence.endType === 'date' && dto.recurrence.endUntil
              ? new Date(dto.recurrence.endUntil)
              : null,
          occurrenceCount: occurrences.length,
        }),
      );
      seriesId = series.id;
    }

    // Every occurrence shares the same content (title, description, venue,
    // audience scope, …) — only `startAt`/`endAt` and `seriesIndex` differ
    // per row. `saveWithUniqueSlug` already de-dupes identical titles (the
    // 2nd..Nth occurrence of "Weekly Support Group" gets a random-suffixed
    // slug), so no extra handling is needed here.
    let firstSaved: Event | null = null;
    // Every saved slug, in series order, for the response. Read off each save
    // as it lands, since the suffixed ones cannot be derived afterwards.
    const occurrenceSlugs: string[] = [];
    for (const [index, occurrence] of occurrences.entries()) {
      const event = this.buildNewEventEntity(hostId, dto, {
        startAt: occurrence.startAt,
        endAt: occurrence.endAt,
        visibility,
        status,
        communityId,
        listingId,
        runByListingId,
        venueOwnerNotifiedAt: shouldAskVenueOwner ? new Date() : null,
        seriesId,
        seriesIndex: seriesId ? index : null,
      });
      const saved = await this.saveWithUniqueSlug(event, dto.title);
      // THE HOST IS GOING. Whoever creates a gathering is on its roster, and
      // their seat counts against capacity: a gathering for five has four
      // spots left for guests the moment it exists. It is a real 'going' row,
      // so `goingCount`, `seatsTaken`, the full flag, the attendee roster,
      // reminders and the capacity alerts all read it with no host carve-out
      // of their own. Written by `seatHostAsGoing` on purpose:
      // `RsvpService.rsvp` would announce it (EVENT_RSVPED, the host's own
      // "someone is going" notification and profile activity), and nobody
      // needs telling that the host is going to the gathering they just
      // made. The house account (`users.is_system`) is never seated; see
      // `host-seat.ts`.
      await seatHostAsGoing(this.rsvps.manager, saved.id, hostId);
      occurrenceSlugs.push(saved.slug);
      if (index === 0) firstSaved = saved;
    }
    // `firstSaved` is always set: `occurrences` always has at least one entry
    // (the gathering's own start), so the loop runs at least once with
    // `index === 0`.
    if (shouldAskVenueOwner && venueListing) {
      await this.notifyVenueOwnerBestEffort(firstSaved!, venueListing);
    }
    // Created published: everybody the description tags hears about it, once
    // for the whole series (it names the first occurrence), for the same
    // reason the venue ask above is raised once. A draft tells nobody until
    // it is published through `update()`.
    if (status === EventStatus.Published) {
      await this.notifyDescriptionMentions(
        firstSaved!,
        firstSaved!.description,
        hostId,
      );
    }
    const detail = await this.buildDetail(firstSaved!, hostId);
    return { ...detail, occurrenceSlugs };
  }

  /** The one place a new gathering's columns are decided, shared by `create`
   *  and `EventBatchService.createBatch`, so a batch event can never hold a
   *  value `create` would store differently. Every content field comes from
   *  `dto`; the schedule, the audience and every link the caller already
   *  resolved and authorized come from `resolved`. Reads nothing and writes
   *  nothing: the caller saves the entity through `saveWithUniqueSlug`.
   *  Public for `EventBatchService`. */
  buildNewEventEntity(
    hostId: string,
    dto: CreateEventInput,
    resolved: ResolvedNewEventFields,
  ): Event {
    // A link means the other site owns the seats, so `capacity` is stored as
    // null next to it. Every create path (the wizard, a series, a batch row)
    // builds through here.
    const externalRsvpUrl = EventsService.blankToNull(dto.externalRsvpUrl);
    return this.events.create({
      hostId,
      slug: '', // assigned (race-safely) by saveWithUniqueSlug
      title: dto.title,
      description: dto.description,
      startAt: resolved.startAt,
      endAt: resolved.endAt,
      timezone: dto.timezone,
      venue: dto.venue ?? null,
      listingId: resolved.listingId,
      runByListingId: resolved.runByListingId,
      // LOC-16, see `EventVenueConfirmation`. Set explicitly so the
      // in-memory row and the stored row agree from the first line of code
      // that reads either, whatever the column default is. A venue that is
      // also the "Run by" listing starts confirmed: the caller already
      // checked that the host runs that business.
      ...(isVenueTheRunByListing(resolved.listingId, resolved.runByListingId)
        ? {
            venueConfirmation: EventVenueConfirmation.Confirmed,
            venueConfirmedAt: new Date(),
            venueOwnerNotifiedAt: null,
          }
        : {
            venueConfirmation: EventVenueConfirmation.Pending,
            venueOwnerNotifiedAt: resolved.venueOwnerNotifiedAt,
          }),
      isOnline: dto.isOnline ?? false,
      onlineUrl: dto.onlineUrl ?? null,
      capacity: externalRsvpUrl ? null : (dto.capacity ?? null),
      visibility: resolved.visibility,
      status: resolved.status,
      coverImageUrl: dto.coverImageUrl ?? null,
      // LOC-04/LOC-18. `?? null` for every one of them, including the empty
      // string a wizard sends for a field the host skipped: an empty
      // address is "no address given", never a zero-length street.
      address: EventsService.blankToNull(dto.address),
      arrivalNotes: EventsService.blankToNull(dto.arrivalNotes),
      neighbourhood: EventsService.blankToNull(dto.neighbourhood),
      language: EventsService.blankToNull(dto.language),
      eventType: EventsService.blankToNull(dto.eventType),
      gatheringFamily: dto.gatheringFamily ?? null,
      // Stripped against the family being created with, so a bag carried
      // over from a family the host tried and abandoned never reaches the
      // column. An empty bag is stored as `null`.
      formatDetails: stripDisallowedDetails(
        dto.gatheringFamily ?? null,
        dto.formatDetails ?? null,
        EventsService.blankToNull(dto.eventType),
      ),
      // Always a COMPLETE six-question map on write, so a reader finds
      // every question present with an explicit answer. This is the
      // purpose of the three-valued model borrowed from `listings`.
      accessibilityAnswers: normalizeAccessibilityAnswers(
        dto.accessibility?.answers,
      ),
      accessibilityNote: dto.accessibility?.note?.trim() ?? '',
      // A free gathering has no price to state, so whatever the wizard left
      // in the amount field is dropped.
      cost:
        dto.costKind === 'free' ? null : EventsService.blankToNull(dto.cost),
      costKind: dto.costKind ?? null,
      // Nothing to pay for a free gathering either, so the payment link and
      // instructions go the same way as the amount.
      paymentUrl:
        dto.costKind === 'free'
          ? null
          : EventsService.blankToNull(dto.paymentUrl),
      paymentInstructions:
        dto.costKind === 'free'
          ? null
          : EventsService.blankToNull(dto.paymentInstructions),
      externalRsvpUrl,
      // Care (create-gathering v2), written onto every occurrence of a
      // series like the rest of the content. Each row gets its own arrays.
      themes: EventsService.distinctKeys(dto.themes),
      contentNotes: EventsService.distinctKeys(dto.contentNotes),
      houseRules: EventsService.blankToNull(dto.houseRules),
      rsvpCutoff: dto.rsvpCutoff ?? null,
      // A new gathering asks only the questions the host switched on.
      rsvpQuestions: mergeRsvpQuestions(
        DEFAULT_RSVP_QUESTIONS,
        dto.rsvpQuestions,
      ),
      customRsvpQuestion: EventsService.blankToNull(dto.customRsvpQuestion),
      communityId: resolved.communityId,
      allowWaitlist: dto.allowWaitlist ?? true,
      showAttendeeCount: dto.showAttendeeCount ?? true,
      seriesId: resolved.seriesId,
      seriesIndex: resolved.seriesIndex,
    });
  }

  // Computes every occurrence's own `{ startAt, endAt }` for a create() call,
  // capped at `MAX_OCCURRENCES`. No `recurrence` → a single-element array (the
  // gathering's own schedule, unchanged): the non-recurring path.
  //
  // Starts step on `timeZone`'s wall clock (see `series-occurrences.ts`), so a
  // 19:00 series stays at 19:00 local across a clock change. The duration is
  // kept as ELAPSED time instead: a two-hour supper that starts on the night
  // the clocks change still lasts two hours, and `endUntil` is compared as an
  // instant, the way the host picked it.
  private resolveOccurrences(
    startAt: Date,
    endAt: Date | null,
    timeZone: string,
    recurrence?: CreateEventInput['recurrence'],
  ): { startAt: Date; endAt: Date | null }[] {
    if (!recurrence) return [{ startAt, endAt }];

    const durationMs = endAt ? endAt.getTime() - startAt.getTime() : null;
    let maxCount = MAX_OCCURRENCES;
    let untilMs: number | null = null;

    if (recurrence.endType === 'count') {
      if (!recurrence.endCount) {
        throw new BadRequestException(
          'endCount is required when endType is "count"',
        );
      }
      maxCount = Math.min(recurrence.endCount, MAX_OCCURRENCES);
    } else {
      if (!recurrence.endUntil) {
        throw new BadRequestException(
          'endUntil is required when endType is "date"',
        );
      }
      const until = new Date(recurrence.endUntil);
      if (
        Number.isNaN(until.getTime()) ||
        until.getTime() <= startAt.getTime()
      ) {
        throw new BadRequestException(
          "endUntil must be after the event's start",
        );
      }
      untilMs = until.getTime();
    }

    const occurrences: { startAt: Date; endAt: Date | null }[] = [];
    for (let index = 0; index < maxCount; index++) {
      const occurrenceStart = EventsService.addCadence(
        startAt,
        recurrence.cadence,
        index,
        timeZone,
      );
      if (untilMs !== null && occurrenceStart.getTime() > untilMs) break;
      const occurrenceEnd =
        durationMs !== null
          ? new Date(occurrenceStart.getTime() + durationMs)
          : null;
      occurrences.push({ startAt: occurrenceStart, endAt: occurrenceEnd });
    }
    return occurrences;
  }

  // The Nth occurrence's start, `index` cadence-steps after `base` (index 0
  // === `base` itself), stepped on the gathering's own `timeZone`. It used to
  // step with `setDate`/`setMonth` in the PROCESS zone, which is UTC in the
  // container, so a Lisbon series crossing the October change moved an hour
  // on the local clock. `occurrenceStartAt` owns the calendar arithmetic, the
  // month-overflow edge case and the rule for skipped and repeated hours.
  private static addCadence(
    base: Date,
    cadence: RecurrenceCadence,
    index: number,
    timeZone: string,
  ): Date {
    return occurrenceStartAt(base, cadence, index, timeZone);
  }

  async getBySlug(
    slug: string,
    viewerId: string,
    viewAs?: GuestPreviewRole,
  ): Promise<EventDetail> {
    const event = await this.loadEventOr404(slug);
    const isOrganizer = await this.assertCanView(event, viewerId);
    if (viewAs === undefined) return this.buildDetail(event, viewerId);
    // A guest preview is the organisers' own tool. Anyone else asking for
    // one is refused outright, so the parameter can never change what a
    // guest is shown.
    if (!isOrganizer) {
      throw new ForbiddenException(
        'Only an organiser can preview this event as a guest',
      );
    }
    return this.buildDetail(event, PREVIEW_STAND_IN_VIEWER_ID, {
      rsvpStatus: previewRsvpStatus(viewAs),
      isStandInOnRoster: event.visibility === EventVisibility.Community,
    });
  }

  /**
   * `scope` (MSG-10) — for an occurrence that belongs to a series,
   * `'future'` also applies the same patch to every LATER occurrence in the
   * series (`seriesIndex` strictly after this one), skipping any that are
   * already cancelled. `startAt`/`endAt` are deliberately never propagated —
   * each occurrence keeps its own date; only structural fields (title,
   * description, venue, audience, options, …) carry across. Per-occurrence
   * authorization isn't re-checked for the propagated siblings: the caller
   * already proved they organize THIS occurrence, every occurrence in a
   * series shares the same `hostId` (set once at series-create time), and
   * bulk-applying a structural edit across a series is exactly what
   * `'future'` scope is for. `'this'` (the default) is unchanged prior
   * behavior — a single event's own update.
   */
  async update(
    slug: string,
    userId: string,
    dto: UpdateEventInput,
    scope: SeriesScope = 'this',
    options: EventUpdateOptions = {},
  ): Promise<UpdatedEventDetail> {
    const event = await this.loadEventOr404(slug);
    await this.assertOrganizer(event.id, userId);
    // An event QueerPulse hosts keeps the family it was filed in. Siblings
    // under `scope: 'future'` share the host, so one check covers the series.
    if (
      dto.gatheringFamily !== undefined &&
      dto.gatheringFamily !== event.gatheringFamily &&
      (await this.isHostedByHouse(event))
    ) {
      throw houseMusicEventError('house_event_family_locked');
    }
    // A Music event QueerPulse hosts is open to every member, so a patch can
    // neither attach it to a community nor move it to another one. Clearing
    // the community, or resending the one it already has, saves as before.
    if (
      dto.communitySlug &&
      event.gatheringFamily === GatheringFamily.Music &&
      (await this.isHostedByHouse(event)) &&
      (event.communityId === null ||
        (await this.membership.slugById(event.communityId)) !==
          dto.communitySlug)
    ) {
      throw houseMusicEventError('music_event_community_unavailable');
    }
    const uploaderUserId = options.uploaderUserId ?? userId;

    // `seriesId`/`seriesIndex` are never patchable, so the sibling set can be
    // resolved from the unpatched row and the whole series written in ONE
    // transaction. The loop this replaced saved each occurrence on its own and
    // fanned notifications out as it went, so a throw part-way through left the
    // series half edited with no rollback, and attendees had already been told
    // about occurrences that no longer matched the ones behind them.
    const { startAt: _startAt, endAt: _endAt, ...seriesPatch } = dto;
    const futureSiblings =
      scope === 'future' && event.seriesId && event.seriesIndex !== null
        ? await this.events.find({
            where: {
              seriesId: event.seriesId,
              seriesIndex: MoreThan(event.seriesIndex),
              status: Not(EventStatus.Cancelled),
            },
          })
        : [];

    const applied: AppliedEventUpdate[] = [];
    await this.events.manager.transaction(async (manager) => {
      applied.push(
        await this.applyUpdate(event, userId, dto, manager, uploaderUserId),
      );
      for (const sibling of futureSiblings) {
        applied.push(
          await this.applyUpdate(
            sibling,
            userId,
            seriesPatch,
            manager,
            uploaderUserId,
          ),
        );
      }
    });

    // Everything with an effect OUTSIDE this transaction runs after it commits:
    // waitlist promotion takes its own transaction with a `pessimistic_write`
    // lock (nesting that inside ours would be a deadlock waiting to happen),
    // and a notification cannot be un-sent if the write it describes rolls back.
    for (const outcome of applied) {
      if (outcome.shouldReconcileWaitlist) {
        await this.rsvpService.reconcileWaitlist(outcome.event.slug);
      }
    }
    // One set across every occurrence: a member who RSVP'd to three dates of a
    // series hears about each of them, and the host's "N notified" still counts
    // that member once.
    const notifiedRecipientIds = new Set<string>();
    for (const outcome of applied) {
      if (outcome.materialChanges.length > 0) {
        const recipientIds = await this.notifyEventUpdated(
          outcome.event,
          userId,
          outcome.materialChanges,
        );
        for (const recipientId of recipientIds) {
          notifiedRecipientIds.add(recipientId);
        }
      }
    }
    // LOC-16: ask the venue's owner, after the write is durable. A series
    // edit under `scope: 'future'` can leave several occurrences newly
    // attached, so the owner is asked about the FIRST of them and the rest are
    // stamped as asked, matching `create()`'s one-ask-per-series rule.
    const venueAsks = applied.filter(
      (outcome) => outcome.venueOwnerToNotify !== null,
    );
    const [firstAsk] = venueAsks;
    if (firstAsk?.venueOwnerToNotify) {
      await this.notifyVenueOwnerBestEffort(
        firstAsk.event,
        firstAsk.venueOwnerToNotify,
      );
      for (const outcome of venueAsks.slice(1)) {
        await this.events.update(
          { id: outcome.event.id },
          { venueOwnerNotifiedAt: new Date() },
        );
      }
    }

    // A description's mentions fan out once per edit, whatever the scope: a
    // `'future'` series edit carries the same description to every later
    // occurrence, and one tag is one notification. The first occurrence with
    // something to tell names the gathering.
    const mentionOutcome = applied.find(
      (outcome) => outcome.descriptionMentionText !== '',
    );
    if (mentionOutcome) {
      await this.notifyDescriptionMentions(
        mentionOutcome.event,
        mentionOutcome.descriptionMentionText,
        userId,
      );
    }

    const saved = applied[0]?.event ?? event;
    return {
      ...(await this.buildDetail(saved, userId)),
      notifiedCount: notifiedRecipientIds.size,
    };
  }

  // The actual single-event patch — everything `update()` did before MSG-10
  // added series scope. Called once for the primary occurrence and, under
  // `scope: 'future'`, once more per later sibling (see `update()`'s doc).
  private async applyUpdate(
    event: Event,
    userId: string,
    dto: UpdateEventInput,
    // Present when this patch is part of a series edit: the save has to join
    // the caller's transaction so every occurrence lands together. The
    // side effects this method used to perform inline (waitlist reconciliation,
    // the attendee notification) are REPORTED back instead of run here, so the
    // caller can run them once the transaction has actually committed.
    manager: EntityManager | undefined,
    // Whose uploads a new cover is checked against: the acting user, or the
    // staff member when the admin path edits an event the house hosts.
    uploaderUserId: string,
  ): Promise<AppliedEventUpdate> {
    // A cancelled event is terminal: cancel() is the only way in and there is no
    // way back out. The update DTO only allows Draft | Published for status, so
    // any provided status is a reopen attempt and must be rejected.
    if (event.status === EventStatus.Cancelled && dto.status !== undefined) {
      throw new ConflictException('A cancelled event cannot be reopened');
    }

    // Shared-upload backstop (`checkImageSlot` with the `public-photo`
    // policy; `update` carries `@AcceptsStorageKeys('shared-upload')`): an
    // event is edited by its cohosts, so the interceptor exempts it and lets a cohost
    // re-save the currently stored cover whoever uploaded it. Runs BEFORE any
    // mutation, once per occurrence (a `scope: 'future'` series edit calls this
    // for each sibling against ITS own stored cover): a foreign cover is allowed
    // only when it is already this occurrence's stored value, so a cohost cannot
    // point the field at a new foreign upload.
    // The same check then refuses a new cover outside `isPublicPhotoKey`
    // with its reason code, since the cover is served by public photo
    // reference, which 404s any other key. This occurrence's stored cover
    // passes as it is, so an event already holding such a cover can still
    // save. No retire step: a replaced cover is never deleted here.
    checkImageSlot(
      uploaderUserId,
      dto.coverImageUrl,
      [event.coverImageUrl],
      IMAGE_SLOT_POLICIES['public-photo'],
    );

    // Resolve the EFFECTIVE community for this patch. `communitySlug`
    // (fix round 2 — was create()-only before) mirrors `create()`'s handling
    // exactly:
    //   - absent from the DTO -> leave `event.communityId` unchanged.
    //   - `null` or `''` -> explicit detach (`communityId = null`).
    //   - the slug of the community it is ALREADY hosted with -> unchanged,
    //     no re-check. A gathering filed before hosting needed staff standing
    //     keeps its community, and a client re-sending the whole form (or a
    //     `scope: 'future'` series edit) doesn't 403 its non-staff co-host.
    //   - any other non-empty slug -> resolve via `assertOwnerOrModBySlug`,
    //     THE SAME authorization `create()` uses (the `speakForCommunity`
    //     act: 404 `COMMUNITY_NOT_FOUND` for a missing community, a private
    //     community the caller is outside of, and a taken-down community for
    //     a caller who is not staff; 403 `COMMUNITY_TAKEN_DOWN` for its
    //     staff; 409 `COMMUNITY_ARCHIVED` for an archived one; 403
    //     `COMMUNITY_STAFF_ROLE_REQUIRED` unless they own, co-own or
    //     moderate it). Authorized against `userId`, the acting organizer
    //     already asserted above (host or co-host).
    let communityId = event.communityId;
    if (dto.communitySlug !== undefined) {
      communityId = await this.resolvePatchedCommunityId(
        event,
        dto.communitySlug,
        userId,
      );
    }

    // Community-only gatherings require a community — checked against the
    // EFFECTIVE post-patch community (just resolved above) and the EFFECTIVE
    // post-patch visibility, not just what's in this DTO. Covers both
    // directions: switching visibility to `community` with no community
    // resolved, AND detaching the community while visibility is still
    // `community` (frontend is expected to reset scope when detaching, but
    // the backend stays authoritative either way).
    const nextVisibility = dto.visibility ?? event.visibility;
    if (nextVisibility === EventVisibility.Community && !communityId) {
      throw new BadRequestException(
        'Community-only events require a community',
      );
    }

    // Guest communities (2026-10-08). A community moving into the lead seat
    // leaves its guest seat in the same transaction, so one community never
    // holds both. Clearing the lead leaves every guest where it is. The delete
    // runs after the event save below, while the save's write holds the event
    // row lock that a guest invite also takes, so an invite racing this move
    // either lands first and is removed here or reads the new lead and is
    // refused.
    const leadCommunityIdMovingIn =
      communityId !== null && communityId !== event.communityId
        ? communityId
        : null;

    // Same absent/null/uuid three-way as `communitySlug` above: absent
    // leaves the existing link (if any) unchanged, `null` explicitly
    // detaches it (falling back to plain-text `venue`), a uuid
    // resolves+validates the new link. Re-sending the venue the gathering
    // already has is a no-op: a listing that has since gone online-only, 18+,
    // closed or paused stays attached, so the host can still save every other
    // edit without being told to drop the venue first.
    let listingId = event.listingId;
    let venueListing: AttachableListingRef | null = null;
    if (dto.listingId !== undefined && dto.listingId !== event.listingId) {
      venueListing = dto.listingId
        ? await this.assertAttachableListing(dto.listingId, event)
        : null;
      listingId = venueListing?.id ?? null;
    }
    // LOC-16. A NEW venue is a new ask: the consent state, its stamp and the
    // "already asked" marker all reset together, so an owner never inherits
    // another venue's confirmation and the next ask is never suppressed by a
    // marker left over from a venue this gathering has since left.
    const isNewVenue = listingId !== event.listingId;

    // "Run by", in the same absent/null/uuid three-way as `listingId`.
    // Re-sending the stored value is a no-op, so an edit never re-checks a
    // link the gathering already holds. A new listing must be run by the
    // gathering's host, whose role decides when the link is cleared
    // (`clearUnmanagedFutureRunByLinks`), and by the organiser making the
    // edit, who speaks for the business by setting it.
    let runByListingId = event.runByListingId;
    if (
      dto.runByListingId !== undefined &&
      dto.runByListingId !== event.runByListingId
    ) {
      runByListingId = dto.runByListingId
        ? (
            await this.runByListings.assertCanRunGatherings(
              dto.runByListingId,
              presentActorIds([event.hostId, userId]),
            )
          ).id
        : null;
    }

    // LOC-16, and "Run by". A venue that is (or becomes) the business this
    // gathering names as "Run by" is confirmed here, with no ask: the host
    // runs that business, so the owner would be asked to consent to their
    // own gathering. That covers a new venue, and a pending venue the edit
    // now names as "Run by". An attachment already confirmed keeps its
    // stamp. Any other new venue resets to pending, as above.
    const shouldConfirmVenueAsRunBy =
      isVenueTheRunByListing(listingId, runByListingId) &&
      (isNewVenue ||
        event.venueConfirmation === EventVenueConfirmation.Pending);
    const venueConfirmationFields: Partial<Event> = shouldConfirmVenueAsRunBy
      ? {
          venueConfirmation: EventVenueConfirmation.Confirmed,
          venueConfirmedAt: new Date(),
          ...(isNewVenue ? { venueOwnerNotifiedAt: null } : {}),
        }
      : isNewVenue
        ? {
            venueConfirmation: EventVenueConfirmation.Pending,
            venueConfirmedAt: null,
            venueOwnerNotifiedAt: null,
          }
        : {};

    const oldStartAt = event.startAt;
    const oldCapacity = event.capacity;
    // Read before the patch lands, so the mention fan-out can tell a publish
    // and a description edit from everything else (`descriptionMentionText`).
    const oldStatus = event.status;
    const oldDescription = event.description;
    // Snapshot the material fields (when + where) before the patch so we can
    // tell afterwards whether the edit is worth notifying attendees about.
    const oldVenue = event.venue;
    const oldIsOnline = event.isOnline;
    const oldOnlineUrl = event.onlineUrl;
    // The street address and the arrival note are "where", exactly as much as
    // the venue name is — a host who moves the door and tells nobody is the
    // failure this notification exists to prevent (LOC-04).
    const oldAddress = event.address;
    const oldArrivalNotes = event.arrivalNotes;
    const oldNeighbourhood = event.neighbourhood;

    // Validate the resulting schedule (effective start/end after the patch).
    const nextStartAt =
      dto.startAt !== undefined ? new Date(dto.startAt) : event.startAt;
    const nextEndAt =
      dto.endAt !== undefined
        ? dto.endAt
          ? new Date(dto.endAt)
          : null
        : event.endAt;
    this.assertScheduleValid(nextStartAt, nextEndAt, { rejectPast: false });

    const wasAdultsOnly = event.formatDetails?.isAdultsOnly === true;
    // Read before the patch lands: a rename gives the event a new slug, and
    // the one it answers to now is kept as an old link (see the save below).
    const oldSlug = event.slug;

    Object.assign(event, {
      ...(dto.title !== undefined ? { title: dto.title } : {}),
      ...(dto.description !== undefined
        ? { description: dto.description }
        : {}),
      ...(dto.startAt !== undefined ? { startAt: new Date(dto.startAt) } : {}),
      ...(dto.endAt !== undefined
        ? { endAt: dto.endAt ? new Date(dto.endAt) : null }
        : {}),
      ...(dto.timezone !== undefined ? { timezone: dto.timezone } : {}),
      ...(dto.venue !== undefined ? { venue: dto.venue ?? null } : {}),
      ...(dto.listingId !== undefined ? { listingId } : {}),
      ...(dto.runByListingId !== undefined ? { runByListingId } : {}),
      ...venueConfirmationFields,
      ...(dto.isOnline !== undefined ? { isOnline: dto.isOnline } : {}),
      ...(dto.onlineUrl !== undefined
        ? { onlineUrl: dto.onlineUrl ?? null }
        : {}),
      ...(dto.capacity !== undefined ? { capacity: dto.capacity ?? null } : {}),
      ...(dto.visibility !== undefined ? { visibility: dto.visibility } : {}),
      ...(dto.status !== undefined ? { status: dto.status } : {}),
      ...(dto.coverImageUrl !== undefined
        ? { coverImageUrl: dto.coverImageUrl ?? null }
        : {}),
      ...(dto.communitySlug !== undefined ? { communityId } : {}),
      ...(dto.allowWaitlist !== undefined
        ? { allowWaitlist: dto.allowWaitlist }
        : {}),
      ...(dto.showAttendeeCount !== undefined
        ? { showAttendeeCount: dto.showAttendeeCount }
        : {}),
      // LOC-04/LOC-18. Absent leaves the stored value alone; `null` or `''`
      // clears it; a value replaces it.
      ...(dto.address !== undefined
        ? { address: EventsService.blankToNull(dto.address) }
        : {}),
      ...(dto.arrivalNotes !== undefined
        ? { arrivalNotes: EventsService.blankToNull(dto.arrivalNotes) }
        : {}),
      ...(dto.neighbourhood !== undefined
        ? { neighbourhood: EventsService.blankToNull(dto.neighbourhood) }
        : {}),
      ...(dto.language !== undefined
        ? { language: EventsService.blankToNull(dto.language) }
        : {}),
      ...(dto.eventType !== undefined
        ? { eventType: EventsService.blankToNull(dto.eventType) }
        : {}),
      ...(dto.gatheringFamily !== undefined
        ? { gatheringFamily: dto.gatheringFamily ?? null }
        : {}),
      ...(dto.cost !== undefined
        ? { cost: EventsService.blankToNull(dto.cost) }
        : {}),
      ...(dto.costKind !== undefined ? { costKind: dto.costKind ?? null } : {}),
      ...(dto.paymentUrl !== undefined
        ? { paymentUrl: EventsService.blankToNull(dto.paymentUrl) }
        : {}),
      ...(dto.paymentInstructions !== undefined
        ? {
            paymentInstructions: EventsService.blankToNull(
              dto.paymentInstructions,
            ),
          }
        : {}),
      ...(dto.externalRsvpUrl !== undefined
        ? { externalRsvpUrl: EventsService.blankToNull(dto.externalRsvpUrl) }
        : {}),
      // Care (create-gathering v2). Both arrays REPLACE wholesale: the client
      // holds the whole selection, so a patch naming two themes means exactly
      // those two, and `null` clears. The strings follow the LOC-04 rule above.
      ...(dto.themes !== undefined
        ? { themes: EventsService.distinctKeys(dto.themes) }
        : {}),
      ...(dto.contentNotes !== undefined
        ? { contentNotes: EventsService.distinctKeys(dto.contentNotes) }
        : {}),
      ...(dto.houseRules !== undefined
        ? { houseRules: EventsService.blankToNull(dto.houseRules) }
        : {}),
      ...(dto.rsvpCutoff !== undefined
        ? { rsvpCutoff: dto.rsvpCutoff ?? null }
        : {}),
      // The questions MERGE per key, for the reason accessibility answers do
      // below: switching one question on must not switch the other two off.
      ...(dto.rsvpQuestions
        ? {
            rsvpQuestions: mergeRsvpQuestions(
              event.rsvpQuestions,
              dto.rsvpQuestions,
            ),
          }
        : {}),
      ...(dto.customRsvpQuestion !== undefined
        ? {
            customRsvpQuestion: EventsService.blankToNull(
              dto.customRsvpQuestion,
            ),
          }
        : {}),
      // Accessibility answers MERGE per question rather than replacing the
      // map: a host correcting "accessible toilet" must not silently blank
      // the other five answers back to unknown. The note replaces wholesale,
      // being one value.
      ...(dto.accessibility?.answers !== undefined
        ? {
            accessibilityAnswers: normalizeAccessibilityAnswers({
              ...normalizeAccessibilityAnswers(event.accessibilityAnswers),
              ...dto.accessibility.answers,
            }),
          }
        : {}),
      ...(dto.accessibility?.note !== undefined
        ? { accessibilityNote: dto.accessibility.note.trim() }
        : {}),
    });

    // Re-strip the details against the EFFECTIVE family: the one just patched
    // in, or (when the patch says nothing about family) the one already
    // stored. A host who moves a gathering from a potluck to a screening in
    // one patch, without resending the bag, must not keep "bring a dish" on a
    // gathering that no longer asks. Runs whenever either half moved, and only
    // then, so an unrelated title edit leaves the column untouched.
    if (
      dto.gatheringFamily !== undefined ||
      dto.formatDetails !== undefined ||
      dto.eventType !== undefined
    ) {
      const nextDetails =
        dto.formatDetails !== undefined
          ? (dto.formatDetails ?? null)
          : event.formatDetails;
      event.formatDetails = stripDisallowedDetails(
        event.gatheringFamily,
        nextDetails,
        event.eventType,
      );
      // An adults round needs an 18+ event, so the flag cannot go while the
      // Live game tab holds one. Runs per occurrence, so a series edit stops on
      // the first occurrence it would break. The query is skipped when the
      // event was never 18+.
      if (
        wasAdultsOnly &&
        event.formatDetails?.isAdultsOnly !== true &&
        (await eventHasAdultsRounds(manager ?? this.events.manager, event.id))
      ) {
        throw quizshowError('quizshow_quiz_has_adults_rounds');
      }
    }

    // A free gathering stores no price, checked against the EFFECTIVE kind
    // the same way the details bag is checked against the effective family: a
    // patch that sends only an amount to a gathering already marked free, or
    // only `costKind: 'free'` to one that has an amount, both end with `cost`
    // null. It runs on every patch, the same rule `create()` applies, so a row
    // that is free and still carries an old amount sheds it on its next save
    // whatever that save changed. The payment link and instructions follow
    // the same rule, since a free gathering has nothing to pay.
    if (event.costKind === 'free') {
      event.cost = null;
      event.paymentUrl = null;
      event.paymentInstructions = null;
    }

    // An event with an outside RSVP link has no seats here: the other site
    // owns them. Checked against the EFFECTIVE link, so a patch that only
    // sends a capacity to such an event also ends with `capacity` null. It
    // runs before the save and so before `capacityIncreased` compares
    // `oldCapacity` with the saved value, which lets a capped event that gains
    // a link promote its waitlist.
    if (event.externalRsvpUrl) {
      event.capacity = null;
    }

    // Pushing the start later makes an already-sent reminder premature — re-arm
    // it so the cron fires again against the new time.
    if (
      dto.startAt !== undefined &&
      event.startAt.getTime() > oldStartAt.getTime()
    ) {
      event.reminderSentAt = null;
    }

    // A rename moves the link: the event takes a slug built from its new
    // title and keeps answering to the old one through `event_slug_history`.
    // The link moves whenever a save sends a title the current slug was not
    // built from. An edit that only touches case or punctuation builds the
    // same base and keeps the link. An event renamed before this rule existed
    // (title already changed, slug still the old words) moves on its next
    // save that sends the title. Under `scope: 'future'` every occurrence
    // runs this on its own, so each one gets its own unique slug, exactly as
    // `create()` gives a new series one per occurrence. The slug base is
    // built only when the patch sends a title, so an edit that leaves the
    // title alone never touches the slug.
    const shouldGiveNewSlug =
      dto.title !== undefined &&
      !EventsService.isSlugBuiltFrom(
        oldSlug,
        EventsService.slugBaseFor(event.title),
      );

    let saved: Event;
    if (shouldGiveNewSlug) {
      saved = manager
        ? await this.saveRenamedEventWithNewSlug(event, oldSlug, manager)
        : await this.events.manager.transaction((renameManager) =>
            this.saveRenamedEventWithNewSlug(event, oldSlug, renameManager),
          );
    } else {
      saved = manager
        ? await manager.save(Event, event)
        : await this.events.save(event);
    }

    if (leadCommunityIdMovingIn !== null) {
      await (manager ?? this.events.manager).delete(EventCommunity, {
        eventId: event.id,
        communityId: leadCommunityIdMovingIn,
      });
    }

    // Growing capacity (or lifting it entirely) can free seats — pull the
    // waitlist head(s) up. Skip on non-published events (nothing to admit into).
    const shouldReconcileWaitlist =
      saved.status === EventStatus.Published &&
      capacityIncreased(oldCapacity, saved.capacity);

    // Material change → tell the people counting on this event. "Material" is
    // when (start time) or where (venue / online flag / online URL) — the two
    // things a member plans around. Trivial edits (title, description, cover,
    // capacity, visibility) deliberately do NOT notify: this is a "you need to
    // re-plan" signal, not a changelog, so it stays low-noise. Only published
    // events fan out — a draft is the organizers' private workspace, and a
    // cancelled event already got its own EventCancelled notice.
    const materialChanges: string[] = [];
    if (saved.startAt.getTime() !== oldStartAt.getTime()) {
      materialChanges.push('startAt');
    }
    if (
      saved.venue !== oldVenue ||
      saved.isOnline !== oldIsOnline ||
      saved.onlineUrl !== oldOnlineUrl ||
      saved.address !== oldAddress ||
      saved.arrivalNotes !== oldArrivalNotes ||
      saved.neighbourhood !== oldNeighbourhood
    ) {
      materialChanges.push('location');
    }
    // LOC-16: is there a venue owner who still has to be asked?
    //
    // Four separate edits arrive here and all four have to raise the ask
    // exactly once: attaching a venue for the first time, swapping one venue
    // for another, PUBLISHING a draft that already named a venue, and WIDENING
    // a `network`-scoped gathering to `public`/`members`. The last two are why
    // this is computed from the SAVED row rather than from `dto.listingId`:
    // neither of them touches the venue field at all, and both are the moment
    // the gathering first becomes something that can appear on a business's
    // public page.
    //
    // `venueOwnerNotifiedAt` is the idempotency key. It is stamped by
    // `notifyVenueOwnerBestEffort` after the send and cleared when the venue
    // itself changes, or when the bell's row hides the gathering and so
    // nobody was asked (F60), so no sequence of edits can ask the same owner
    // about the same attachment twice.
    const venueOwnerToNotify = await this.resolveVenueOwnerToNotify(
      saved,
      venueListing,
    );
    return {
      event: saved,
      shouldReconcileWaitlist,
      materialChanges:
        saved.status === EventStatus.Published ? materialChanges : [],
      venueOwnerToNotify,
      descriptionMentionText: EventsService.descriptionMentionText(
        oldStatus,
        oldDescription,
        saved,
      ),
    };
  }

  /**
   * The mentions a patch should notify, as `AppliedEventUpdate`
   * `descriptionMentionText` documents. A gathering that is not published
   * after the patch notifies nobody; one that just became published notifies
   * every mention its description carries; a published one whose description
   * changed notifies only the mentions the previous description lacked, since
   * everyone it tagged before was told then.
   */
  private static descriptionMentionText(
    oldStatus: EventStatus,
    oldDescription: string,
    saved: Pick<Event, 'status' | 'description'>,
  ): string {
    if (saved.status !== EventStatus.Published) return '';
    if (oldStatus !== EventStatus.Published) return saved.description;
    if (saved.description === oldDescription) return '';
    return mentionTokensText(
      mentionsAddedIn(oldDescription, saved.description),
    );
  }

  /**
   * Fans the mentions in `mentionText` out as `Mention` notifications from
   * `authorId`, the organizer whose save published or edited the
   * description, who is never notified of their own tag. `mentionText` is the
   * whole description on a publish, or just the newly added tokens on an
   * edit; the excerpt is always the live description's opening.
   *
   * Payload: `source: 'event'`, `eventSlug`, `eventId`, `actorId` and
   * `excerpt`, plus the `entityKind` and `entityRef` every mention row gets.
   * `MentionNotificationService` holds each recipient to the people the
   * gathering's own detail page admits.
   *
   * Runs after the save has committed and NEVER THROWS: `notify` is
   * best-effort on its own, and this guard keeps a failure anywhere on the
   * way from reaching the organizer's create or edit.
   *
   * `excludeUserIds` and the returned set are the batch's
   * (`EventBatchService.createBatch`): it walks its events in date order and
   * passes everyone an earlier date already reached, so a member tagged on
   * three dates hears once, at the first. The set is who this call reached,
   * empty when it reached nobody or failed. `create` and `update` pass no
   * exclusions and ignore the set. Public for `EventBatchService`.
   */
  async notifyDescriptionMentions(
    event: Event,
    mentionText: string,
    authorId: string,
    excludeUserIds: readonly string[] = [],
  ): Promise<Set<string>> {
    try {
      if (!mentionText.trim()) return new Set();
      const unnotified = await this.withoutAlreadyNotifiedMentions(
        event,
        mentionText,
      );
      if (!unnotified.text.trim()) return new Set();
      return await this.mentions.notify(
        unnotified.text,
        authorId,
        {
          actorId: authorId,
          source: 'event',
          eventSlug: event.slug,
          eventId: event.id,
          excerpt: truncateCharacters(
            event.description,
            EVENT_MENTION_EXCERPT_LENGTH,
          ),
        },
        [...unnotified.alreadyNotifiedUserIds, ...excludeUserIds],
      );
    } catch (error) {
      this.logger.warn(
        `Description mention fan-out failed for event ${event.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return new Set();
    }
  }

  /**
   * `mentionText` minus every mention this gathering's description already
   * notified, read back from the `Mention` rows the earlier fan-outs wrote
   * (payload `source: 'event'`, `eventId`, `entityKind`, `entityRef`). Keeps
   * one description tag to one notification across any number of
   * publish, unpublish and republish cycles, and a tag that was removed and
   * typed again stays quiet.
   *
   * A recurring series counts as one gathering: the rows of every occurrence
   * of `event.seriesId` count. `alreadyNotifiedUserIds` lists everyone those
   * rows reached, so a member first told through `@ana` is not told again
   * through a `c/` tag that also names them.
   */
  private async withoutAlreadyNotifiedMentions(
    event: Pick<Event, 'id' | 'seriesId'>,
    mentionText: string,
  ): Promise<{ text: string; alreadyNotifiedUserIds: string[] }> {
    const lookup = this.events.manager
      .getRepository(Notification)
      .createQueryBuilder('notification')
      .select(`"notification"."payload" ->> 'entityKind'`, 'entityKind')
      .addSelect(`"notification"."payload" ->> 'entityRef'`, 'entityRef')
      .addSelect(`"notification"."user_id"`, 'userId')
      .distinct(true)
      .where('"notification"."type" = :type', {
        type: NotificationType.Mention,
      })
      .andWhere(`"notification"."payload" ->> 'source' = :source`, {
        source: 'event',
      });
    if (event.seriesId) {
      lookup.andWhere(
        `("notification"."payload" ->> 'eventId') IN (SELECT "sibling"."id"::text FROM "events" "sibling" WHERE "sibling"."series_id" = :seriesId)`,
        { seriesId: event.seriesId },
      );
    } else {
      lookup.andWhere(`"notification"."payload" ->> 'eventId' = :eventId`, {
        eventId: event.id,
      });
    }
    const notifiedRows: Array<{
      entityKind: string;
      entityRef: string;
      userId: string;
    }> = await lookup.getRawMany();
    const notifiedRefs = new Set(
      notifiedRows.map((row) => `${row.entityKind}:${row.entityRef}`),
    );
    const bucketKindByKey: Record<keyof ExtractedMentions, string> = {
      members: 'member',
      communities: 'community',
      businesses: 'business',
      events: 'event',
      threads: 'thread',
    };
    const extracted = extractMentions(mentionText);
    const remaining = { ...extracted };
    for (const bucketKey of Object.keys(bucketKindByKey) as Array<
      keyof ExtractedMentions
    >) {
      remaining[bucketKey] = extracted[bucketKey].filter(
        (slug) => !notifiedRefs.has(`${bucketKindByKey[bucketKey]}:${slug}`),
      );
    }
    return {
      text: mentionTokensText(remaining),
      alreadyNotifiedUserIds: [
        ...new Set(notifiedRows.map((row) => row.userId)),
      ],
    };
  }

  /**
   * The listing whose owner should be asked about `event`, or null when
   * nobody should be (LOC-16).
   *
   * Null in every one of these cases, each for its own reason:
   *  - no venue attached, or the owner has already been asked;
   *  - the attachment is already `confirmed` (including the grandfathered
   *    pre-LOC-16 ones, which must not generate a retro-active ask for a link
   *    that has been on the page for months);
   *  - the gathering is a DRAFT, or scoped tighter than `members`. Neither can
   *    reach the venue's public page, so there is nothing to consent to, and
   *    naming an `invite_only` or `network` gathering to somebody outside its
   *    audience would be a disclosure this feature has no right to make;
   *  - the listing has nobody to ask (unclaimed, or its owner's account was
   *    erased). The attachment simply stays pending, which is the safe state.
   *
   * The inbox's takedown and space rules are read at send time by
   * `notifyVenueOwnerBestEffort` (the `venueOwnerBell` row), so the create
   * and batch paths share them (F60).
   */
  private async resolveVenueOwnerToNotify(
    event: Event,
    alreadyResolved: AttachableListingRef | null,
  ): Promise<AttachableListingRef | null> {
    if (!event.listingId) return null;
    if (event.venueConfirmation !== EventVenueConfirmation.Pending) return null;
    if (event.venueOwnerNotifiedAt !== null) return null;
    if (event.status !== EventStatus.Published) return null;
    if (
      event.visibility !== EventVisibility.Public &&
      event.visibility !== EventVisibility.Members
    ) {
      return null;
    }
    const listing =
      alreadyResolved && alreadyResolved.id === event.listingId
        ? alreadyResolved
        : await this.listingLookup.findAttachable(event.listingId);
    return listing && listing.ownerId ? listing : null;
  }

  /**
   * Tells a business's owner that a gathering has attached itself to their
   * venue, and stamps the attachment as asked (LOC-16).
   *
   * NO ACTOR ARGUMENT, deliberately. `NotificationsService.create`'s fourth
   * parameter runs the block/mute filter, and passing the host there would
   * mean a host the owner has blocked could attach a gathering to that owner's
   * business page and silently suppress the one warning they would ever get.
   * The bell names the venue and the gathering; who organised it is on the
   * gathering's own page.
   *
   * The stamp is written even if the notification write fails. A missing bell
   * is a missed message; a missing stamp is the same owner asked again on
   * every subsequent edit of the gathering.
   *
   * THE BELL FOLLOWS THE INBOX'S SPACE AND TAKEDOWN RULES (F60). The bell
   * opens the owner's venue inbox, so it is sent only for a gathering the
   * `venueOwnerBell` row in `EVENT_READ_SURFACES` keeps for the owner, read
   * through the same scope engine as the inbox: published, `public` or
   * `members`, clear of a moderator takedown, and a space's gathering only
   * for an owner with an effective role there or who organizes it. The row
   * has blocks off, so the warning still reaches an owner who blocked the
   * host, or whom the host blocked (user decision 2026-12-04); the inbox
   * itself keeps hiding a blocked host. When the row hides the gathering
   * nobody is asked, so the stamp this call's create path wrote ahead of
   * time is cleared: a later edit asks once the row keeps it. A failed read
   * sends nothing and fails nothing.
   *
   * Public for `EventBatchService`, which raises one ask per batch.
   */
  async notifyVenueOwnerBestEffort(
    event: Event,
    listing: AttachableListingRef,
  ): Promise<void> {
    const notifiedAt = new Date();
    try {
      if (
        listing.ownerId !== null &&
        !(await this.isKeptByVenueOwnerBell(event.id, listing.ownerId))
      ) {
        if (event.venueOwnerNotifiedAt !== null) {
          await this.events.update(
            { id: event.id },
            { venueOwnerNotifiedAt: null },
          );
          event.venueOwnerNotifiedAt = null;
        }
        return;
      }
      await this.events.update(
        { id: event.id },
        { venueOwnerNotifiedAt: notifiedAt },
      );
      event.venueOwnerNotifiedAt = notifiedAt;
      if (!listing.ownerId) return;
      await this.notifications.create(
        listing.ownerId,
        NotificationType.VenueEventAttachment,
        {
          source: 'listing',
          listingSlug: listing.slug,
          listingName: listing.name,
          eventSlug: event.slug,
          eventTitle: event.title,
        },
      );
    } catch {
      // Intentionally ignored: the gathering itself is already saved, and a
      // failed bell must not fail the host's create or edit.
    }
  }

  /** Whether the venue owner's bell may name this gathering: the
   *  `venueOwnerBell` row opened for the owner, one exists query by id. That
   *  row is the `venueOwnerInbox` row with blocks off, so the bell and the
   *  inbox share the status, tier, takedown and space rules (F60). */
  private async isKeptByVenueOwnerBell(
    eventId: string,
    ownerId: string,
  ): Promise<boolean> {
    const bellScope = await this.readScope.open('venueOwnerBell', ownerId);
    return bellScope
      .applyTo(
        this.events
          .createQueryBuilder('event')
          .where('"event"."id" = :eventId', { eventId }),
        'event',
      )
      .getExists();
  }

  /**
   * Fan an `EventUpdated` notification out to everyone with a stake in the
   * event — a live RSVP (going/maybe/waitlisted) or a standing invite — minus
   * the organizer who made the edit. Recipients are de-duplicated so a member
   * who is both invited and RSVP'd gets exactly one row per update (no spam),
   * mirroring the `EventCancelled` fan-out in `cancel()`.
   *
   * Resolves to the ids that actually hold a row afterwards, as
   * `createForRecipients` reports them: a member who switched gathering
   * updates off is dropped there, and an unread row absorbing the update
   * still counts. `update()` sums these into the host's "N notified".
   */
  private async notifyEventUpdated(
    event: Event,
    editorId: string,
    changes: string[],
  ): Promise<string[]> {
    const [rsvps, invites] = await Promise.all([
      this.rsvps.find({
        where: {
          eventId: event.id,
          status: In([
            RsvpStatus.Going,
            RsvpStatus.Maybe,
            RsvpStatus.Waitlisted,
          ]),
        },
      }),
      this.invites.find({
        where: { eventId: event.id, status: In(ADMITTING_INVITE_STATUSES) },
      }),
    ]);
    const recipientIds = await this.stakeholdersInsideHostingSpaces(
      [event],
      [
        ...rsvps.map((rsvp) => ({
          eventId: rsvp.eventId,
          userId: rsvp.userId,
        })),
        ...invites.map((invite) => ({
          eventId: invite.eventId,
          userId: invite.inviteeId,
        })),
      ].filter((stake) => stake.userId !== editorId),
    );
    if (recipientIds.length === 0) return [];
    return this.notifications.createForRecipients(
      recipientIds,
      NotificationType.EventUpdated,
      {
        eventId: event.id,
        // Carried so the MyEvents "What's changed" panel can deep-link the row
        // to the event card (the client keys events by slug, not uuid).
        eventSlug: event.slug,
        title: event.title,
        startAt: event.startAt.toISOString(),
        changes,
      },
    );
  }

  /**
   * The distinct stakeholders of `stakes`, in first-seen order, without the
   * ones who no longer stand in the space that leads the event they hold a
   * stake in (F46n, the space rule by effective role the reminders and
   * announcements apply): an update or cancel bell names an event whose
   * page they can no longer open. The host and co-hosts pass. A member with
   * a stake in several occurrences stays when any of those occurrences
   * admits them. No read when no community leads any of `events`.
   */
  private async stakeholdersInsideHostingSpaces(
    events: readonly Event[],
    stakes: readonly { eventId: string; userId: string }[],
  ): Promise<string[]> {
    const stakeholderIds = [...new Set(stakes.map((stake) => stake.userId))];
    const hasCommunityLedEvent = events.some(
      (event) => event.communityId !== null && event.communityId !== undefined,
    );
    if (!stakeholderIds.length || !hasCommunityLedEvent) {
      return stakeholderIds;
    }
    const candidateUserIdsByEventId = new Map<string, string[]>();
    for (const stake of stakes) {
      const bucket = candidateUserIdsByEventId.get(stake.eventId);
      if (bucket) {
        bucket.push(stake.userId);
      } else {
        candidateUserIdsByEventId.set(stake.eventId, [stake.userId]);
      }
    }
    const admittedByEventId =
      await this.audienceGate.candidatesInsideHostingSpaces(
        events,
        candidateUserIdsByEventId,
      );
    const admittedUserIds = new Set(
      [...admittedByEventId.values()].flatMap((admitted) => [...admitted]),
    );
    return stakeholderIds.filter((stakeholderId) =>
      admittedUserIds.has(stakeholderId),
    );
  }

  /**
   * `scope` (MSG-10) — `'future'` also cancels every LATER, not-yet-cancelled
   * occurrence in the same series (mirrors `update()`'s scope semantics
   * exactly, including skipping the per-sibling organizer re-check — see its
   * doc). `'this'` (the default) is unchanged prior behavior.
   */
  async cancel(
    slug: string,
    userId: string,
    scope: SeriesScope = 'this',
  ): Promise<EventDetail> {
    const event = await this.loadEventOr404(slug);
    await this.assertOrganizer(event.id, userId);

    // Resolve the whole set FIRST, then flip it in one statement. The loop this
    // replaced saved each occurrence and fanned its notifications out before
    // moving to the next, so a throw part-way through left the series half
    // cancelled with no rollback: some attendees had already been told the
    // gathering was off while later occurrences still read as published, and
    // the host got an error with no way to tell which was which.
    const futureSiblings =
      scope === 'future' && event.seriesId && event.seriesIndex !== null
        ? await this.events.find({
            where: {
              seriesId: event.seriesId,
              seriesIndex: MoreThan(event.seriesIndex),
              status: Not(EventStatus.Cancelled),
            },
          })
        : [];
    const cancelled = [event, ...futureSiblings];
    await this.events.update(
      { id: In(cancelled.map((occurrence) => occurrence.id)) },
      { status: EventStatus.Cancelled },
    );
    for (const occurrence of cancelled) {
      occurrence.status = EventStatus.Cancelled;
    }

    // Fan out AFTER the status is committed; mirrors EventRemindersService.
    // ONE notification for the whole cancellation, however many occurrences it
    // took off the calendar (ENG-141). This used to loop, writing a row and
    // firing a push per occurrence per attendee: a regular of a weekly group
    // cancelled thirty weeks out received thirty "Event cancelled" pushes in a
    // burst, and `EventCancelled` has no bundle key so nothing collapsed them.
    // Bundling alone would not have fixed it either — the push hangs off the
    // WRITE, and thirty writes are thirty pushes whether or not the rows merge.
    // Cancelling a series is one act, so it is one message.
    await this.notifyEventCancelled(cancelled, userId);

    // Pulse Live ends an open session as abandoned; its listener catches its
    // own errors.
    this.eventEmitter.emit(EVENT_CANCELLED, {
      eventIds: cancelled.map((occurrence) => occurrence.id),
    } satisfies EventCancelledEvent);

    return this.buildDetail(event, userId);
  }

  /**
   * Hard-delete a gathering: the row and, by cascade, everything hanging off
   * it. The narrow counterpart to `cancel()`.
   *
   * HOST ONLY, deliberately tighter than the `assertOrganizer` check every
   * other organizer action uses. A co-host is trusted to run the gathering,
   * which is why they may edit it and call it off. Destroying the record is a
   * different act: it ends the thing somebody else created and leaves them
   * nothing to point at afterwards, so it stays with the person whose
   * gathering it is.
   *
   * WHEN IT IS ALLOWED. A hard delete sends no notification and leaves nothing
   * to link to, so it must never be the way somebody with confirmed guests
   * makes a gathering disappear: an attendee who put it in their calendar
   * would find a dead link and no explanation of what happened. That leaves
   * exactly two openings. Either the gathering is already `Cancelled`, in
   * which case everyone with a stake has already been told it is off and
   * removing the record tells nobody anything new, or it has no live RSVPs
   * (going/maybe/waitlisted) and no pending invites, in which case there is
   * nobody to tell. Everything else is a 409 that names the fix: cancel it
   * first so the people who signed up are told, then delete it.
   *
   * The delete itself is one statement. Every child table (`event_rsvps`,
   * `event_cohosts`, `event_invites`, `event_cohost_invites`,
   * `event_lineup_entries`, `event_bookmarks`, `event_photos`,
   * `event_announcements`, `event_bans`) carries `ON DELETE CASCADE` on its
   * `event_id` foreign key, so Postgres clears them in the same statement.
   * `membership_card_scans.event_id` is the deliberate exception: a nullable,
   * FK-less column on an append-only scan log, left pointing at a gone event
   * on purpose so the record of who scanned what, and when, keeps its shape.
   *
   * GO TOGETHER (ENG-433). The cascade also takes the gathering's Go together
   * config, groups and entries, and each matched group chat would then keep
   * running as an ordinary house-owned group: its `event_match_group_id` is
   * nulled, so the banner and the closed-group guard keyed on it both stop
   * applying. `EVENT_DELETING` goes out first and the delete waits for it;
   * Go together's listener dissolves every matched chat the way the reconcile
   * pass does for a cancelled gathering. When that fails, the delete stops
   * here with a 503 and the gathering stays, so a retry finds it intact.
   */
  async remove(slug: string, userId: string): Promise<{ ok: true }> {
    const event = await this.loadEventOr404(slug);
    if (event.hostId !== userId) {
      throw new ForbiddenException('Only the host can delete an event');
    }

    // An already-cancelled gathering skips the stake check entirely: its
    // attendees were told when it was cancelled, so this delete owes them no
    // second announcement.
    if (event.status !== EventStatus.Cancelled) {
      const [liveAttendeeCount, hasPendingInvites] = await Promise.all([
        this.rsvps.count({
          where: {
            eventId: event.id,
            // The host's own seat is left out of the stake count. `create`
            // puts every host on their own roster, so counting that row would
            // leave a host unable to delete even an untouched gathering, and
            // the host deleting it is the one person who needs no telling.
            userId: Not(userId),
            status: In([
              RsvpStatus.Going,
              RsvpStatus.Maybe,
              RsvpStatus.Waitlisted,
            ]),
          },
        }),
        this.invites.exists({
          where: { eventId: event.id, status: EventInviteStatus.Pending },
        }),
      ]);
      if (liveAttendeeCount > 0 || hasPendingInvites) {
        // Name whichever stakes actually exist. A gathering blocked only by a
        // standing invitation used to report "(0 attending)", which read as a
        // contradiction of the refusal it was explaining.
        const stakes = [
          liveAttendeeCount > 0 ? `${liveAttendeeCount} attending` : null,
          hasPendingInvites ? 'invitations still open' : null,
        ].filter(Boolean);
        throw new ConflictException(
          `People still have a stake in this event (${stakes.join(', ')}). Cancel it first so they are told it is off, then delete it.`,
        );
      }
    }

    await this.windDownBeforeDelete(event.id);
    await this.events.delete({ id: event.id });
    return { ok: true };
  }

  /**
   * Runs every `EVENT_DELETING` listener and waits for all of them. A listener
   * that throws turns into a 503 naming what went wrong for the host; the
   * underlying error goes to the log.
   */
  private async windDownBeforeDelete(eventId: string): Promise<void> {
    try {
      await this.eventEmitter.emitAsync(EVENT_DELETING, {
        eventId,
      } satisfies EventDeletingEvent);
    } catch (error) {
      this.logger.error(
        `Could not wind down gathering ${eventId} before deleting it: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      throw new ServiceUnavailableException(
        "This event's Go together group chats could not be closed, so it was kept. Try deleting it again in a moment.",
      );
    }
  }

  /**
   * Tell everyone with a stake in a cancellation that it is off.
   *
   * `occurrences` is the whole set the cancel took down — one event for a
   * standalone gathering, the series tail for `scope=future`. Recipients are
   * the UNION across all of them, de-duplicated, so a regular who had RSVP'd
   * to every week gets one row rather than one per week.
   *
   * Recipients are anyone holding a live RSVP (going/maybe/waitlisted) OR a
   * standing invite, minus the organizer who just cancelled it. Invitees used
   * to be left out entirely (PRD-185): the invite stayed in their list, they
   * were never told, and accepting it handed them a confused 400 on the
   * follow-up RSVP. An invitation is a commitment the platform asked them to
   * answer, so its withdrawal is owed to them exactly as much as to somebody
   * who already said yes.
   *
   * The payload describes the FIRST (soonest) occurrence and carries
   * `occurrenceCount` so a series cancellation can say how many dates went
   * with it, rather than naming one date and leaving the other twenty-nine
   * unexplained.
   */
  private async notifyEventCancelled(
    occurrences: Event[],
    userId: string,
  ): Promise<void> {
    const [first] = occurrences;
    if (!first) return;
    const eventIds = occurrences.map((occurrence) => occurrence.id);
    const [rsvps, invites] = await Promise.all([
      this.rsvps.find({
        where: {
          eventId: In(eventIds),
          status: In([
            RsvpStatus.Going,
            RsvpStatus.Maybe,
            RsvpStatus.Waitlisted,
          ]),
        },
      }),
      this.invites.find({
        where: {
          eventId: In(eventIds),
          status: EventInviteStatus.Pending,
        },
      }),
    ]);
    const recipientIds = await this.stakeholdersInsideHostingSpaces(
      occurrences,
      [
        ...rsvps.map((rsvp) => ({
          eventId: rsvp.eventId,
          userId: rsvp.userId,
        })),
        ...invites.map((invite) => ({
          eventId: invite.eventId,
          userId: invite.inviteeId,
        })),
      ].filter((stake) => stake.userId !== userId),
    );
    if (recipientIds.length === 0) return;
    await this.notifications.createForRecipients(
      recipientIds,
      NotificationType.EventCancelled,
      {
        eventId: first.id,
        // Carried so the MyEvents panel can deep-link the row (client keys by slug).
        eventSlug: first.slug,
        title: first.title,
        startAt: first.startAt.toISOString(),
        // The series this cancellation belongs to, when it is one. Also the
        // bundle subject (`notification-bundling.ts`), so if some other path
        // ever cancels occurrences one at a time again, their rows collapse
        // onto the series instead of stacking.
        ...(first.seriesId ? { seriesId: first.seriesId } : {}),
        // How many dates came off. 1 for a plain gathering, which is what
        // every reader of this payload assumed before series existed.
        occurrenceCount: occurrences.length,
      },
    );
  }

  /**
   * `options.hostSlug`/`excludeSlug` are honoured on the 'upcoming' branch
   * only — see `ListEventsQuery`'s doc.
   *
   * `options.from`/`to`/`hood`/`type`/`q`/`cost` are the discovery filters
   * (LOC-17). They are applied IN SQL, never post-query, so a filtered browse
   * survives pagination: the old shape shipped whole pages to the client and
   * filtered them there, which under-reported every answer until the member
   * had scrolled the entire feed. `from`/`to`/`q` also apply to the 'past'
   * branch (a member narrowing their own history). 'hosting' honours `to`
   * alone, as an upper bound on the start: the wizard's "same as last time"
   * asks for `to=now`, so a host with twenty future dates still finds a
   * gathering that already started on the first page. The rest
   * are browse-only and ignored by `going`/`hosting`/`waitlisted`/`saved`,
   * which are already scoped by the viewer's own relationship to the event.
   *
   * The 'upcoming' branch also leaves out the events whose every hosting
   * community the viewer hid (`resolveUpcomingBrowseScope`), unless
   * `options.includeHidden` is set. No other branch reads the hidden list:
   * a member's own RSVPs, hosting and saved events stay whole.
   */
  async list(
    userId: string,
    filter: EventListFilter,
    page: number,
    options?: EventListOptions,
  ): Promise<EventSummary[]> {
    const now = new Date();
    const skip = (page - 1) * PAGE_SIZE;
    let events: Event[];
    // Set only by the 'hosting' branch, which already reads every co-host row
    // the viewer holds, so `summarize` can skip asking again.
    let knownCohostedIds: ReadonlySet<string> | undefined;

    if (filter === 'hosting') {
      const cohosted = await this.cohosts.find({ where: { userId } });
      const ids = cohosted.map((c) => c.eventId);
      knownCohostedIds = new Set(ids);
      // Applied to BOTH arms of the OR: bounding only the hosted arm would let
      // every future co-hosted date back onto the page. An unparseable `to`
      // leaves the list unbounded, the same way `applyDiscoveryFilters`
      // treats one.
      const hostingTo = options?.to ? new Date(options.to) : null;
      const startAtBound =
        hostingTo && !Number.isNaN(hostingTo.getTime())
          ? { startAt: LessThanOrEqual(hostingTo) }
          : {};
      // `hostingList` adds no status or tier: a host sees every date they run.
      const hostingWhere = eventReadFindWhere('hostingList');
      events = await this.events.find({
        where: [
          { ...hostingWhere, hostId: userId, ...startAtBound },
          ...(ids.length
            ? [{ ...hostingWhere, id: In(ids), ...startAtBound }]
            : []),
        ],
        order: { startAt: 'DESC' },
        take: PAGE_SIZE,
        skip,
      });
    } else if (filter === 'going' || filter === 'waitlisted') {
      // One join instead of "fetch my rsvp ids, then fetch events". Paginated.
      const status =
        filter === 'going' ? RsvpStatus.Going : RsvpStatus.Waitlisted;
      const attendingQb = this.events
        .createQueryBuilder('e')
        .innerJoin(EventRsvp, 'r', 'r.event_id = e.id')
        .where('r.user_id = :userId', { userId })
        .andWhere('r.status = :status', { status })
        // A member's own gatherings belong under 'hosting'. Every host holds
        // a 'going' row on what they create (`EventsService.create`), so
        // without this each one would be listed twice, and a busy host's
        // own dates would crowd the gatherings they are attending off the
        // first page. `IS DISTINCT FROM` keeps a gathering whose host erased
        // their account (NULL `host_id`) on its attendees' lists.
        .andWhere('e.host_id IS DISTINCT FROM :userId', { userId });
      // SEC-111: an RSVP held from before a block stays off the list, since
      // the event it points at now reads as missing to this member
      // (`attendingList`). So does one to an event a moderator took down, or
      // to a space's event once the member no longer stands in that space
      // (organizers keep theirs): the row's takedown and space rule, in SQL.
      (await this.readScope.open('attendingList', userId)).applyTo(
        attendingQb,
        'e',
      );
      events = await attendingQb
        // Property path (`startAt`), not the DB column: with the join + skip/take
        // this goes through TypeORM's distinct-id pagination pass, which resolves
        // ORDER BY via `findColumnWithPropertyPath` and throws on a raw column.
        .orderBy('e.startAt', 'ASC')
        .skip(skip)
        .take(PAGE_SIZE)
        .getMany();
    } else if (filter === 'past') {
      // Single join: my non-cancelled RSVPs to events that have already started.
      const pastQb = this.events
        .createQueryBuilder('e')
        .innerJoin(EventRsvp, 'r', 'r.event_id = e.id')
        .where('r.user_id = :userId', { userId })
        .andWhere('r.status IN (:...statuses)', {
          statuses: [RsvpStatus.Going, RsvpStatus.Maybe, RsvpStatus.Waitlisted],
        })
        // The exact logical inverse of the 'upcoming' branch's predicate
        // below: a gathering is past once it has started AND either states no
        // end at all or has already passed the end it stated. A three-day
        // festival therefore stays out of this list while it is still running.
        //
        // The claim is about the two PREDICATES, which partition time between
        // them so no instant reads as both past and upcoming. The two LISTS
        // are scoped differently (this one is the viewer's own RSVPs at any
        // status or visibility, that one is published and audience-gated), so
        // a gathering can still be absent from both, which is a scope
        // question rather than a schedule one.
        //
        // The null-end arm matches `hasEnded`'s strict reading in
        // `event-timing.ts`.
        .andWhere(ENDED_SQL, { now });
      // SEC-111: the same host block, takedown and space rules as the
      // 'going' branch (`pastList`).
      (await this.readScope.open('pastList', userId)).applyTo(pastQb, 'e');
      this.applyDiscoveryFilters(pastQb, {
        from: options?.from,
        to: options?.to,
        q: options?.q,
      });
      events = await pastQb
        // Property path (`startAt`) — see the join+pagination note above.
        .orderBy('e.startAt', 'DESC')
        .skip(skip)
        .take(PAGE_SIZE)
        .getMany();
    } else if (filter === 'saved') {
      // The member's bookmarked ("saved") events, most-recently-saved first.
      // One indexed join over `event_bookmarks`, paginated — the same shape as
      // the `going`/`waitlisted` branches above. (Was an honest empty stub until
      // the `event_bookmarks` entity landed — see BE-3.)
      events = await this.bookmarks.listSaved(userId, skip, PAGE_SIZE);
    } else {
      // 'upcoming' — published, future, public/members, plus network/community
      // gatherings the viewer's own gate admits (invite_only still surfaces
      // only via going/hosting/invited contexts and stays off the general
      // browse; the `browseUpcoming` surface's `discoverable` audience leaves
      // extended_network out too). Built by `buildUpcomingBrowseQuery`, which
      // the browse facet counts share.
      const scope = await this.resolveUpcomingBrowseScope(userId, now, options);
      events = await this.buildUpcomingBrowseQuery(scope, options ?? {}, null)
        // Sorting on the start alone puts a gathering that is ALREADY UNDER
        // WAY at the top of its window, above everything starting later, since
        // it started first. That is deliberate: a festival happening right now
        // is the most actionable thing in a "Today" chip, and the same ordering
        // is what `community-public.service.ts` and
        // `listing-venue-events.service.ts` settled on (the former says so at
        // its own `order: { startAt: 'ASC' }`). Ordering by the later of start and
        // end instead would be a product decision about which of the two a
        // member is really asking for.
        .orderBy('e.start_at', 'ASC')
        .skip(skip)
        .take(PAGE_SIZE)
        .getMany();
    }

    return this.summarize(events, userId, knownCohostedIds);
  }

  /**
   * `GET /events?facets=true` on the upcoming browse: one page of `list`
   * plus the honest `total` (every filter applied, so the client knows when
   * to stop paging) and, on the first page, `facets`: per filter option, how
   * many events picking it would give, counted with that option's group
   * lifted and every other filter plus the search applied. Every count runs
   * over `buildUpcomingBrowseQuery`, the builder the list itself uses, so the
   * two cannot drift. Later pages skip the facet scans: one filter run shares
   * them, and the client reads them off its first page.
   */
  async listBrowsePage(
    userId: string,
    page: number,
    options: EventListOptions,
    whenWindows: readonly EventWhenWindow[],
  ): Promise<EventBrowsePage> {
    const scope = await this.resolveUpcomingBrowseScope(
      userId,
      new Date(),
      options,
    );
    const baseFor = (lift: EventBrowseFacetGroup | null) =>
      this.buildUpcomingBrowseQuery(scope, options, lift);
    const [items, total, facets] = await Promise.all([
      this.list(userId, 'upcoming', page, options),
      baseFor(null).getCount(),
      page === 1
        ? this.countBrowseFacets(baseFor, whenWindows)
        : Promise.resolve(undefined),
    ]);
    return {
      items,
      total,
      page,
      pageSize: PAGE_SIZE,
      ...(facets ? { facets } : {}),
    };
  }

  /** The five facet groups, each over a fresh base with its own group
   *  lifted. See `event-browse-facets.ts` for each group's semantics. */
  private async countBrowseFacets(
    baseFor: (lift: EventBrowseFacetGroup) => SelectQueryBuilder<Event>,
    whenWindows: readonly EventWhenWindow[],
  ): Promise<EventBrowseFacets> {
    const [family, when, hood, type, cost] = await Promise.all([
      countFamilyFacets(baseFor('family')),
      countWhenFacets(baseFor('when'), whenWindows),
      countHoodFacets(baseFor('hood')),
      countTypeFacets(baseFor('type')),
      countCostFacets(baseFor('cost'), EventsService.FREE_COST_LABELS),
    ]);
    return { family, when, hood, type, cost };
  }

  /**
   * What scopes the upcoming browse besides its filters, read once per
   * request so the list and each facet count build from one answer: the
   * opened read surface and the "more from this host" host.
   *
   * The events whose every hosting community this viewer hid leave the
   * browse (`browseUpcoming`); `includeHidden` opens
   * `browseUpcomingShowingHidden`, which reads no hidden list.
   */
  private async resolveUpcomingBrowseScope(
    userId: string,
    now: Date,
    options: EventListOptions | undefined,
  ): Promise<UpcomingBrowseScope> {
    const readScope = await this.readScope.open(
      options?.includeHidden ? 'browseUpcomingShowingHidden' : 'browseUpcoming',
      userId,
    );
    let hostId: string | undefined;
    if (options?.hostSlug) {
      const hostProfile = await this.profiles.findOne({
        where: { slug: options.hostSlug },
      });
      // No such member -> a uuid that can never match, so the filter fails
      // closed (an empty result) instead of silently falling back to the
      // unfiltered upcoming feed.
      hostId = hostProfile?.userId ?? '00000000-0000-0000-0000-000000000000';
    }
    return { now, readScope, hostId };
  }

  /**
   * The upcoming browse query, unsorted and unpaginated: `list` sorts and
   * pages it, and the facet counts aggregate over it with one group's
   * discovery predicate lifted (`lift`). Everything else, the schedule, the
   * read surface (status, audience, moderation, blocks, hidden communities)
   * and the host scope, is never lifted. No joins, so a `COUNT(*)` over it
   * counts each event once.
   */
  private buildUpcomingBrowseQuery(
    scope: UpcomingBrowseScope,
    options: EventListOptions,
    lift: EventBrowseFacetGroup | null,
  ): SelectQueryBuilder<Event> {
    const { now } = scope;
    const upcomingQb = this.events
      .createQueryBuilder('e')
      // A gathering that is UNDERWAY is still upcoming: an overnight 23:00
      // to 04:00 night out used to vanish from browse at midnight, and a
      // three-day festival at the end of its first evening.
      //
      // The disjunct is deliberate, and the honest reading of it TODAY is
      // that it scans: `IDX_events_status_start_at` is a plain
      // `(status, start_at)` index (migration 1782692700000) and nothing
      // indexes `end_at` at all, so the planner has no second index to
      // combine the two arms with. What the shape buys is the option. The
      // first arm stays exactly as index-shaped as it was, so adding a
      // partial `(status, end_at) WHERE end_at IS NOT NULL` index later
      // would let the planner serve the second arm and OR the two results
      // together; that index is out of scope here (no migration in this
      // work). A `COALESCE(end_at, start_at) >= :now` formulation would
      // close that door on BOTH arms at once, which is the reason to write
      // it this way rather than that way. The 'past' branch above carries
      // the exact logical inverse of this predicate.
      .where(UPCOMING_OR_UNDERWAY_SQL, { now });
    // SEC-111: an event whose host and the viewer blocked each other either
    // way leaves the browse, its total and every facet count, the same rule
    // the detail gate (`assertCanView`) applies. The surface puts it, with
    // status, audience, moderation and hidden communities, in the query
    // itself, so pages stay full.
    scope.readScope.applyTo(upcomingQb, 'e');
    if (scope.hostId) {
      upcomingQb.andWhere('e.host_id = :hostId', { hostId: scope.hostId });
    }
    if (options.excludeSlug) {
      upcomingQb.andWhere('e.slug != :excludeSlug', {
        excludeSlug: options.excludeSlug,
      });
    }
    this.applyDiscoveryFilters(upcomingQb, options, lift);
    return upcomingQb;
  }

  /**
   * The LOC-17 discovery predicates, all in SQL.
   *
   * `hood` and `type` compare `lower(...)` on both sides rather than using
   * ILIKE, so "arroios" finds "Arroios" while "roio" finds nothing: these are
   * picked from a fixed list, and a substring match on a chosen value would
   * quietly widen the filter the member set.
   *
   * `q` reuses `searchByText`'s accent-folded haystack over
   * `title`/`venue`/`description`, plus `neighbourhood` so typing a
   * neighbourhood name into the search box works the way a member expects
   * ("Principe Real" finds "Príncipe Real").
   *
   * `family` is an exact enum match on `gathering_family`, served by
   * `IDX_events_gathering_family` (migration `1817080000000`), partial on
   * published rows because browse only ever reads those.
   *
   * `cost` reads the free-text column the way `isFreeCost` does. The two must
   * agree, or a card would carry a "free" chip that the free filter excludes.
   * `NULL`/empty counts as free: every gathering created before the column
   * existed was free as far as this platform ever knew.
   *
   * `lift` leaves one group's predicate off, so a browse facet count can ask
   * "how many would this group's options give, the rest applied"
   * (`buildUpcomingBrowseQuery`). `q` is never lifted. The predicates
   * themselves are spelled in `event-browse-facets.ts`, which the counts
   * group by, so the filter and its count compare the same expression.
   */
  private applyDiscoveryFilters(
    qb: SelectQueryBuilder<Event>,
    options: {
      from?: string;
      to?: string;
      hood?: string;
      family?: GatheringFamily;
      type?: string;
      q?: string;
      cost?: EventCostFilter;
    },
    lift: EventBrowseFacetGroup | null = null,
  ): void {
    // `from` / `to` describe a WINDOW, so the question is interval
    // intersection rather than where a single instant falls. A gathering
    // overlaps the window when it starts at or before the window's end AND it
    // ends at or after the window's start, reading a null `end_at` as ending
    // at its own start (the same strict reading as `hasEnded` in
    // `event-timing.ts`). Written point-in-time against `start_at` alone, the
    // "Today" chip dropped a three-day festival on its second morning and an
    // overnight party after midnight, because both started before the window
    // opened. Please do not "simplify" the `from` arm back to
    // `e.start_at >= :discoveryFrom`: that is the bug.
    //
    // The two bounds are independent. Only `to` is a pure upper bound on the
    // start; only `from` is a pure lower bound on the end; both together are
    // the full intersection; neither leaves the range unbounded.
    //
    // The `from` arm is a disjunct rather than
    // `COALESCE(e.end_at, e.start_at) >= :discoveryFrom` for the reason the
    // 'upcoming' branch above spells out: the first arm stays index-shaped
    // against `start_at`, so a partial `(status, end_at)` index added later
    // could serve the second one, while a COALESCE would close that door on
    // both arms at once.
    if (options.from && lift !== 'when') {
      const from = new Date(options.from);
      if (!Number.isNaN(from.getTime())) {
        qb.andWhere(discoveryFromSql('discoveryFrom'), { discoveryFrom: from });
      }
    }
    if (options.to && lift !== 'when') {
      const to = new Date(options.to);
      if (!Number.isNaN(to.getTime())) {
        qb.andWhere(discoveryToSql('discoveryTo'), { discoveryTo: to });
      }
    }
    if (options.hood && lift !== 'hood') {
      qb.andWhere(`${HOOD_FACET_KEY_SQL} = lower(:discoveryHood)`, {
        discoveryHood: options.hood.trim(),
      });
    }
    // The browse board's primary facet. An exact enum match, unlike the
    // case-insensitive `type` predicate below: this column is a closed
    // vocabulary the client sends verbatim, so there is no casing to forgive.
    if (options.family && lift !== 'family') {
      qb.andWhere(`${FAMILY_FACET_KEY_SQL} = :discoveryFamily`, {
        discoveryFamily: options.family,
      });
    }
    if (options.type && lift !== 'type') {
      qb.andWhere(`${TYPE_FACET_KEY_SQL} = lower(:discoveryType)`, {
        discoveryType: options.type.trim(),
      });
    }
    const term = options.q?.trim();
    if (term) {
      qb.andWhere(
        `${EVENT_DISCOVERY_SEARCH_HAYSTACK} LIKE ${foldedSearchTerm('discoveryPattern')} ESCAPE '\\'`,
        { discoveryPattern: `%${escapeLikeTerm(term)}%` },
      );
    }
    if (lift === 'cost') return;
    if (options.cost === 'free') {
      qb.andWhere(FREE_COST_SQL, {
        freeCostLabels: EventsService.FREE_COST_LABELS,
      });
    } else if (options.cost === 'paid') {
      qb.andWhere(PAID_COST_SQL, {
        freeCostLabels: EventsService.FREE_COST_LABELS,
      });
    }
  }

  // The SQL half of `isFreeCost` (event-response.ts). Kept beside the query
  // that uses it and asserted equal to the TypeScript half by
  // `events-discovery.spec.ts`, so the chip on a card and the filter that
  // produced the card cannot drift apart.
  private static readonly FREE_COST_LABELS = [
    'free',
    'gratis',
    'gratuito',
    'grátis',
    'free entry',
    'entrada livre',
    'entrada gratuita',
    '0',
    '0 eur',
    '0eur',
    'no cost',
  ];

  // '' and '   ' are "the host skipped this field", never a zero-length
  // street name. One place, so create() and update() cannot disagree.
  private static blankToNull(value: string | null | undefined): string | null {
    if (value === null || value === undefined) return null;
    const trimmed = value.trim();
    return trimmed === '' ? null : trimmed;
  }

  // A fresh array of the distinct keys, in the order given. The DTO already
  // refuses duplicates; this keeps a direct service caller from storing one,
  // and `null`/absent become the empty array the column holds for "none".
  private static distinctKeys<Key extends string>(
    keys: readonly Key[] | null | undefined,
  ): Key[] {
    return [...new Set(keys ?? [])];
  }

  // Cross-entity global search (SearchService) — mirrors the 'upcoming'
  // branch's visibility (public/members, plus the viewer's own network/
  // community gatherings) but drops the `start_at >= now` restriction so past
  // matches still surface. Accent-folded match over title / venue /
  // description.
  async searchByText(
    userId: string,
    term: string,
    limit: number,
  ): Promise<EventSummary[]> {
    const pattern = `%${escapeLikeTerm(term)}%`;
    const readScope = await this.readScope.open('globalSearch', userId);
    const searchQb = this.events
      .createQueryBuilder('e')
      .where(
        `${EVENT_SEARCH_HAYSTACK} LIKE ${foldedSearchTerm('pattern')} ESCAPE '\\'`,
        { pattern },
      );
    // SEC-111: the browse's host block rule applies to search too
    // (`globalSearch`), with its status, audience and moderation.
    readScope.applyTo(searchQb, 'e');
    const events = await searchQb
      .orderBy('e.start_at', 'DESC')
      .take(limit)
      .getMany();

    return this.summarize(events, userId);
  }

  /**
   * One page of the events a host runs in one family, split into upcoming,
   * past and cancelled. Upcoming runs soonest first; past and cancelled run
   * newest first. One extra row is read to report `hasMore`.
   */
  async listHostedInFamily(
    hostId: string,
    family: GatheringFamily,
    bucket: HostedEventBucket,
    page: number,
  ): Promise<{ items: EventSummary[]; hasMore: boolean }> {
    const now = new Date();
    const hostedQuery = this.events
      .createQueryBuilder('e')
      .where('e.host_id = :hostId', { hostId })
      .andWhere('e.gathering_family::text = :family', { family });
    if (bucket === 'upcoming') {
      hostedQuery
        .andWhere(`e.status <> 'cancelled'`)
        .andWhere(UPCOMING_OR_UNDERWAY_SQL, { now })
        .orderBy('e.startAt', 'ASC');
    } else if (bucket === 'past') {
      hostedQuery
        .andWhere(`e.status <> 'cancelled'`)
        .andWhere(ENDED_SQL, { now })
        .orderBy('e.startAt', 'DESC');
    } else {
      hostedQuery
        .andWhere(`e.status = 'cancelled'`)
        .orderBy('e.startAt', 'DESC');
    }
    const rows = await hostedQuery
      .addOrderBy('e.id', 'ASC')
      .skip((page - 1) * PAGE_SIZE)
      .take(PAGE_SIZE + 1)
      .getMany();
    const hasMore = rows.length > PAGE_SIZE;
    return {
      items: await this.summarize(rows.slice(0, PAGE_SIZE), hostId),
      hasMore,
    };
  }

  /**
   * The actual `event_cohosts` insert, extracted so both the admin add path
   * and the cohost-invite accept path
   * (`EventCohostInvitesService.respond`, authorized by the pending invite
   * itself; the acceptor need not be an organizer) share one place
   * that writes the roster row. Idempotent (`ON CONFLICT DO NOTHING`): a
   * no-op for the host, who is already an implicit organizer.
   *
   * House Music events: this is the single writer of `event_cohosts`, so it
   * holds the seat rule for the invite accept and the admin
   * add alike. A member who holds the Music manager & producer grant, or a
   * moderator or admin, cannot take a co-host seat on a Music event the house
   * hosts. The seat lock is taken first and the grant hook takes the same
   * lock, so a grant and a seat for one member never land together.
   */
  async addCohostByUserId(
    eventId: string,
    userId: string,
    // Optional so the invite-accept path can run this insert inside the SAME
    // transaction that flips the invite to `accepted` — the two writes have to
    // land together or not at all, or an accepted invite can end up with no
    // roster row and no way to retry (accepting twice 409s).
    manager?: EntityManager,
  ): Promise<void> {
    const eventRepository = manager
      ? manager.getRepository(Event)
      : this.events;
    const cohostRepository = manager
      ? manager.getRepository(EventCohost)
      : this.cohosts;
    const event = await eventRepository.findOne({ where: { id: eventId } });
    if (!event) {
      throw new NotFoundException('Event not found');
    }
    if (userId === event.hostId) {
      return;
    }
    if (
      event.gatheringFamily === GatheringFamily.Music &&
      (await this.isHostedByHouse(event))
    ) {
      const insertSeat = async (transactionManager: EntityManager) => {
        await lockCohostSeatsForMember(transactionManager, userId);
        const refusal = await cohostSeatRefusalFor(transactionManager, userId);
        if (refusal) throw houseMusicEventError(refusal);
        await transactionManager
          .createQueryBuilder()
          .insert()
          .into(EventCohost)
          .values({ eventId, userId })
          .orIgnore()
          .execute();
      };
      if (manager) {
        await insertSeat(manager);
      } else {
        await this.events.manager.transaction(insertSeat);
      }
      return;
    }
    await cohostRepository
      .createQueryBuilder()
      .insert()
      .into(EventCohost)
      .values({ eventId, userId })
      .orIgnore()
      .execute();
  }

  /**
   * True when the house account hosts this event. A member-hosted event never
   * reaches the house query: the host's user row is read first, and only a
   * system account is checked against the house id.
   */
  private async isHostedByHouse(
    event: Pick<Event, 'hostId'>,
  ): Promise<boolean> {
    if (!event.hostId) return false;
    const host = await this.usersService.findById(event.hostId);
    if (!host?.isSystem) return false;
    return isHouseAccountId(this.events.manager, event.hostId);
  }

  async removeCohost(
    slug: string,
    actorId: string,
    cohostSlug: string,
  ): Promise<{ ok: true }> {
    const event = await this.loadEventOr404(slug);
    await this.assertOrganizer(event.id, actorId);
    const profile = await this.profiles.findOne({
      where: { slug: cohostSlug },
    });
    if (profile) {
      await this.cohosts.delete({
        eventId: event.id,
        userId: profile.userId,
      });
    }
    return { ok: true };
  }

  /**
   * One RSVP status's own paginated page (`going` or `waitlisted`) — never
   * the whole guest list in one response. This used to be
   * `this.rsvps.find({ where: { eventId } })` with no `LIMIT` at all: an
   * uncapped (`capacity: null`) public gathering could accumulate an
   * unbounded number of `going` rows, all fetched (and post-query filtered)
   * on every dashboard load. `status` splits the single combined list into
   * the two the manage dashboard actually renders, and `paginate` bounds each
   * to `PAGE_SIZE` per page.
   */
  async attendees(
    slug: string,
    viewerId: string,
    status: AttendeeStatusFilter,
    page?: number,
    filters: { arrival?: AttendeeArrivalFilter; q?: string } = {},
  ): Promise<AttendeesPageDTO> {
    const event = await this.loadEventOr404(slug);
    const isOrganizer = await this.assertCanView(event, viewerId);
    const normalizedPage = normalizePage(page);
    const rsvpStatus =
      status === 'waitlisted' ? RsvpStatus.Waitlisted : RsvpStatus.Going;

    // The host turned off "Show attendee count" (ENG-140).
    //
    // The toggle used to hide only the NUMBER, on the detail card and in the
    // 8-person preview (`buildGoingAttendeesPreview` honours it). This route
    // did not, and the detail page calls it for every viewer, so a host who
    // had switched "who is coming" off was still handing each passer-by the
    // first page of their guest list — names and avatars. On a platform where
    // "who went" can out someone, that is the more serious half of the
    // promise, so the same flag now withholds the roster AND the counts here.
    // Organisers are unaffected: this is their own operational picture, and
    // the toggle only ever governed what OTHERS see.
    //
    // Withheld as an empty page with zeroed counts rather than a 403: the
    // event is public and the viewer is entitled to read it, they are simply
    // not entitled to the roster. A refusal would make a readable gathering
    // look broken.
    if (!event.showAttendeeCount && !isOrganizer) {
      return {
        items: [],
        total: 0,
        page: normalizedPage,
        pageSize: PAGE_SIZE,
        capacity: event.capacity,
        goingCount: 0,
        seatsTaken: 0,
        waitlistCount: 0,
        checkedInCount: 0,
      };
    }

    const qb = this.rsvps
      .createQueryBuilder('r')
      .where('r.event_id = :eventId', { eventId: event.id })
      .andWhere('r.status = :status', { status: rsvpStatus })
      .orderBy('r.waitlist_position', 'ASC')
      .addOrderBy('r.created_at', 'ASC');
    // Blocks only — deliberately NOT mutes. A block is a mutual severance, so
    // a blocked member must not surface in a list the viewer reads (same rule
    // `ProfilesService.searchMembers` applies to the directory). A mute is a
    // content-feed silence, not an "erase them from the guest list" tool:
    // dropping muted members here would misstate who is actually attending,
    // which the viewer may need to know for their own safety planning.
    // In-query (not the old post-query filter) so a page of `PAGE_SIZE`
    // attendees comes back full instead of silently short.
    this.blockFilter.excludeBlocked(qb, viewerId, '"r"."user_id"');
    // PRD-414: each attendee's own "Who can see you're going?" answer. A
    // non-organiser reads only the rows that answer admits them to (their own,
    // `everyone`, and `connections` when they are connected); organisers read
    // every row. In-query for the same full-page reason as the block filter,
    // so this page's `total` counts the rows this viewer may page through,
    // while `goingCount` and `seatsTaken` below keep counting everybody: a
    // hidden member still takes a seat, as a number with no face or name.
    // PRD-508: a member who used "Hide me for 24 hours" drops out for every
    // non-organiser reader but themself, like the member directory.
    if (!isOrganizer) {
      restrictToAttendeesVisibleTo(qb, viewerId, 'r');
      excludeSelfHiddenAttendees(qb, viewerId, 'r');
    }
    // Named rows only for active accounts, organisers included (see
    // `activeAttendeeAccountClause`). In-query so the page stays full; the
    // roster counts below still count everybody.
    qb.andWhere(
      EventsService.activeAttendeeAccountClause('"r"."user_id"'),
      EventsService.ACTIVE_ATTENDEE_ACCOUNT_PARAMETERS,
    );

    // The door's filters (Check-in tab). Arrival is the host's operational
    // picture, so only an organiser's going list honours it.
    //
    // Past the retention window the check-ins are no longer kept. The sweeper
    // clears the `checked_in_at` stamps only once a day, so for up to a day
    // some stamps still exist; the date rule (the one `rosterCounts` uses)
    // decides instead, so the answer never depends on the sweep's progress.
    // "expected" is then the whole going list, still ordered by name like the
    // in-window "Still to arrive" list, with the stamp filter dropped because
    // the stamps are gone or ignored. "arrived" is an empty page, and every
    // view carries a null stamp.
    const isAttendanceWindowClosed = isAttendanceCleared(
      event,
      this.config.get<number>('retention.eventAttendanceDays', 30),
    );
    const requestedArrival =
      isOrganizer && status === 'going' ? filters.arrival : undefined;
    const arrival = isAttendanceWindowClosed ? undefined : requestedArrival;
    const isClearedArrivedRequest =
      isAttendanceWindowClosed && requestedArrival === 'arrived';
    // Name order follows the requested "expected" view on both sides of the
    // window; only the in-window request also narrows to unstamped rows.
    const isNameOrdered = requestedArrival === 'expected';
    const searchTerm = filters.q?.trim() || undefined;
    const isProfileJoined = Boolean(isNameOrdered || arrival || searchTerm);
    if (isProfileJoined) {
      qb.innerJoin(Profile, 'p', '"p"."user_id" = "r"."user_id"');
    }
    if (arrival === 'expected') {
      qb.andWhere('"r"."checked_in_at" IS NULL');
    }
    if (isNameOrdered) {
      qb.orderBy('"p"."first_name"', 'ASC')
        .addOrderBy('"p"."last_name"', 'ASC')
        .addOrderBy('"r"."id"', 'ASC');
    } else if (arrival === 'arrived') {
      qb.andWhere('"r"."checked_in_at" IS NOT NULL')
        .orderBy('"r"."checked_in_at"', 'DESC')
        .addOrderBy('"r"."id"', 'ASC');
    }
    if (searchTerm) {
      qb.andWhere(
        `${foldedHaystack('p', PROFILE_NAME_SEARCH_COLUMNS)} LIKE ${foldedSearchTerm('attendeeSearch')} ESCAPE '\\'`,
        { attendeeSearch: `%${escapeLikeTerm(searchTerm)}%` },
      );
    }

    const mapAttendeeRows = async (rows: EventRsvp[]) => {
      if (!rows.length) return [];
      const rowUserIds = rows.map((r) => r.userId);
      const [profiles, inviterByInviteeId] = await Promise.all([
        this.profilesByUserIds(rowUserIds),
        isOrganizer
          ? this.loadInvitedByForPage(event.id, rowUserIds)
          : Promise.resolve(null),
      ]);
      return rows
        .filter((r) => profiles.has(r.userId)) // drop profile-less ghost rows
        .map((r) => {
          // ORGANISERS ONLY for the check-in stamp and the attendee's own
          // declared needs (LOC-07/LOC-03) — `toAttendeeView` omits all four
          // fields entirely for anybody else, and this route is never
          // `@Public()`.
          const view = toAttendeeView(r, profiles.get(r.userId), isOrganizer);
          if (isAttendanceWindowClosed) {
            view.checkedInAt = null;
          }
          // Waitlist ordering is organizer-only; hide positions from regular viewers.
          if (!isOrganizer) {
            view.waitlistPosition = null;
          }
          // ORGANISERS ONLY: the key is set solely when the map was loaded,
          // which happens for the host and co-hosts alone.
          if (inviterByInviteeId) {
            view.invitedBy = inviterByInviteeId.get(r.userId) ?? null;
          }
          return view;
        });
    };

    let items: Awaited<ReturnType<typeof mapAttendeeRows>>;
    let total: number;
    const resolvedPage = normalizedPage;
    const pageSize = PAGE_SIZE;
    if (isClearedArrivedRequest) {
      items = [];
      total = 0;
    } else if (isProfileJoined) {
      // The joined profile alias with quoted order keys breaks the distinct-id
      // query `paginate()` triggers, so the filtered and name-ordered paths
      // page with plain offset and limit. One profile per user keeps the
      // joined count exact.
      const rows = await qb
        .offset((normalizedPage - 1) * PAGE_SIZE)
        .limit(PAGE_SIZE)
        .getMany();
      total = await qb.getCount();
      items = await mapAttendeeRows(rows);
    } else {
      ({ items, total } = await paginate(qb, normalizedPage, mapAttendeeRows));
    }

    const counts = await this.rosterCounts(event);
    return {
      items,
      total,
      page: resolvedPage,
      pageSize,
      capacity: event.capacity,
      goingCount: counts.goingCount,
      seatsTaken: counts.seatsTaken,
      waitlistCount: counts.waitlistCount,
      // Who has physically arrived is the host's own operational picture;
      // a member reading a guest list never learns it. Withheld as 0 rather
      // than null on purpose: null means "no longer recorded" and the client
      // renders it as such, which would be the wrong message for somebody who
      // was never entitled to the number in the first place. No non-organiser
      // surface renders this field.
      checkedInCount: isOrganizer ? counts.checkedInCount : 0,
    };
  }

  /**
   * The door list, as a CSV an organiser can take offline (PRD-190).
   *
   * A host running a door with no signal, or handing the list to whoever is
   * on the desk, had no way to get it off the phone: the manage tab's
   * "Export" button fired a toast and nothing else. This is the real thing.
   *
   * ORGANISERS ONLY, enforced here rather than left to the route: the file
   * carries names, pronouns and the attendee's own declared access and
   * dietary needs, which is the most sensitive block this domain holds. It is
   * exactly the set `attendees()` already discloses to an organiser, in the
   * same order, so no reader gains anything from this route they could not
   * already read in the dashboard.
   *
   * NOT paginated, deliberately — a door list with page two missing is not a
   * door list. Bounded at `ATTENDEE_EXPORT_LIMIT` rows so a runaway gathering
   * cannot stream unboundedly; a truncated file is far better than a request
   * that never finishes, and the cap is well past any real Lisbon room.
   *
   * Every field goes through `toCsvField`, which quotes, escapes and
   * neutralizes spreadsheet formula injection — attendee-authored free text
   * (an access note) lands in a cell an organiser opens in Excel.
   */
  async attendeesCsv(slug: string, viewerId: string): Promise<string> {
    const event = await this.loadEventOr404(slug);
    await this.assertOrganizer(event.id, viewerId);

    const rows = await this.rsvps.find({
      where: {
        eventId: event.id,
        status: In([RsvpStatus.Going, RsvpStatus.Waitlisted]),
        // Active accounts only, the same line `attendees()` draws, so the
        // file and the dashboard name the same people and the row cap counts
        // only rows that can carry a name.
        userId: Raw(
          (userIdColumn) =>
            EventsService.activeAttendeeAccountClause(userIdColumn),
          EventsService.ACTIVE_ATTENDEE_ACCOUNT_PARAMETERS,
        ),
      },
      order: { status: 'ASC', waitlistPosition: 'ASC', createdAt: 'ASC' },
      take: EventsService.ATTENDEE_EXPORT_LIMIT,
    });
    const profiles = await this.profilesByUserIds(rows.map((r) => r.userId));

    const table = [
      [
        'name',
        'pronouns',
        'status',
        'waitlist position',
        'guests',
        'rsvped at',
        'checked in at',
        'access needs',
        'dietary needs',
        'rsvp pronouns',
        'custom answer',
      ],
      ...rows
        // Drop profile-less ghost rows, exactly as `attendees()` does — an
        // erased account leaves an RSVP row with nobody behind it.
        .filter((row) => profiles.has(row.userId))
        .map((row) => {
          const profile = profiles.get(row.userId)!;
          // The attendee's free-text answers go through `toAttendeeView`, the
          // same organiser view the dashboard reads, so the file and the
          // screen always agree. Every row is here with its answers filled,
          // whatever the attendee picked for "Who can see you're going?":
          // that setting governs other members, and these answers were
          // written for the host.
          const view = toAttendeeView(row, profile, true);
          return [
            `${profile.firstName} ${profile.lastName}`.trim(),
            profile.pronouns ?? '',
            row.status,
            row.waitlistPosition === null ? '' : String(row.waitlistPosition),
            String(row.guestCount ?? 0),
            row.createdAt.toISOString(),
            row.checkedInAt ? row.checkedInAt.toISOString() : '',
            view.accessNeeds ?? '',
            view.dietaryNeeds ?? '',
            view.pronouns ?? '',
            view.customAnswer ?? '',
          ];
        }),
    ];
    return table.map((row) => toCsvRow(row)).join('\n');
  }

  /**
   * The four numbers the door needs, in one query: how many members are
   * going, how many SEATS that is once declared guests are counted, how many
   * are waiting, and how many have been checked in (LOC-03/LOC-07).
   *
   * Public because `EventCheckInService` returns the same block after every
   * check-in, and two places computing "expected vs arrived" from two
   * different definitions is exactly how a door desk ends up arguing with a
   * dashboard.
   *
   * `checkedInCount` IS NULLABLE, and the null is load-bearing.
   * `EventAttendanceRetentionService` erases `checked_in_at` once a gathering
   * is past the retention window, so the `FILTER (WHERE checked_in_at IS NOT
   * NULL)` below would count the cleared rows as zero arrivals and report "0
   * arrived of 40 going" for a gathering that was full. Past the window the
   * count is no longer knowable, so it is `null` ("no longer recorded") and the
   * caller renders that rather than a number.
   *
   * ZERO STILL MEANS ZERO. Inside the window a gathering nobody turned up to
   * genuinely reports 0, which is the distinction this whole change exists to
   * preserve.
   *
   * Takes the EVENT rather than an id because the retention decision needs its
   * date, and both callers already hold the loaded row. Fetching it here would
   * add a query to the door's hot path, which runs this on every check-in.
   */
  async rosterCounts(event: Pick<Event, 'id' | 'startAt' | 'endAt'>): Promise<{
    goingCount: number;
    seatsTaken: number;
    waitlistCount: number;
    checkedInCount: number | null;
  }> {
    const row = await this.rsvps
      .createQueryBuilder('r')
      .select(`COUNT(*) FILTER (WHERE r.status = :going)`, 'goingCount')
      .addSelect(
        `COUNT(*) FILTER (WHERE r.status = :going) + COALESCE(SUM(r.guest_count) FILTER (WHERE r.status = :going), 0)`,
        'seatsTaken',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE r.status = :waitlisted)`,
        'waitlistCount',
      )
      .addSelect(
        `COUNT(*) FILTER (WHERE r.status = :going AND r.checked_in_at IS NOT NULL)`,
        'checkedInCount',
      )
      .where('r.event_id = :eventId', { eventId: event.id })
      .setParameters({
        going: RsvpStatus.Going,
        waitlisted: RsvpStatus.Waitlisted,
      })
      .getRawOne<{
        goingCount: string;
        seatsTaken: string;
        waitlistCount: string;
        checkedInCount: string;
      }>();
    // Read from the same config key the sweeper reads, through the same shared
    // helper, so the window that ERASES the records and the window that stops
    // REPORTING them are one number and cannot drift apart.
    const attendanceCleared = isAttendanceCleared(
      event,
      this.config.get<number>('retention.eventAttendanceDays', 30),
    );
    return {
      goingCount: Number(row?.goingCount ?? 0),
      seatsTaken: Number(row?.seatsTaken ?? 0),
      waitlistCount: Number(row?.waitlistCount ?? 0),
      checkedInCount: attendanceCleared
        ? null
        : Number(row?.checkedInCount ?? 0),
    };
  }

  /**
   * `GET /communities/:slug/pulse`'s events lane — a community's own
   * upcoming (published, future-dated) gatherings, soonest-first.
   *
   * AUDIENCE-GATED, like every other read of a gathering. It used not to be:
   * the original reasoning was that "a community's own page showing its own
   * tagged events isn't the public discovery surface `audienceGate` guards",
   * and that is wrong for the three narrowing tiers. `invite_only`, `network`
   * and `extended_network` exist precisely to make an audience SMALLER than
   * the room a gathering is filed in, so a plain roster member was reading
   * gatherings that were never addressed to them: a house party invited to
   * eleven people, listed to four hundred. `community` visibility is the one
   * tier this lane can admit freely, and `filterViewable` admits it for a
   * member of that community anyway, so nothing legitimate is lost.
   *
   * The cheaper `discoverable` predicate suits a paginated browse. This lane
   * reads a fetched set, so `filterViewable` gates it: it is the method that
   * knows about invited members, second-degree viewers and the organizer
   * bypass. It batches every lookup it needs for the whole page.
   * The `communityLane` surface records it as its `fullGate` audience.
   *
   * OVER-FETCH THEN SLICE. Filtering happens after the fetch, so asking for
   * exactly `limit` rows would hand back a short lane whenever any of them
   * were narrowed. `OVER_FETCH_FACTOR` rows are read and the survivors are
   * cut back to `limit`. A community whose next twenty gatherings are all
   * invite-only can still return fewer than `limit`, which is the honest
   * answer: those gatherings are not this member's to see.
   *
   * Moderator takedowns are excluded here too — the pulse had no such filter,
   * so a gathering a moderator had removed still surfaced on the community's
   * own page. A gathering a space leads stays only for a viewer holding an
   * effective role in that space (the space rule inside `filterViewable`),
   * which matters for a guest row whose lead is a space.
   *
   * Card shaping (`toEventSummary`) is reused as-is, now with the viewer, so
   * `myRsvpStatus` and `isBookmarked` are real rather than always
   * `null`/`false` — see `CommunityPulseService`, which has the caller's id
   * and simply was not passing it on.
   *
   * GUEST ROWS (2026-10-08). Gatherings this community joined as an accepted
   * guest list here too, each carrying `hostedAs: 'guest'` and the lead it
   * names. A private lead is withheld, `communityId` included, from a viewer
   * who is neither on its roster nor an organiser.
   */
  async listUpcomingByCommunity(
    communityId: string,
    viewerId: string,
    limit = 5,
  ): Promise<CommunityUpcomingEventSummary[]> {
    const now = new Date();
    const readScope = await this.readScope.open('communityLane', viewerId);
    const qb = this.events
      .createQueryBuilder('e')
      // The community's own gatherings and the ones it joined as an
      // ACCEPTED guest (2026-10-08). Quoted snake_case inside the raw
      // fragment: TypeORM leaves a camelCase path there unrewritten.
      .where(
        `(e.community_id = :communityId OR ${acceptedGuestExistsSql(
          '"e"."id"',
          'upcoming_guest',
          '"upcoming_guest"."community_id" = :communityId',
        )})`,
        { communityId },
      )
      // Underway counts as upcoming here too, so a community's own pulse
      // keeps showing tonight's party while it is happening. See `list`'s
      // 'upcoming' branch for what this disjunct costs today and what it
      // keeps open.
      .andWhere(UPCOMING_OR_UNDERWAY_SQL, { now });
    // SEC-111: status, takedowns and blocks in-query (`communityLane`), ahead
    // of the over-fetch, so a blocked host's events never take a place in the
    // lane.
    readScope.applyTo(qb, 'e');
    const candidates = await qb
      .orderBy('e.start_at', 'ASC')
      .take(limit * EventsService.PULSE_OVER_FETCH_FACTOR)
      .getMany();
    if (!candidates.length) return [];

    const events = (await readScope.keep(candidates)).events.slice(0, limit);
    if (!events.length) return [];

    // `summarize`, not a hand-rolled copy of it. This lane used to inline its
    // own going-count, crop and host-profile lookups purely because it had no
    // viewer to compute `myRsvpStatus`/`isBookmarked` with, and that copy had
    // already fallen behind: it hardcoded both to `null`/`false`, so a member
    // reading their own community's pulse could not see they were already
    // going to one of its gatherings.
    // The leads are read once and shared: `summarize` names them on the
    // cards, `withCommunityHosting` names a guest row's lead. The listed
    // community is the page the viewer is reading, so its own rows are never
    // withheld from them.
    const leadVisibility = await this.resolveLeadCommunities(events, viewerId, {
      viewableCommunityId: communityId,
    });
    const summaries = await this.summarize(
      events,
      viewerId,
      undefined,
      leadVisibility,
    );
    return this.withCommunityHosting(
      events,
      summaries,
      communityId,
      leadVisibility,
    );
  }

  /**
   * `GET /profiles/:slug/events`: the events `memberUserId` hosts or
   * co-hosts, as `viewerId` may see them. The caller has already passed the
   * profile gate (`ProfilesService.findBySlugOrThrow`) and the limited-card
   * rule (`canViewFull`); this method answers for the events alone.
   *
   * Published only, so drafts and cancelled dates stay off. Moderator
   * takedowns are excluded, and so is any event whose host and the viewer
   * have blocked each other either way (`BlockFilterService.excludeBlocked`
   * on `e.host_id`; an erased host passes). Communities the viewer hid from
   * browse are NOT applied here (product call, 2026-10-26): a profile is a
   * look at one member, and hiding a community's events from Discover was
   * never meant to edit what other people's profiles say about them.
   *
   * A VISITOR gets the browse audience (`profileVisitor`, the same
   * `discoverable` audience `list`'s `hostSlug` lane applies): public/members,
   * network to the host's connections, community to that community's
   * members, and invite_only and extended_network never. The OWNER
   * (`profileOwner`) skips that audience, which only checks the viewer's
   * connections and so would drop their own network events, and reads every
   * tier that shows to someone on a profile: public, members, network and
   * community. invite_only and extended_network stay off for the owner too,
   * so the section shows what a visitor could find there.
   *
   * SERIES. A recurring series lists once: its next date in `upcoming`, its
   * latest in `past`. The fold runs in SQL: an inner `DISTINCT ON
   * (SERIES_FOLD_KEY_SQL)` picks one id per series over the full predicate,
   * and the outer query orders those ids and takes the `*_LIMIT`. However
   * many dates a series has, it costs the section one row, so standalone
   * events always keep their place.
   *
   * Attendance never counts: there is no RSVP arm, so an event the member is
   * only going to never lists. The viewer's own fields on each card
   * (`myRsvpStatus`, `isBookmarked`) are `summarize`'s, unchanged.
   *
   * The member's events come from `HOSTED_OR_COHOSTED_BY_MEMBER_SQL`, an
   * `e.id IN` over a `UNION` of hosted ids (`IDX_events_host_id`) and
   * co-hosted ids (`IDX_event_cohosts_user_id`), so each arm is an index
   * scan and the rest of the predicate only reads the member's own events.
   */
  async listForMemberProfile(
    memberUserId: string,
    viewerId: string,
  ): Promise<ProfileEventsResponse> {
    const now = new Date();
    const isOwnProfile = viewerId === memberUserId;
    const readScope = await this.readScope.open(
      isOwnProfile ? 'profileOwner' : 'profileVisitor',
      viewerId,
    );

    const baseQb = this.events
      .createQueryBuilder('e')
      .where(HOSTED_OR_COHOSTED_BY_MEMBER_SQL, { memberId: memberUserId });
    readScope.applyTo(baseQb, 'e');

    // One occurrence per series, `direction` deciding which: ASC keeps a
    // series' earliest qualifying date, DESC its latest. The inner query is a
    // clone of the base, so every clause and parameter above carries into it
    // unchanged; `getParameters` hands those parameters (plus `:now`) to the
    // outer query, which binds them when it runs. The outer alias differs
    // from the inner `e` so neither reads as the other.
    const listOnePerSeries = (
      scheduleSql: string,
      direction: 'ASC' | 'DESC',
      limit: number,
    ): Promise<Event[]> => {
      const foldedIdsQb = baseQb
        .clone()
        .select('e.id', 'id')
        .distinctOn([SERIES_FOLD_KEY_SQL])
        .andWhere(scheduleSql, { now })
        // Postgres requires the `DISTINCT ON` key to lead the ORDER BY; the
        // two columns after it choose which row of each group survives.
        .orderBy(SERIES_FOLD_KEY_SQL, 'ASC')
        .addOrderBy('e.start_at', direction)
        .addOrderBy('e.id', direction);
      return this.events
        .createQueryBuilder('listed_event')
        .where(`listed_event.id IN (${foldedIdsQb.getQuery()})`)
        .setParameters(foldedIdsQb.getParameters())
        .orderBy('listed_event.start_at', direction)
        .addOrderBy('listed_event.id', direction)
        .take(limit)
        .getMany();
    };
    const [upcomingEvents, pastEvents] = await Promise.all([
      listOnePerSeries(
        UPCOMING_OR_UNDERWAY_SQL,
        'ASC',
        MEMBER_PROFILE_UPCOMING_LIMIT,
      ),
      listOnePerSeries(ENDED_SQL, 'DESC', MEMBER_PROFILE_PAST_LIMIT),
    ]);

    // One `summarize` for both lists, so each batched lookup runs once, over
    // the listed rows only. It keeps the input order, which is what lets the
    // split below work.
    const listedEvents = [...upcomingEvents, ...pastEvents];
    const summaries = await this.summarize(listedEvents, viewerId);
    const cards = summaries.map((summary, index) => ({
      ...summary,
      role: memberEventRole(listedEvents[index]!, memberUserId),
    }));
    return {
      upcoming: cards.slice(0, upcomingEvents.length),
      past: cards.slice(upcomingEvents.length),
    };
  }

  /**
   * Whether a moderator hid or removed this event (SEC-117). The same
   * moderation state `assertCanView` reads, for callers that act as an
   * organiser and so never pass through that gate's takedown check.
   */
  async isTakenDown(eventId: string): Promise<boolean> {
    const moderation = await this.contentModeration.stateFor(
      EVENT_MODERATION_SUBJECT_TYPE,
      eventId,
    );
    return moderation.hidden || moderation.removed;
  }

  async isOrganizer(eventId: string, userId: string): Promise<boolean> {
    const event = await this.events.findOne({ where: { id: eventId } });
    if (!event) return false;
    if (event.hostId === userId) return true;
    return this.cohosts.exists({ where: { eventId, userId } });
  }

  // Public for EventLineupService.getLineup.
  // Enforces read visibility and returns whether the viewer is an organizer (so
  // callers can reuse the fact without a second lookup). Non-viewable events are
  // reported as 404 so their existence isn't leaked: a takedown, a block either
  // way with the host (SEC-111, the same exception an unknown slug gets in
  // `loadEventOr404`) and a draft read as missing to everyone but an
  // organizer. The rule is the `eventDetail` surface.
  async assertCanView(event: Event, viewerId: string): Promise<boolean> {
    return (await this.readScope.assertViewable(event, viewerId)).isOrganizer;
  }

  // --- internals ---

  private async assertOrganizer(
    eventId: string,
    userId: string,
  ): Promise<void> {
    if (!(await this.isOrganizer(eventId, userId))) {
      throw new ForbiddenException('Only the host or a co-host can do that');
    }
  }

  private assertScheduleValid(
    startAt: Date,
    endAt: Date | null,
    opts: { rejectPast: boolean },
  ): void {
    // The rules live in `event-schedule-rules.ts` so the batch can name the
    // row that breaks one; the messages here stay the ones `create` and
    // `update` have always sent.
    const problem = eventScheduleProblem(startAt, endAt, opts);
    if (problem === 'startInPast') {
      throw new BadRequestException('startAt must be in the future');
    }
    if (problem === 'endNotAfterStart') {
      throw new BadRequestException('endAt must be after startAt');
    }
    if (problem === 'spanTooLong') {
      throw new BadRequestException(
        `endAt must be at most ${MAX_GATHERING_SPAN_DAYS} days after startAt`,
      );
    }
  }

  /**
   * Resolves a `listingId` payload value to a validated attach target. 400s
   * (not 404; this is a create/update input, not a route lookup) when it isn't
   * a real, live, linkable listing. Mirrors `assertMemberBySlug`'s "resolve +
   * authorize, or throw" shape for `communitySlug`, and returns the full ref
   * so the caller can ask the venue's owner for consent (LOC-16).
   *
   * THE SECOND CHECK IS THE POINT (LOC-16). A venue owner who detaches a
   * gathering from their business has said no, and without this the host could
   * simply re-attach it, making "the owner can detach" mean "the owner can
   * detach for five seconds". Refused for that listing and that gathering
   * only: the host stays free to name any other venue, or to write the same
   * venue's name into the free-text `venue` field, which is their own
   * statement about where to go and never appears on the business's page.
   */
  private async assertAttachableListing(
    listingId: string,
    event?: Event,
  ): Promise<AttachableListingRef> {
    if (event && event.venueDetachedListingId === listingId) {
      throw new BadRequestException(
        'This venue removed this event from its page',
      );
    }
    const listing = await this.listingLookup.findAttachable(listingId);
    if (!listing) {
      throw new BadRequestException('Venue listing not found');
    }
    return listing;
  }

  /**
   * The event a slug names. A slug no event holds any more may be one a
   * renamed event used before, kept in `event_slug_history`: that resolves to
   * the event as it is now, so the detail carries its CURRENT slug and the
   * frontend redirects the old link to it.
   */
  private async loadEventOr404(slug: string): Promise<Event> {
    const event = await this.events.findOne({ where: { slug } });
    if (event) return event;
    const retiredSlug = await this.slugHistory.findOne({ where: { slug } });
    const renamedEvent = retiredSlug
      ? await this.events.findOne({ where: { id: retiredSlug.eventId } })
      : null;
    if (!renamedEvent) {
      throw new NotFoundException('Event not found');
    }
    return renamedEvent;
  }

  /**
   * `knownCohostedIds`: every event the viewer co-hosts, when the caller has
   * already loaded the viewer's full co-host roster (the 'hosting' list). It
   * skips the batched co-host lookup below. Omitted, the lookup runs.
   *
   * `leadVisibility`: the page's lead communities, when the caller already
   * resolved them (the community lane shares one read with
   * `withCommunityHosting`). Omitted, `resolveLeadCommunities` runs here.
   */
  private async summarize(
    events: Event[],
    userId: string,
    knownCohostedIds?: ReadonlySet<string>,
    leadVisibility?: LeadCommunityVisibility,
  ): Promise<EventSummary[]> {
    if (!events.length) return [];
    const eventIds = events.map((e) => e.id);

    // One grouped count for every event's going tally, carrying BOTH numbers
    // in a single pass: the headcount of members who pressed the button, and
    // the seats they actually occupy once their declared guests are added.
    // Capacity is measured against the second (LOC-07).
    const goingRows = await this.rsvps
      .createQueryBuilder('r')
      .select('r.event_id', 'eventId')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COUNT(*) + COALESCE(SUM(r.guest_count), 0)', 'seats')
      .where('r.event_id IN (:...ids)', { ids: eventIds })
      .andWhere('r.status = :status', { status: RsvpStatus.Going })
      .groupBy('r.event_id')
      .getRawMany<{ eventId: string; count: string; seats: string }>();
    const goingByEvent = new Map(
      goingRows.map((row) => [row.eventId, Number(row.count)]),
    );
    const seatsByEvent = new Map(
      goingRows.map((row) => [row.eventId, Number(row.seats)]),
    );

    // ...and one IN-query for the viewer's own RSVP across the whole page.
    const myRsvps = await this.rsvps.find({
      where: { eventId: In(eventIds), userId },
    });
    const myRsvpByEvent = new Map(myRsvps.map((r) => [r.eventId, r]));

    // ...and one IN-query for which of the page's events the viewer bookmarked.
    const bookmarkedIds = await this.bookmarks.bookmarkedEventIds(
      userId,
      eventIds,
    );
    // ...and ONE batched crop lookup for every event's cover on the page —
    // never a per-event query.
    const crops = await this.mediaCropService.getMany(
      events.flatMap((e) => (e.coverImageUrl ? [e.coverImageUrl] : [])),
    );
    // ...and ONE batched host-profile lookup — see `EventSummary.host`'s doc
    // for why the list surface carries a real host ref now, not just an org
    // label (MyEvents' "Block host" flow needs the host's own member slug).
    const hostProfiles = await this.profilesByUserIds(
      // NULL for a gathering whose host erased their account
      // (`SetNullContentAuthorFksOnUserErasure1794610000000`); the row stays,
      // and `toOrganizerView(undefined)` renders `host: null`.
      presentActorIds(events.map((e) => e.hostId)),
    );
    // ...and ONE batched series lookup for every recurring event on the page
    // (see `EventSummary.series`'s doc) — never a per-event query.
    const seriesById = await this.eventSeriesByIds(
      events.flatMap((e) => (e.seriesId ? [e.seriesId] : [])),
    );
    // ...and ONE batched "Run by" lookup for every event on the page that
    // names a business, never a per-event query.
    const runByListingsById = await this.runByListings.resolveForDisplay(
      events.flatMap((event) =>
        event.runByListingId ? [event.runByListingId] : [],
      ),
    );

    // ...and ONE batched lookup of which of those events the viewer co-hosts,
    // asked only about the events whose host hid the going count and that the
    // viewer does not host (the only rows whose tallies it can change). Never
    // a per-event query, and none at all when the caller already holds the
    // viewer's co-host roster.
    const cohostedIds =
      knownCohostedIds ?? (await this.cohostedEventIdsAmong(events, userId));

    // ...and ONE batched read of the page's lead communities, plus a roster
    // and a co-host read only when a private lead is involved. Never a
    // per-event query.
    const leads =
      leadVisibility ??
      (await this.resolveLeadCommunities(events, userId, {
        knownCohostedIds,
      }));

    // ...and ONE batched read of which events on the page hold an accepted
    // guest community (`EventSummary.isCoHosted`).
    const eventIdsWithAcceptedGuests =
      await this.eventIdsWithAcceptedGuestsAmong(eventIds);

    // A host who hid the going count hid it from every list too: the card
    // carries null tallies for anyone who is not an organiser. The host and
    // co-hosts keep the real numbers, matching what the detail shows them.
    // See `withholdHiddenAttendeeCounts`.
    //
    // A withheld lead goes from the card entirely, `communityId` included,
    // the way the detail withholds it (see `EventSummary.hostingCommunity`).
    return events.map((e) => {
      const isLeadWithheld = leads.withheldEventIds.has(e.id);
      const summary = withholdHiddenAttendeeCounts(
        e,
        toEventSummary(
          e,
          goingByEvent.get(e.id) ?? 0,
          myRsvpByEvent.get(e.id) ?? null,
          bookmarkedIds.has(e.id),
          crops,
          toOrganizerView(actorFromLookup(hostProfiles, e.hostId)),
          e.seriesId ? seriesById.get(e.seriesId) : undefined,
          seatsByEvent.get(e.id) ?? 0,
          EventsService.runByListingOf(e, runByListingsById),
          isLeadWithheld
            ? null
            : EventsService.summaryCommunityRefOf(e, leads.refById),
          eventIdsWithAcceptedGuests.has(e.id),
        ),
        (e.hostId !== null && e.hostId === userId) || cohostedIds.has(e.id),
      );
      return isLeadWithheld ? { ...summary, communityId: null } : summary;
    });
  }

  /** `summarize`'s co-hosting read: which of `eventIds` hold at least one
   *  ACCEPTED guest community. One query over the page's ids, selecting the
   *  event id alone (a gathering holds at most `MAX_GUEST_COMMUNITIES`
   *  guests, so the rows stay few), and none for an empty page. */
  private async eventIdsWithAcceptedGuestsAmong(
    eventIds: string[],
  ): Promise<ReadonlySet<string>> {
    if (!eventIds.length) return new Set<string>();
    const acceptedGuestRows = await this.eventCommunities.find({
      where: { eventId: In(eventIds), status: EventCommunityStatus.Accepted },
      select: { eventId: true },
    });
    return new Set(acceptedGuestRows.map((row) => row.eventId));
  }

  /** The card's `hostingCommunity` for a lead the viewer may see: null when
   *  the event has no lead or the lead could not be resolved. */
  private static summaryCommunityRefOf(
    event: Event,
    refById: ReadonlyMap<string, CommunityTierRef>,
  ): EventSummaryCommunityRef | null {
    const leadRef = event.communityId
      ? refById.get(event.communityId)
      : undefined;
    return leadRef
      ? { id: leadRef.id, slug: leadRef.slug, name: leadRef.name }
      : null;
  }

  /**
   * The lead communities a page of events names, and which of them this
   * viewer must not see: the private-naming rule `isHostingCommunityWithheld`
   * applies on the detail, batched for a whole page. One community read for
   * every lead on the page; one roster read only when a private lead is
   * involved; one co-host read only for private leads the viewer neither
   * hosts nor is on the roster of (skipped when the caller already holds the
   * viewer's co-host roster as `knownCohostedIds`).
   *
   * `viewableCommunityId`: a community the caller already knows the viewer
   * may see (the community lane's own community), whose rows are never
   * withheld and never cost a roster read.
   */
  private async resolveLeadCommunities(
    events: Event[],
    viewerId: string,
    options: {
      viewableCommunityId?: string;
      knownCohostedIds?: ReadonlySet<string>;
    } = {},
  ): Promise<LeadCommunityVisibility> {
    const ledEvents = events.filter(
      (event): event is Event & { communityId: string } =>
        event.communityId !== null,
    );
    if (!ledEvents.length) {
      return { refById: new Map(), withheldEventIds: new Set() };
    }
    const refById = await this.membership.tierRefsByIds(
      ledEvents.map((event) => event.communityId),
    );
    const isPrivateLeadInQuestion = (communityId: string): boolean =>
      communityId !== options.viewableCommunityId &&
      refById.get(communityId)?.accessTier === AccessTier.Private;
    const privateLeadRefs = [...refById.values()].filter((leadRef) =>
      isPrivateLeadInQuestion(leadRef.id),
    );
    const viewerLeadRoles = privateLeadRefs.length
      ? await this.membership.effectiveRolesFor(privateLeadRefs, viewerId)
      : new Map<string, RosterRole>();
    const eventsNeedingCohostCheck = ledEvents.filter(
      (event) =>
        event.hostId !== viewerId &&
        isPrivateLeadInQuestion(event.communityId) &&
        !viewerLeadRoles.has(event.communityId),
    );
    const cohostedEventIds =
      options.knownCohostedIds ??
      (eventsNeedingCohostCheck.length
        ? new Set(
            (
              await this.cohosts.find({
                where: {
                  userId: viewerId,
                  eventId: In(
                    eventsNeedingCohostCheck.map((event) => event.id),
                  ),
                },
                select: { eventId: true },
              })
            ).map((row) => row.eventId),
          )
        : new Set<string>());
    const withheldEventIds = new Set(
      ledEvents
        .filter((event) => {
          const leadRef = refById.get(event.communityId);
          return (
            leadRef !== undefined &&
            isPrivateLeadInQuestion(event.communityId) &&
            isPrivateCommunityWithheld({
              accessTier: leadRef.accessTier,
              isOrganizer:
                event.hostId === viewerId || cohostedEventIds.has(event.id),
              isOnRoster: viewerLeadRoles.has(leadRef.id),
            })
          );
        })
        .map((event) => event.id),
    );
    return { refById, withheldEventIds };
  }

  /** `summarize`'s co-host lookup: which of `events` the viewer co-hosts,
   *  asked only about rows whose host hid the going count and that the viewer
   *  does not host. One IN-query, or none when no row qualifies. */
  private async cohostedEventIdsAmong(
    events: Event[],
    userId: string,
  ): Promise<ReadonlySet<string>> {
    const cohostCheckIds = events
      .filter((event) => !event.showAttendeeCount && event.hostId !== userId)
      .map((event) => event.id);
    if (!cohostCheckIds.length) return new Set<string>();
    const rows = await this.cohosts.find({
      where: { eventId: In(cohostCheckIds), userId },
    });
    return new Set(rows.map((row) => row.eventId));
  }

  /** `update()`'s community resolution; see the rules at its call site. */
  private async resolvePatchedCommunityId(
    event: Event,
    communitySlug: string | null,
    userId: string,
  ): Promise<string | null> {
    if (communitySlug === null || communitySlug === '') return null;
    if (
      event.communityId &&
      (await this.membership.slugById(event.communityId)) === communitySlug
    ) {
      return event.communityId;
    }
    return this.membership.assertOwnerOrModBySlug(communitySlug, userId);
  }

  /**
   * Whether this viewer must not learn which community a gathering is hosted
   * with: true only for a `private` community when the viewer is neither one
   * of the gathering's organizers nor on that community's roster (parent staff
   * of a private space count, through `isMember`'s effective role). A private
   * community's existence is withheld everywhere else, and a public gathering
   * naming it would give it away. Costs one roster lookup, and only in that
   * one case. `isViewerKnownOnRoster` skips the lookup for a guest preview's
   * stand-in on a community-only gathering, whose real viewers are all on
   * the roster.
   */
  private async isHostingCommunityWithheld(
    event: Event,
    hostingCommunityRef: { accessTier: AccessTier } | null,
    viewerId: string,
    isOrganizer: boolean,
    isViewerKnownOnRoster = false,
  ): Promise<boolean> {
    if (!event.communityId || !hostingCommunityRef) return false;
    if (hostingCommunityRef.accessTier !== AccessTier.Private) return false;
    if (isOrganizer || isViewerKnownOnRoster) return false;
    return !(await this.membership.isMember(event.communityId, viewerId));
  }

  /**
   * `hostedAs` and `leadCommunity` for a community's own upcoming lane
   * (2026-10-08). A led row is `lead`. A guest row names its lead through
   * the private-naming rule `isHostingCommunityWithheld` applies on the
   * detail, read once for the page by `resolveLeadCommunities` and shared
   * with `summarize`, which already took a withheld lead's `communityId` off
   * the summary. Reads nothing of its own.
   */
  private withCommunityHosting(
    events: Event[],
    summaries: EventSummary[],
    listedCommunityId: string,
    leadVisibility: LeadCommunityVisibility,
  ): CommunityUpcomingEventSummary[] {
    const eventsBySlug = new Map(events.map((event) => [event.slug, event]));
    return summaries.map((summary) => {
      const event = eventsBySlug.get(summary.slug);
      const leadCommunityId = event?.communityId ?? null;
      const leadRef = leadCommunityId
        ? leadVisibility.refById.get(leadCommunityId)
        : undefined;
      const isLeadWithheld =
        event !== undefined && leadVisibility.withheldEventIds.has(event.id);
      return {
        ...summary,
        ...toCommunityHostingFields(
          leadCommunityId,
          listedCommunityId,
          leadRef && !isLeadWithheld ? leadRef : null,
        ),
      };
    });
  }

  /**
   * `EventDetail.guestCommunities` (2026-10-08): the ACCEPTED guests in
   * invite order. Each private guest passes through the rule the lead
   * follows (`isHostingCommunityWithheld`): dropped for a viewer who is
   * neither on its roster nor an organiser. Two reads beyond the row read
   * when the gathering has guests, none when it has none.
   *
   * `hasAcceptedGuest` answers `EventSummary.isCoHosted` from the same row
   * read: true for any accepted guest, a withheld private one included,
   * matching what the list cards carry.
   */
  private async visibleGuestCommunities(
    event: Event,
    viewerId: string,
    isOrganizer: boolean,
  ): Promise<{
    guestCommunities: EventDetailGuestCommunity[];
    hasAcceptedGuest: boolean;
  }> {
    const acceptedRows = await this.eventCommunities.find({
      where: { eventId: event.id, status: EventCommunityStatus.Accepted },
      order: { createdAt: 'ASC' },
      select: { id: true, communityId: true },
    });
    if (!acceptedRows.length) {
      return { guestCommunities: [], hasAcceptedGuest: false };
    }
    const guestRefs = await this.membership.tierRefsByIds(
      acceptedRows.map((row) => row.communityId),
    );
    const viewerRoles = await this.membership.effectiveRolesFor(
      [...guestRefs.values()],
      viewerId,
    );
    const guestCommunities = acceptedRows.flatMap((row) => {
      const guestRef = guestRefs.get(row.communityId);
      if (!guestRef) return [];
      const viewerRole = viewerRoles.get(guestRef.id) ?? null;
      if (
        isPrivateCommunityWithheld({
          accessTier: guestRef.accessTier,
          isOrganizer,
          isOnRoster: viewerRole !== null,
        })
      ) {
        return [];
      }
      return [
        {
          id: row.id,
          slug: guestRef.slug,
          name: guestRef.name,
          accessTier: guestRef.accessTier,
          avatarImageUrl: guestRef.avatarImageUrl,
          viewerManages:
            viewerRole !== null && isCommunityStaffRole(viewerRole),
        },
      ];
    });
    return { guestCommunities, hasAcceptedGuest: true };
  }

  private async eventSeriesByIds(
    seriesIds: string[],
  ): Promise<Map<string, EventSeries>> {
    const uniqueIds = [...new Set(seriesIds)];
    if (!uniqueIds.length) return new Map();
    const rows = await this.eventSeries.find({ where: { id: In(uniqueIds) } });
    return new Map(rows.map((row) => [row.id, row]));
  }

  private async buildDetail(
    event: Event,
    viewerId: string,
    preview?: DetailPreview,
  ): Promise<EventDetail> {
    // First wave: these six lookups are all independent of one another — only
    // `profilesByUserIds` below depends on `cohostRows`'s ids, so it waits for
    // its own second wave instead of chaining behind every other await.
    // The hosting community (`communitySlug` + `community`) is a single-event
    // lookup (this method builds one event's detail, never a list page), so
    // riding along here costs nothing extra on the hot list/browse path — see
    // `EventSummary.communityId` vs. `EventDetail.communitySlug`'s doc
    // comments for why the split.
    const [
      goingCount,
      waitlistCount,
      storedRsvp,
      cohostRows,
      isBookmarked,
      hostingCommunityRef,
      crops,
      venueListing,
      series,
      seatCounts,
      announcementRows,
      runByListingsById,
    ] = await Promise.all([
      this.rsvps.count({
        where: { eventId: event.id, status: RsvpStatus.Going },
      }),
      this.rsvps.count({
        where: { eventId: event.id, status: RsvpStatus.Waitlisted },
      }),
      // A preview reads no row of the host's own: its RSVP is the pretend
      // one below, and it has no bookmarks.
      preview
        ? Promise.resolve(null)
        : this.rsvps.findOne({
            where: { eventId: event.id, userId: viewerId },
          }),
      this.cohosts.find({
        where: { eventId: event.id },
      }),
      preview
        ? Promise.resolve(false)
        : this.bookmarks.isBookmarked(viewerId, event.id),
      event.communityId
        ? this.membership.hostingRefById(event.communityId)
        : Promise.resolve(null),
      this.mediaCropService.getMany(
        event.coverImageUrl ? [event.coverImageUrl] : [],
      ),
      event.listingId
        ? this.listingLookup.findLive(event.listingId)
        : Promise.resolve(null),
      event.seriesId
        ? this.eventSeries.findOne({ where: { id: event.seriesId } })
        : Promise.resolve(undefined),
      this.rosterCounts(event),
      // Newest first, bounded — a host's announcements are a short list of
      // "we moved to the back room" notes, never a feed.
      this.announcements.find({
        where: { eventId: event.id },
        order: { createdAt: 'DESC' },
        take: EventsService.ANNOUNCEMENT_DETAIL_LIMIT,
      }),
      // "Run by": the same batched read the list uses, for one event. No
      // query at all when the gathering names no business. The same read
      // also brings the business's public directory address, which the
      // address rule below compares against.
      this.runByListings.resolveForDisplay(
        event.runByListingId ? [event.runByListingId] : [],
        { shouldIncludePublicAddress: true },
      ),
    ]);
    const runByListingWithPublicAddress = event.runByListingId
      ? (runByListingsById.get(event.runByListingId) ?? null)
      : null;
    // The response carries the plain "Run by" line, the same shape every list
    // row carries. The public address only feeds the address rule below.
    const runByListing: RunByListingRef | null = runByListingWithPublicAddress
      ? {
          ref: runByListingWithPublicAddress.ref,
          slug: runByListingWithPublicAddress.slug,
          name: runByListingWithPublicAddress.name,
        }
      : null;
    const myRsvp = preview
      ? previewRsvpRow(preview.rsvpStatus, waitlistCount)
      : storedRsvp;
    const organizerIds = presentActorIds([
      event.hostId,
      ...cohostRows.map((c) => c.userId),
    ]);
    const profiles = await this.profilesByUserIds(organizerIds);
    const isOrganizer =
      event.hostId === viewerId ||
      cohostRows.some((c) => c.userId === viewerId);
    const attendeesPreview = await this.buildGoingAttendeesPreview(
      event,
      viewerId,
      isOrganizer,
    );
    const isHostingCommunityWithheld = await this.isHostingCommunityWithheld(
      event,
      hostingCommunityRef,
      viewerId,
      isOrganizer,
      preview?.isStandInOnRoster === true,
    );
    const hostingCommunity = isHostingCommunityWithheld
      ? null
      : hostingCommunityRef;
    const { guestCommunities, hasAcceptedGuest } =
      await this.visibleGuestCommunities(event, viewerId, isOrganizer);

    // The host's "Show attendee count" toggle governs the detail exactly as
    // it governs every list row: a viewer who is not an organiser gets null
    // tallies (`isFull` stays real), and so does every other figure that
    // would hand the headcount back (the waitlist tally, each announcement's
    // fan-out size). Organisers, co-hosts included, keep every number.
    const isCountWithheld = areAttendeeCountsWithheld(event, isOrganizer);
    const quizshow = await readEventQuizshowSummary(this.events.manager, {
      eventId: event.id,
      hostUserId: event.hostId,
      viewerId,
      isOrganizer: preview ? false : isOrganizer,
      hasGoingRsvp: myRsvp?.status === RsvpStatus.Going,
      now: new Date(),
    });
    const summary = withholdHiddenAttendeeCounts(
      event,
      toEventSummary(
        event,
        goingCount,
        myRsvp ?? null,
        isBookmarked,
        crops,
        null,
        series ?? undefined,
        seatCounts.seatsTaken,
        runByListing,
        // The detail's own lead lookup, under the same withholding rule.
        hostingCommunity && event.communityId
          ? {
              id: event.communityId,
              slug: hostingCommunity.slug,
              name: hostingCommunity.name,
            }
          : null,
        hasAcceptedGuest,
      ),
      isOrganizer,
    );

    // ADDRESS PRIVACY (LOC-04). The exact door goes to an organiser or to
    // somebody holding a CONFIRMED 'going' RSVP, and to nobody else: a
    // 'maybe' has not committed, a waitlisted member has no seat yet, and a
    // stranger browsing gets the venue name and the neighbourhood. This is
    // the same shape `toHousingListingDTO` applies to a home's precise point,
    // for the same reason: a house party has to be listable without its
    // address being public.
    //
    // A PUBLIC BUSINESS ADDRESS goes to every reader. When the gathering's
    // own address is the street line the directory page of its venue listing
    // or of its "Run by" listing already prints for every member, withholding
    // it hides nothing, and a guest of a public bar should not have to RSVP
    // to learn where the bar is. Both public addresses follow the directory
    // page's own rule (`VenueListingRef.address`,
    // `RunByListingWithPublicAddress.publicAddress`): null for a paused,
    // hidden, removed or online-only listing, or one with no address. Only
    // `address` and `locationPrecision` follow it. `arrivalNotes` and
    // `onlineUrl` stay with organisers and confirmed attendees, and a
    // host-typed address that differs from both stays gated.
    const hasConfirmedRsvp = myRsvp?.status === RsvpStatus.Going;
    const seesExactLocation = isOrganizer || hasConfirmedRsvp;
    const isPublicBusinessAddress = EventsService.matchesPublicBusinessAddress(
      event.address,
      [
        venueListing?.address ?? null,
        runByListingWithPublicAddress?.publicAddress ?? null,
      ],
    );
    const seesAddress = seesExactLocation || isPublicBusinessAddress;

    // Announcements reach the people they were addressed to: organisers, and
    // anyone holding a live RSVP of any kind (going, maybe or waitlisted —
    // "we moved to the back room" matters to all three). A passer-by reading
    // the public page gets none.
    const seesAnnouncements =
      isOrganizer ||
      (myRsvp !== null &&
        myRsvp !== undefined &&
        myRsvp.status !== RsvpStatus.Cancelled);
    const announcementAuthors = seesAnnouncements
      ? await this.profilesByUserIds(
          presentActorIds(announcementRows.map((row) => row.authorId)),
        )
      : new Map<string, Profile>();

    return {
      ...summary,
      description: event.description,
      // The join link rides the attendee gate the arrival notes use (PRD-182):
      // organisers and confirmed attendees only. A video link handed to every
      // reader of a public page is a room anyone can walk into.
      onlineUrl: seesExactLocation ? event.onlineUrl : null,
      // Organiser-facing edit age (PRD-191). Harmless to every other reader,
      // and the manage dashboard is the only surface that renders it.
      updatedAt: event.updatedAt,
      // How to pay the host goes to every reader of the detail, since a guest
      // needs it before RSVPing. A free gathering carries neither, even for a
      // row saved before the free rule nulled them.
      paymentUrl: event.costKind === 'free' ? null : (event.paymentUrl ?? null),
      paymentInstructions:
        event.costKind === 'free' ? null : (event.paymentInstructions ?? null),
      // The outside RSVP link goes to every reader of the detail, since a
      // guest needs it to RSVP. Display only.
      externalRsvpUrl: event.externalRsvpUrl ?? null,
      address: seesAddress ? event.address : null,
      arrivalNotes: seesExactLocation ? event.arrivalNotes : null,
      locationPrecision:
        seesAddress && event.address !== null ? 'exact' : 'venue',
      language: event.language,
      accessibilityAnswers: normalizeAccessibilityAnswers(
        event.accessibilityAnswers,
      ),
      accessibilityNote: event.accessibilityNote ?? '',
      ...toEventCareFields(event),
      announcements: seesAnnouncements
        ? announcementRows.map((row) => {
            const announcement = toEventAnnouncementView(
              row,
              row.authorId ? announcementAuthors.get(row.authorId) : undefined,
            );
            return isCountWithheld
              ? { ...announcement, recipientCount: null }
              : announcement;
          })
        : [],
      // See `EventDetail.community` for the private-community rule. Withheld,
      // the id goes too: it is on the summary spread above.
      ...(isHostingCommunityWithheld ? { communityId: null } : {}),
      communitySlug: hostingCommunity?.slug ?? null,
      community: hostingCommunity,
      guestCommunities,
      venueListing,
      // LOC-16. Organisers only, and only when there is (or was) a listed
      // venue to describe. See `EventDetail.venueAttachment`.
      ...(isOrganizer
        ? { venueAttachment: toEventVenueAttachmentView(event) }
        : {}),
      host: toOrganizerView(actorFromLookup(profiles, event.hostId)),
      cohosts: cohostRows
        .map((c) => toOrganizerView(profiles.get(c.userId)))
        .filter((v): v is NonNullable<typeof v> => v !== null),
      isOrganizer,
      waitlistCount: isCountWithheld ? null : waitlistCount,
      myWaitlistPosition: myRsvp?.waitlistPosition ?? null,
      showAttendeeCount: event.showAttendeeCount,
      allowWaitlist: event.allowWaitlist,
      myRsvpDetails:
        !preview && myRsvp && myRsvp.status !== RsvpStatus.Cancelled
          ? toRsvpDetailsView(myRsvp)
          : null,
      goingAttendeesPreview: attendeesPreview.attendees,
      goingAttendeesPreviewTotal: attendeesPreview.total,
      quizshow,
    };
  }

  /**
   * Whether a gathering's own `address` is one of the public business
   * addresses given (its venue listing's and its "Run by" listing's, as their
   * directory pages print them). Compared after trimming, collapsing runs of
   * whitespace and ignoring case, so "Rua  da Rosa 12 " matches
   * "rua da rosa 12". A null address, or a null public address, matches
   * nothing.
   */
  private static matchesPublicBusinessAddress(
    eventAddress: string | null,
    publicBusinessAddresses: readonly (string | null)[],
  ): boolean {
    if (eventAddress === null) return false;
    const normalizedEventAddress =
      EventsService.normalizeAddressForComparison(eventAddress);
    if (normalizedEventAddress.length === 0) return false;
    return publicBusinessAddresses.some(
      (publicAddress) =>
        publicAddress !== null &&
        EventsService.normalizeAddressForComparison(publicAddress) ===
          normalizedEventAddress,
    );
  }

  private static normalizeAddressForComparison(address: string): string {
    return address.trim().replace(/\s+/g, ' ').toLowerCase();
  }

  /** An event's resolved "Run by" line out of a batched lookup, or null. */
  private static runByListingOf(
    event: Pick<Event, 'runByListingId'>,
    runByListingsById: ReadonlyMap<string, RunByListingRef>,
  ): RunByListingRef | null {
    return event.runByListingId
      ? (runByListingsById.get(event.runByListingId) ?? null)
      : null;
  }

  /** At most this many announcements ride on `EventDetail.announcements`.
   *  The full list is `GET /events/:slug/announcements`. */
  private static readonly ANNOUNCEMENT_DETAIL_LIMIT = 10;

  // At most this many profiles ride on `EventDetail.goingAttendeesPreview` —
  // a small pre-RSVP "safety in numbers" glance, not the full guest list
  // (that's `attendees()`, paginated, organizer-facing).
  private static readonly ATTENDEE_PREVIEW_LIMIT = 8;

  // Row cap on the organiser's CSV door list (`attendeesCsv`). Not a page
  // size — a door list missing its second half is not a door list — but a
  // ceiling, so an uncapped public gathering that accumulated an absurd
  // roster cannot stream unboundedly. Well past any room in Lisbon.
  private static readonly ATTENDEE_EXPORT_LIMIT = 2000;

  // How far past `limit` the community-pulse events lane reads before the
  // audience gate filters it (`listUpcomingByCommunity`). The gate runs after
  // the fetch, so asking for exactly `limit` returns a short lane whenever any
  // of those rows turn out to be narrowed to an audience the viewer is not in.
  // Four is generous for a five-item lane and still one bounded query.
  private static readonly PULSE_OVER_FETCH_FACTOR = 4;

  /**
   * The named attendee lists (`attendees()`, the going preview, the CSV door
   * list) name members whose account is active, for every viewer, organisers
   * included. A suspended, deactivated or pending-deletion account drops out
   * of the names: by-name check-in answers "Member not found" for exactly
   * those accounts, so a host who could read the name and tap it met a dead
   * end. Same `UserStatus.Active` line `ProfilesService.visibleMemberIds`
   * draws for the directory, in the join-free EXISTS shape the feed uses, so
   * a `LIMIT` or a page counts only rows that can carry a name.
   *
   * Names only. `rosterCounts` and the preview's `total` keep counting these
   * members: their seat is still held, as a number with no name attached.
   *
   * `userIdColumn` is a quoted `"alias"."user_id"` on a query builder, or the
   * property path TypeORM hands a `Raw` find operator (rewritten to the same
   * column by its property-name pass).
   */
  private static activeAttendeeAccountClause(userIdColumn: string): string {
    return `EXISTS (SELECT 1 FROM "users" "__attendee_account" WHERE "__attendee_account"."id" = ${userIdColumn} AND "__attendee_account"."status" = :attendeeAccountActive)`;
  }

  private static readonly ACTIVE_ATTENDEE_ACCOUNT_PARAMETERS = {
    attendeeAccountActive: UserStatus.Active,
  };

  /**
   * MSG-12: `EventDetail.goingAttendeesPreview`'s query. Three privacy layers,
   * same primitives `attendees()` already uses:
   *  - `Event.showAttendeeCount` (MSG-18 "Show attendee count" toggle): when
   *    the host has turned it off, a non-organizer viewer gets no preview at
   *    all — same signal the FE's numeric "spots" copy already hides behind
   *    this flag (`detailToGathering`'s `hideCount`). The organizer's own
   *    view is unaffected; the toggle only hides the signal from others.
   *  - Blocks (not mutes) via `BlockFilterService.excludeBlocked` — a blocked/
   *    blocking member must never surface here in either direction. See
   *    `attendees()`'s own doc for why blocks (not mutes) are the right
   *    primitive for a guest list.
   *  - Each attendee's own "Who can see you're going?" answer (PRD-414,
   *    `event_rsvps.visibility`) via `restrictToAttendeesVisibleTo`: a
   *    non-organiser sees a face only when that answer admits them
   *    (`everyone` or unset, `connections` for an accepted connection, and
   *    always their own row). `justMe` reaches organisers only.
   *  - The attendee's live "Hide me for 24 hours" (PRD-508) via
   *    `excludeSelfHiddenAttendees`: no non-organiser sees that face while
   *    the hide lasts, except the hidden member themself.
   * `total` is counted BEFORE the per-attendee filter, so a member who hid
   * their attendance still counts toward the "+N more" line as a number, with
   * no face or name attached.
   */
  private async buildGoingAttendeesPreview(
    event: Event,
    viewerId: string,
    isOrganizer: boolean,
  ): Promise<{ attendees: EventOrganizerView[]; total: number }> {
    if (!event.showAttendeeCount && !isOrganizer) {
      return { attendees: [], total: 0 };
    }

    const qb = this.rsvps
      .createQueryBuilder('r')
      .where('r.event_id = :eventId', { eventId: event.id })
      .andWhere('r.status = :status', { status: RsvpStatus.Going })
      .orderBy('r.created_at', 'ASC');
    this.blockFilter.excludeBlocked(qb, viewerId, '"r"."user_id"');

    const total = await qb.getCount();
    if (total === 0) return { attendees: [], total: 0 };

    if (!isOrganizer) {
      restrictToAttendeesVisibleTo(qb, viewerId, 'r');
      excludeSelfHiddenAttendees(qb, viewerId, 'r');
    }
    // Faces for active accounts only, organisers included, joined after the
    // count so `total` keeps counting everybody.
    qb.andWhere(
      EventsService.activeAttendeeAccountClause('"r"."user_id"'),
      EventsService.ACTIVE_ATTENDEE_ACCOUNT_PARAMETERS,
    );
    const rows = await qb.take(EventsService.ATTENDEE_PREVIEW_LIMIT).getMany();
    const profiles = await this.profilesByUserIds(rows.map((r) => r.userId));
    const attendees = rows
      .map((r) => toOrganizerView(profiles.get(r.userId)))
      .filter((view): view is NonNullable<typeof view> => view !== null);
    return { attendees, total };
  }

  /**
   * The organiser's "Invited by" lookup for one attendee page: one invite
   * query for the page's accepted member invites, then one profile query for
   * their inviters. Called for organisers only, so no other reader triggers
   * either query or learns who invited whom.
   */
  private async loadInvitedByForPage(
    eventId: string,
    rowUserIds: string[],
  ): Promise<Map<string, EventOrganizerView>> {
    const acceptedMemberInvites = await this.invites.find({
      where: {
        eventId,
        inviteeId: In(rowUserIds),
        source: EventInviteSource.Member,
        status: EventInviteStatus.Accepted,
      },
    });
    if (!acceptedMemberInvites.length) return new Map();
    const inviterProfiles = await this.profilesByUserIds([
      ...new Set(acceptedMemberInvites.map((invite) => invite.inviterId)),
    ]);
    return invitedByByInvitee(acceptedMemberInvites, inviterProfiles);
  }

  private async profilesByUserIds(
    userIds: string[],
  ): Promise<Map<string, Profile>> {
    if (!userIds.length) return new Map();
    const found = await this.profiles.find({
      where: { userId: In(userIds) },
    });
    return new Map(found.map((p) => [p.userId, p]));
  }

  // Assigns a unique slug and persists, retrying on the (rare) race where a
  // concurrent create grabs the same slug between the pre-check and this INSERT.
  //
  // `transactionManager` is the batch's path (`EventBatchService.createBatch`),
  // and both the read and the write go through it, for two reasons. The
  // pre-check reads through the caller's manager because rows an earlier date
  // of the same batch saved are visible only inside that transaction: read
  // outside it, four rows titled "Quiz Night" would all pick `quiz-night` and
  // rows two to four would spend every attempt on the unique index. Each
  // attempt then saves under its own savepoint (`transaction` on a manager
  // already in a transaction becomes `SAVEPOINT` / `ROLLBACK TO SAVEPOINT`),
  // because a unique violation aborts a Postgres transaction and a plain retry
  // would fail with "current transaction is aborted". Without a manager this
  // is the path `create` has always taken. Public for `EventBatchService`.
  async saveWithUniqueSlug(
    event: Event,
    title: string,
    transactionManager?: EntityManager,
  ): Promise<Event> {
    const MAX_ATTEMPTS = 5;
    if (transactionManager) {
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        event.slug = await this.generateUniqueSlug(title, transactionManager);
        try {
          return await transactionManager.transaction((attemptManager) =>
            attemptManager.getRepository(Event).save(event),
          );
        } catch (error) {
          if (isUniqueViolation(error) && attempt < MAX_ATTEMPTS) {
            continue; // lost the slug race; the savepoint rolled back, retry
          }
          throw error;
        }
      }
      // Unreachable: the loop either returns a saved event or rethrows.
      throw new ConflictException('Could not allocate a unique event slug');
    }
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      event.slug = await this.generateUniqueSlug(title);
      try {
        return await this.events.save(event);
      } catch (err) {
        if (isUniqueViolation(err) && attempt < MAX_ATTEMPTS) {
          continue; // lost the slug race — regenerate and retry
        }
        throw err;
      }
    }
    // Unreachable: the loop either returns a saved event or rethrows.
    throw new ConflictException('Could not allocate a unique event slug');
  }

  /**
   * Saves a renamed event under a new slug built from its new title, keeps
   * the slug it answered to as an old link, and repoints what stores the
   * event by slug, all inside `transactionManager` (the update's transaction),
   * so the event, its history and every reference move together or not at
   * all.
   *
   * Race-safe the way `saveWithUniqueSlug`'s batch path is: each attempt runs
   * under its own savepoint, because a unique violation aborts a Postgres
   * transaction and a plain retry would fail with "current transaction is
   * aborted". Only a lost race on `UQ_events_slug` is retried; anything else
   * is a real failure and propagates.
   */
  private async saveRenamedEventWithNewSlug(
    event: Event,
    previousSlug: string,
    transactionManager: EntityManager,
  ): Promise<Event> {
    const MAX_ATTEMPTS = 5;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      event.slug = await this.generateUniqueSlug(
        event.title,
        transactionManager,
        event.id,
      );
      try {
        return await transactionManager.transaction(async (attemptManager) => {
          const saved = await attemptManager.save(Event, event);
          await this.retireSlugAndRepointReferences(
            attemptManager,
            saved.id,
            previousSlug,
            saved.slug,
          );
          return saved;
        });
      } catch (error) {
        if (!isUniqueViolation(error, 'UQ_events_slug')) throw error;
        // Lost the slug race; the savepoint rolled back, so retry with a new
        // candidate until the attempts run out.
      }
    }
    event.slug = previousSlug;
    throw eventSlugError('event_slug_unavailable');
  }

  /**
   * The bookkeeping a slug move needs, run inside the rename's savepoint:
   *
   * 1. `previousSlug` becomes an old link of this event. It was live on this
   *    event until this save, so any history row naming another event for it
   *    could never have been reached (`loadEventOr404` reads `events` first)
   *    and is taken over.
   * 2. `nextSlug` is live again if this event used it before (a rename back to
   *    an earlier title), so its history row goes.
   * 3. Bookmarks (`saved_item`, keyed by kind and slug) follow the event. A
   *    member who also holds a bookmark under `nextSlug` holds one of a
   *    vanished event that once had it (no live event or old link names it,
   *    `generateUniqueSlug` checked), so that stale row goes first to keep
   *    `UQ_saved_item_subject` intact. The stored `href` follows when it ends
   *    in the old slug.
   * 4. A persona's flash day linked to this event
   *    (`subprofile_items.structured.flashDay.eventSlug`) follows too: the
   *    persona reads resolve it with an exact slug match, so it would
   *    otherwise drop its link.
   */
  private async retireSlugAndRepointReferences(
    transactionManager: EntityManager,
    eventId: string,
    previousSlug: string,
    nextSlug: string,
  ): Promise<void> {
    await transactionManager.query(
      `INSERT INTO "event_slug_history" ("slug", "event_id")
       VALUES ($1, $2)
       ON CONFLICT ("slug") DO UPDATE
         SET "event_id" = EXCLUDED."event_id", "created_at" = now()`,
      [previousSlug, eventId],
    );
    await transactionManager.query(
      `DELETE FROM "event_slug_history" WHERE "slug" = $1 AND "event_id" = $2`,
      [nextSlug, eventId],
    );
    await transactionManager.query(
      `DELETE FROM "saved_item" "stale"
       WHERE "stale"."subject_type" = 'event'
         AND "stale"."subject_id" = $2
         AND EXISTS (
           SELECT 1 FROM "saved_item" "current"
           WHERE "current"."user_id" = "stale"."user_id"
             AND "current"."subject_type" = 'event'
             AND "current"."subject_id" = $1
         )`,
      [previousSlug, nextSlug],
    );
    await transactionManager.query(
      `UPDATE "saved_item"
       SET "subject_id" = $2::text,
           "href" = CASE
             WHEN "href" LIKE '%/' || $1::text
               THEN left("href", length("href") - length($1::text)) || $2::text
             ELSE "href"
           END
       WHERE "subject_type" = 'event' AND "subject_id" = $1::text`,
      [previousSlug, nextSlug],
    );
    await transactionManager.query(
      `UPDATE "subprofile_items"
       SET "structured" = jsonb_set(
         "structured", '{flashDay,eventSlug}', to_jsonb($2::text)
       )
       WHERE "structured" -> 'flashDay' ->> 'eventSlug' = $1`,
      [previousSlug, nextSlug],
    );
  }

  /** The slug a title builds before any uniqueness suffix. */
  private static slugBaseFor(title: string): string {
    return slugify(title, 'event');
  }

  /** Whether `slug` is `base` itself or `base` with the six hex characters
   *  `generateUniqueSlug` appends when the plain base is taken. */
  private static isSlugBuiltFrom(slug: string, base: string): boolean {
    return slug === base || new RegExp(`^${base}-[0-9a-f]{6}$`).test(slug);
  }

  /**
   * A slug no event holds and no event answers to as an old link
   * (`event_slug_history`), so a new event can never take over another
   * event's old link. `transactionManager` reads both tables inside the
   * caller's transaction, where rows it already wrote are visible.
   * `renamingEventId` is the event being renamed: its own current slug and
   * its own old links do not count as taken, so a rename back to an earlier
   * title gets that slug back.
   */
  private async generateUniqueSlug(
    title: string,
    transactionManager?: EntityManager,
    renamingEventId?: string,
  ): Promise<string> {
    const eventRepository = transactionManager
      ? transactionManager.getRepository(Event)
      : this.events;
    const historyRepository = transactionManager
      ? transactionManager.getRepository(EventSlugHistory)
      : this.slugHistory;
    const base = EventsService.slugBaseFor(title);
    const isSlugTaken = async (candidate: string): Promise<boolean> =>
      (await eventRepository.exists({
        where: renamingEventId
          ? { slug: candidate, id: Not(renamingEventId) }
          : { slug: candidate },
      })) ||
      (await historyRepository.exists({
        where: renamingEventId
          ? { slug: candidate, eventId: Not(renamingEventId) }
          : { slug: candidate },
      }));
    let slug = base;
    while (await isSlugTaken(slug)) {
      slug = `${base}-${randomBytes(3).toString('hex')}`;
    }
    return slug;
  }
}
