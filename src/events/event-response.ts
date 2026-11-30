import { toImageUrl, toImageUrlByReference } from '../common/image-url';
import { eventCoverPhotoReference } from '../storage/public-media-reference';
import { toVisibleAvatarUrl } from '../common/member-ref';
import { Paginated } from '../common/pagination';
import type { CropRect } from '../media-crops/crop-rect';
import { cropFor } from '../media-crops/crop-response';
import type { AccessTier } from '../communities/entities/community.entity';
import type { ListingAccessibilityAnswerMap } from '../listings/listing-accessibility';
import type { RunByListingRef } from '../listings/listing-run-by.service';
import type { QuizshowEventDetail } from '../quizshow/quizshow.contract';
import { Profile } from '../users/entities/profile.entity';
import { EventAnnouncement } from './entities/event-announcement.entity';
import { EventBan } from './entities/event-ban.entity';
import { Event, EventVenueConfirmation } from './entities/event.entity';
import type { CommunityHostingFields } from './event-community-hosting';
import type { FormatDetails, GatheringFamily } from './gathering-family';
import {
  mergeRsvpQuestions,
  rsvpClosesAt,
  type ContentNote,
  type CostKind,
  type GatheringTheme,
  type RsvpCutoff,
  type RsvpQuestions,
} from './gathering-extras';
import {
  EventLineupEntry,
  EventLineupEntryStatus,
} from './entities/event-lineup-entry.entity';
import { EventRsvp, RsvpStatus } from './entities/event-rsvp.entity';
import { EventSeries } from './entities/event-series.entity';

export interface EventOrganizerView {
  slug: string;
  firstName: string;
  lastName: string;
  avatarUrl: string | null;
}

/** The lead community a card names: "With {name}", and the target of the
 *  card's "Hide events from {name}" action. */
export interface EventSummaryCommunityRef {
  id: string;
  slug: string;
  name: string;
}

export interface EventSummary {
  slug: string;
  title: string;
  startAt: Date;
  endAt: Date | null;
  timezone: string;
  venue: string | null;
  isOnline: boolean;
  coverImageUrl: string | null;
  /** Crop rect for `coverImageUrl`, when the host reframed it. */
  coverCrop?: CropRect;
  visibility: string;
  status: string;
  capacity: number | null;
  // How many MEMBERS hold a 'going' RSVP. This is a headcount of people who
  // pressed the button, and it is what the "N going" line has always meant.
  // It is NOT the seat count: see `seatsTaken`.
  //
  // `null` whenever the host turned `Event.showAttendeeCount` off, for every
  // viewer who is not one of the gathering's organisers (the host or a
  // co-host), on list rows and on the detail alike
  // (`withholdHiddenAttendeeCounts`). A client renders nothing for null:
  // "0 going" would be a false figure.
  goingCount: number | null;
  // How many SEATS those RSVPs actually occupy: one per going member, plus
  // every extra guest they declared (`event_rsvps.guest_count`). This is the
  // number capacity is measured against, and the number "spots left" must be
  // derived from (`capacity - seatsTaken`).
  //
  // Until LOC-07 there was no such number: capacity compared itself against
  // the row count, so a 20-seat gathering where ten members each brought a
  // plus-one reported ten free seats while thirty people arrived.
  //
  // Withheld with `goingCount` above, under the same rule: with `capacity`
  // public, a seat tally would hand back the headcount the host hid.
  seatsTaken: number | null;
  // Whether the event is at capacity — `capacity !== null && seatsTaken >=
  // capacity`. Unlimited-capacity events (`capacity === null`) are never full.
  // Derived here so the FE's RSVP control can flip to "Join the waitlist"
  // without recomputing the rule client-side. Always computed from the real
  // seats, even on a row whose tallies are withheld: "full" states no figure.
  isFull: boolean;
  myRsvpStatus: RsvpStatus | null;
  // Whether the viewer has bookmarked ("saved") this event. Computed in batch
  // (one IN-query per page — see `EventsService.summarize`), never per-row.
  isBookmarked: boolean;
  // The event's own community, or null if it isn't filed to one. Plain column
  // on `Event` already loaded by every query that touches an event row — no
  // extra join, so it's cheap enough to carry on every summary/card, not just
  // the detail view (unlike `communitySlug` below, which DOES need a join and
  // is detail-only — see `EventDetail`).
  communityId: string | null;
  /**
   * The lead community (`communityId`) resolved for the card: its id, slug
   * and name, batch-read once per page in `EventsService.summarize`. Null
   * when the gathering has no lead community, and null when the lead is
   * withheld from this viewer: a `private` community, and the viewer neither
   * one of the gathering's organisers nor on its roster (the rule
   * `EventDetail.community` follows). A withheld lead takes `communityId`
   * with it, so a card never names or identifies a private community the
   * detail would keep quiet about.
   */
  hostingCommunity: EventSummaryCommunityRef | null;
  /**
   * Whether the gathering holds at least one ACCEPTED guest community
   * (`event_communities`), so a card can explain why an event stays listed
   * after its lead was hidden: the viewer still sees a co-hosting community.
   * A boolean only, so it names no guest, private or otherwise. Batch-read
   * once per page in `EventsService.summarize`; the detail answers it from
   * its own guest read.
   */
  isCoHosted: boolean;
  // The directory listing this event's venue is linked to, or null for a
  // free-text venue — same plain-column-on-every-row precedent as
  // `communityId` above. Resolving it to a display name/slug (`venueListing`
  // below) DOES need a lookup, so that stays detail-only, mirroring
  // `communitySlug`'s split from `communityId` exactly.
  listingId: string | null;
  // ── Where and what kind (LOC-04) ─────────────────────────────────────────
  // The neighbourhood rides on the CARD, not just the detail: it is the
  // filter a member browses by ("what is on near Arroios") and the one piece
  // of location a non-attendee is always allowed. The exact `address` is
  // detail-only, and attendee-only unless it is a public business address:
  // see `EventDetail.address`.
  neighbourhood: string | null;
  /** The gathering's format: a curated catalog key ("supper-club"), the host's
   *  own words, or null for an event created before the field existed. The
   *  frontend resolves a key to a translated name and falls back to the raw
   *  text, so this is never a display string. */
  eventType: string | null;
  /** The family the format sits inside, or null for a gathering nobody has
   *  classified. The browse board's primary facet, and what the detail page's
   *  conditional modules gate on. */
  gatheringFamily: GatheringFamily | null;
  /** The answers to this family's one or two questions, or null when the host
   *  answered none. Already stripped to the keys the family allows. */
  formatDetails: FormatDetails | null;
  /** The host's free-text door price (LOC-18) — "5 to 15 EUR sliding scale",
   *  "pay what you can at the door". DISPLAY ONLY: this platform takes no
   *  payment, so no reader of this field may promise a charge or a ticket.
   *  Null when the host said nothing about cost. */
  cost: string | null;
  /** Whether `cost` reads as free (or was left unset, the historical
   *  default). Derived server-side by the SAME rule the `cost=free` browse
   *  filter uses, so a "free" chip on a card can never disagree with the
   *  filter that produced the card. */
  isFree: boolean;
  /** Up to three theme keys from `GATHERING_THEME_KEYS`, empty when the host
   *  picked none. On the card because the card is where they are shown. */
  themes: GatheringTheme[];
  /** `free`, `pay-what-you-can` or `fixed`, or null for a gathering created
   *  before the wizard asked. Display only, like `cost`. */
  costKind: CostKind | null;
  /** The event's host, batch-resolved from `hostId` (one `profilesByUserIds`
   *  lookup per page — see `EventsService.summarize`), or `null` when the
   *  host's profile can't be resolved (deleted account). Rides on every
   *  summary/card, not just the detail view: `MyEvents`'s "Block host" flow
   *  needs the host's own member slug (not just an org label), which the
   *  list-level `GET /events` response previously carried nowhere. */
  host: EventOrganizerView | null;
  // The recurring series this event belongs to, or `null` for a standalone
  // event. Rides on every summary/card (not just the detail view) so the My
  // Events "this repeats weekly" line (`SeriesLine`, FE) and the manage
  // dashboard's this-vs-future edit/cancel choice both have what they need
  // without a second request — see `EventSeries`'s class doc.
  series: EventSeriesView | null;
  /**
   * "Run by": the business that runs this gathering, as its host named it,
   * on every list row and on the detail. Resolved in one batched read per
   * page (`ListingRunByService.resolveForDisplay`). `null` when unset, or
   * when the listing is no longer live, its owner paused it, or a moderator
   * hid or removed it. Independent of the venue (`listingId`,
   * `venueListing`).
   */
  runByListing: RunByListingRef | null;
}

// One event's own position + cadence within its `EventSeries` — see
// `EventSeries`'s class doc. `occurrenceCount` is the series' TOTAL
// generated occurrences (not "remaining"); `index` is this event's own
// 0-based position within them.
export interface EventSeriesView {
  id: string;
  cadence: string;
  index: number;
  occurrenceCount: number;
}

export function toEventSeriesView(
  event: Event,
  series: EventSeries | undefined,
): EventSeriesView | null {
  if (!event.seriesId || event.seriesIndex === null || !series) return null;
  return {
    id: event.seriesId,
    cadence: series.cadence,
    index: event.seriesIndex,
    occurrenceCount: series.occurrenceCount,
  };
}

/**
 * What `POST /events` answers: the first occurrence's detail plus the slug of
 * every occurrence the call saved, in series order (`[slug]` for a single
 * gathering). The share kit's calendar file links each date to its own page,
 * and the 2nd..Nth slugs carry a random suffix nobody could guess, so they are
 * collected as each save lands.
 */
export interface CreatedEventDetail extends EventDetail {
  occurrenceSlugs: string[];
}

/**
 * An `EventSummary` with both tallies present, as `toEventSummary` builds it.
 * Every route that serves one (each list row, and the detail) passes it
 * through `withholdHiddenAttendeeCounts` on its way out.
 */
export interface CountedEventSummary extends Omit<
  EventSummary,
  'goingCount' | 'seatsTaken'
> {
  goingCount: number;
  seatsTaken: number;
}

export interface EventDetail extends EventSummary {
  description: string;
  /**
   * The video link for an online gathering — the online equivalent of
   * `address`, and gated identically (PRD-182).
   *
   * `null` for anyone who is not an organiser or a confirmed 'going' attendee,
   * the gate a host-typed street address has. It stays gated when `address`
   * is a public business address. It used to be sent to every reader of
   * the detail, which would have published a Zoom/Meet link on a public page
   * the moment the frontend started rendering it — the same "a house party has
   * to be listable without its door being public" rule, applied to the door
   * that happens to be a URL.
   */
  onlineUrl: string | null;
  /**
   * The host's https payment link, for a guest working out how to pay.
   * Every reader of the detail gets it (a guest needs it before RSVPing), and
   * it is null when the host gave none or the gathering is `free`. Display
   * only: the platform takes no money. Detail only, so cards never carry it.
   */
  paymentUrl: string | null;
  /**
   * The host's own words on how to pay, with the same audience and the same
   * null rules as `paymentUrl`.
   */
  paymentInstructions: string | null;
  /**
   * The host's https link to RSVP on another site (Shotgun, Eventbrite and
   * the like), or null when the host gave none. Every reader of the detail
   * gets it. Display only: the platform never learns whether anyone RSVP'd
   * there. An event with a link has a null `capacity`. Detail only, so cards
   * never carry it.
   */
  externalRsvpUrl: string | null;
  /**
   * When the gathering was last edited. Organiser-facing: the manage
   * dashboard's "last edited N days ago" line used to be computed from a MOCK
   * constant (`LAST_EDITED_AT`), so every real host read a fabricated edit age
   * that never moved when they edited (PRD-191).
   */
  updatedAt: Date;
  // The event's own community slug (or null) — resolved from `communityId`
  // via one extra lookup in `EventsService.buildDetail` (a single-event
  // fetch, not a hot list query), so the edit UI can offer the `community`
  // audience-scope tier for an event that already has a community without a
  // second round trip. Deliberately NOT added to `EventSummary`/browse-list
  // rows: doing so would require a join (or an extra batched lookup) on every
  // row of a hot browse/search page for a field only the edit flow needs.
  communitySlug: string | null;
  // The community this gathering is hosted with, for the event page's "with
  // <community>" line: its slug, display name, access tier and resolved
  // (`toImageUrl`) avatar, null when it has none. Independent of
  // `visibility`, so a `public` gathering can carry one. Resolved in
  // `EventsService.buildDetail` alongside `communitySlug`.
  //
  // PRIVATE COMMUNITIES: a `private` community withholds its existence from
  // everybody off its roster, so for a viewer who is neither on that roster
  // nor one of this gathering's organizers this is `null`, and so are
  // `communitySlug` and `communityId`. A public gathering hosted by a private
  // community stays readable; it just doesn't say by whom.
  community: {
    slug: string;
    name: string;
    accessTier: AccessTier;
    avatarImageUrl: string | null;
  } | null;
  // Guest communities (2026-10-08): the ACCEPTED guests in invite order.
  // Pending and declined rows reach organisers only, through
  // `GET /events/:slug/communities`. A private guest drops out for a viewer
  // who is neither on its roster nor an organiser, the rule `community`
  // follows above. `viewerManages` drives the guest team's "Remove our
  // community" action.
  guestCommunities: EventDetailGuestCommunity[];
  // The linked venue's display name + public slug (or null when `listingId`
  // is null, or the listing is no longer live), resolved via
  // `ListingLookupService.findLive` in `EventsService.buildDetail`, same
  // detail-only lookup shape as `communitySlug` immediately above. The
  // frontend builds the `/local/directory/:slug` link itself (see
  // `businessPath` in `routeMap.ts`) rather than the backend emitting a path.
  //
  // `latitude`/`longitude` are the listing's OWN map pin (degrees, as numbers),
  // for drawing the venue on a map. Unrelated to the gathering's attendee-only
  // `address`: this is the business's public pin, the one its directory page
  // already shows to every member, so it reveals nothing the venue name and
  // its link do not. Both are null whenever that public page would not show
  // the pin: the owner paused the listing, a moderator hid or removed it, it
  // is online-only, or it was never pinned. A permanently closed venue keeps
  // its pin, since its page stays up. See `VenueListingRef` in
  // `listing-lookup.service.ts` for the full rule.
  //
  // `address` is the business's public directory address (trimmed), the same
  // street line its directory page already prints for every member. It is
  // unrelated to the gathering's attendee-only `address` below, which the
  // host types and which stays gated to organisers and confirmed attendees.
  // Null under the same rule as the pin: the owner paused the listing, a
  // moderator hid or removed it, it is online-only, or no address was ever
  // typed. A permanently closed venue keeps it.
  venueListing: {
    slug: string;
    name: string;
    latitude: number | null;
    longitude: number | null;
    address: string | null;
  } | null;
  /**
   * ORGANISERS ONLY (LOC-16): whether the venue this gathering names has
   * agreed to carry it, so the host can see why their venue is or is not
   * showing on the business's own page.
   *
   * `undefined` for every other reader, the same shape `AttendeeView`'s
   * organiser-only fields use. A member browsing a gathering has no stake in
   * a consent negotiation between its host and a business, and publishing
   * "this venue has not agreed to this" to strangers would turn a private
   * pending state into a public accusation.
   *
   * `undefined` for an organiser too when the gathering has never named a
   * listed venue: there is no attachment to describe. A free-text venue needs
   * nobody's consent and is unaffected by any of this.
   *
   * Three states:
   *  - `pending`: attached, the owner has not answered. Shows to signed-in
   *    members on the venue page, flagged as unconfirmed; withheld from the
   *    anonymous, CDN-cached version of that page.
   *  - `confirmed`: the owner agreed (or the attachment predates LOC-16 and
   *    was grandfathered, in which case `confirmedAt` is null).
   *  - `detached`: the owner removed it. `venueListing` is null and the
   *    gathering has fallen back to its free-text `venue` string. The host
   *    cannot re-attach that same venue.
   */
  venueAttachment?: EventVenueAttachmentView;
  host: EventOrganizerView | null;
  cohosts: EventOrganizerView[];
  isOrganizer: boolean;
  /** How many members hold a waitlisted RSVP. `null` under the same rule as
   *  `goingCount` (`areAttendeeCountsWithheld`), the way
   *  `EventsService.attendees` withholds its own waitlist tally. */
  waitlistCount: number | null;
  myWaitlistPosition: number | null;
  /** Manage-dashboard "Show attendee count" toggle (`Event.showAttendeeCount`).
   *  Detail-only (not on `EventSummary`/browse cards — see
   *  `AddEventOptionsFlags`'s doc for the scoping call): the FE's
   *  `detailToGathering` hides the numeric "spots" copy from a non-organizer
   *  viewer when this is `false`. */
  showAttendeeCount: boolean;
  /** Manage-dashboard "Allow waitlist" toggle (`Event.allowWaitlist`) — when
   *  `false`, `RsvpService.rsvp()` rejects a 'going' RSVP at capacity instead
   *  of waitlisting. Detail-only, read by `SettingsTab` to seed the toggle. */
  allowWaitlist: boolean;
  /** The viewer's own RSVP details ("Anything we should know?" — guest count,
   *  access/dietary needs, visibility), or `null` when they have no active
   *  RSVP. Rides free on this same detail fetch so `RsvpDetailsModal` (FE)
   *  can load-on-open without a second request. */
  myRsvpDetails: RsvpDetailsView | null;
  /**
   * MSG-12 — a small pre-RSVP "who else is going" preview (safety-in-numbers:
   * seeing familiar/other attendees before committing to show up matters on a
   * queer-community platform). At most `EventsService.ATTENDEE_PREVIEW_LIMIT`
   * profiles, earliest RSVP first. Privacy-filtered for a non-organizer
   * viewer: empty when the host has turned off `showAttendeeCount`
   * (`EventsService.buildGoingAttendeesPreview`); always block-filtered
   * (blocked/blocking members never appear, in either direction — same rule
   * as `EventsService.attendees`). Each attendee's own "Who can see you're
   * going?" answer (PRD-414) also applies: a non-organizer sees a face only
   * when that answer admits them. The organizer's own view is never gated by
   * `showAttendeeCount` or by those answers: organisers see everyone. */
  goingAttendeesPreview: EventOrganizerView[];
  /** The block-filtered/privacy-gated total behind `goingAttendeesPreview` —
   *  NOT the same as `EventSummary.goingCount` (which is the raw, unfiltered
   *  RSVP count used for the public "N going" spots copy). It still counts
   *  members who hid their attendance (PRD-414): they are part of the
   *  "+N more" number, with no face or name. The FE derives its own "+N more"
   *  from `goingAttendeesPreviewTotal - goingAttendeesPreview.length`. */
  goingAttendeesPreviewTotal: number;

  /** Pulse Live. Null while the feature is hidden; `liveSessionCode` is null
   *  for barred viewers and idle sessions. Detail only. */
  quizshow: QuizshowEventDetail | null;

  // ── Where it actually is (LOC-04) ────────────────────────────────────────
  /**
   * The street address, or null when the viewer has not earned it.
   *
   * ADDRESS PRIVACY, the same rule `toHousingListingDTO` applies to a home's
   * precise point: `venue` and `neighbourhood` are public (they are what
   * makes a gathering findable), and the exact door is disclosed only to an
   * organiser or to somebody holding a confirmed 'going' RSVP. A house party
   * or a pop-up can therefore be listed at all, which it could not be while
   * the only location field was a 300-character venue name.
   *
   * A gathering at a listed venue also carries that business's own public
   * address on `venueListing.address`, which every reader may see because the
   * venue's directory page already shows it.
   *
   * PUBLIC BUSINESS ADDRESS. Every reader gets this field, and
   * `locationPrecision` reads 'exact', when it is the street line the
   * directory page of the venue listing or of the "Run by" listing already
   * prints for every member. The comparison ignores case and extra
   * whitespace, and a listing's address counts only while its page shows it
   * (the rule `venueListing.address` follows: the listing is live, its owner
   * has it switched on, moderators left it up, it has premises, and its
   * address has text; a permanently closed business keeps it). A mobile "Run by" business counts with its meeting
   * point, which its page prints. A host-typed address that differs stays
   * gated as above. See `EventsService.buildDetail`.
   *
   * `locationPrecision` tells the client which of the two it is holding, so
   * the page can honestly say "the address is shared once you RSVP" rather
   * than rendering an empty line.
   */
  address: string | null;
  /** The host's arrival directions ("through the courtyard, second door,
   *  ring twice"). Organisers and confirmed 'going' attendees only, also
   *  when `address` is a public business address. */
  arrivalNotes: string | null;
  locationPrecision: 'venue' | 'exact';
  /** "PT / EN bilingual", "Portuguese only", ... or null. */
  language: string | null;
  /** The gathering's six accessibility answers, always a complete map. The
   *  same three-valued vocabulary business listings use, so "unknown" stays
   *  distinct from "no". */
  accessibilityAnswers: ListingAccessibilityAnswerMap;
  /** The host's free-text access note, or '' when they wrote none. */
  accessibilityNote: string;

  // ── Care (create-gathering v2) ───────────────────────────────────────────
  // Public to every reader of the detail: all of it is written so a member can
  // decide whether to come, which is a decision made before RSVPing.
  /** Content note keys from `CONTENT_NOTE_KEYS`, empty when there are none. */
  contentNotes: ContentNote[];
  /** The host's one-line house rules, or null. */
  houseRules: string | null;
  /** The host's chosen cutoff, or null when RSVPs stay open until the end. */
  rsvpCutoff: RsvpCutoff | null;
  /** ISO 8601 instant RSVPs close (`rsvpClosesAt` in `gathering-extras.ts`),
   *  or null when there is no cutoff. The server refuses a new RSVP from this
   *  instant on, so the client renders its closed state from this value. */
  rsvpClosesAt: string | null;
  /** Which optional questions the RSVP details modal asks. Always complete. */
  rsvpQuestions: RsvpQuestions;
  /** The host's own extra RSVP question, or null. */
  customRsvpQuestion: string | null;
  /** Announcements the organisers have sent, newest first (LOC-06). Rides on
   *  the detail so an attendee reads "we moved to the back room" on the page
   *  they are already looking at, not only in a notification that has since
   *  scrolled away. Empty for a viewer with no stake in the event. */
  announcements: EventAnnouncementView[];
}

/**
 * What `PATCH /events/:slug` answers: the edited occurrence's detail plus how
 * many people this edit notified.
 */
export interface UpdatedEventDetail extends EventDetail {
  /** Distinct people sent an `EventUpdated` notification by this edit, across
   *  every occurrence it touched. 0 when no start time or location moved, the
   *  gathering is not published, or nobody with a stake in it is left to tell
   *  once members who switched gathering updates off are dropped. */
  notifiedCount: number;
}

/**
 * The state of a gathering's link to a directory listing, as its ORGANISERS
 * see it (LOC-16). See `EventDetail.venueAttachment`.
 */
export interface EventVenueAttachmentView {
  state: 'pending' | 'confirmed' | 'detached';
  /** ISO 8601, or null when the state is not `confirmed`, or when it is
   *  `confirmed` because the attachment predates venue consent and was
   *  grandfathered rather than agreed to. */
  confirmedAt: string | null;
  /** ISO 8601 when the owner detached, null otherwise. */
  detachedAt: string | null;
}

/**
 * Builds the organiser-only venue-attachment view, or `undefined` when this
 * gathering has never named a listed venue and there is nothing to describe.
 *
 * `detached` is derived rather than stored: a detachment nulls `listing_id`
 * outright (so no reader can forget to check a third enum state and leak the
 * link) and leaves `venueDetachedAt` behind as the record that it happened.
 */
export function toEventVenueAttachmentView(
  event: Event,
): EventVenueAttachmentView | undefined {
  if (!event.listingId) {
    if (!event.venueDetachedAt) return undefined;
    return {
      state: 'detached',
      confirmedAt: null,
      detachedAt: event.venueDetachedAt.toISOString(),
    };
  }
  return {
    state:
      event.venueConfirmation === EventVenueConfirmation.Confirmed
        ? 'confirmed'
        : 'pending',
    confirmedAt: event.venueConfirmedAt
      ? event.venueConfirmedAt.toISOString()
      : null,
    detachedAt: null,
  };
}

/** One host announcement as served to attendees and organisers alike
 *  (`EventDetail.announcements`, `GET /events/:slug/announcements`). */
export interface EventAnnouncementView {
  id: string;
  body: string;
  createdAt: Date;
  /** The organiser who sent it, or null when their account has since been
   *  erased. */
  author: EventOrganizerView | null;
  /** How many members the fan-out reached at send time. Organiser-facing
   *  detail; an attendee simply ignores it. `null` on the detail's copy when
   *  the host hid the attendee count from this viewer
   *  (`areAttendeeCountsWithheld`): the fan-out is every live RSVP, so the
   *  figure would hand back the headcount the host hid. */
  recipientCount: number | null;
}

export function toEventAnnouncementView(
  announcement: EventAnnouncement,
  author: Profile | undefined,
): EventAnnouncementView {
  return {
    id: announcement.id,
    body: announcement.body,
    createdAt: announcement.createdAt,
    author: toOrganizerView(author),
    recipientCount: announcement.recipientCount,
  };
}

/** One barred member (`GET /events/:slug/bans`) — ORGANISERS ONLY. The
 *  `reason` is the organiser's own note and never leaves this view. */
export interface EventBanView {
  slug: string;
  firstName: string;
  lastName: string;
  avatarUrl: string | null;
  reason: string | null;
  createdAt: Date;
}

export function toEventBanView(
  ban: EventBan,
  profile: Profile | undefined,
): EventBanView {
  return {
    slug: profile?.slug ?? '',
    firstName: profile?.firstName ?? '',
    lastName: profile?.lastName ?? '',
    // Organiser-only is not the same as consented. A member barred from a
    // gathering never agreed to have their face shown to the host who barred
    // them, and this is the list where the subject is least likely to want it.
    // The name is what identifies a person on a door list, so gating the photo
    // costs the organiser nothing. ENG-152, extended to this mapper at the
    // request of the gatherings owner.
    avatarUrl: toVisibleAvatarUrl(profile),
    reason: ban.reason,
    createdAt: ban.createdAt,
  };
}

/** The self-service fields `RsvpDetailsModal` (FE) reads and writes. See
 *  `EventRsvp`'s "RSVP details" columns and `RsvpService.updateRsvpDetails`. */
export interface RsvpDetailsView {
  guestCount: number;
  accessNeeds: string | null;
  dietaryNeeds: string | null;
  visibility: string | null;
  /** The attendee's answer to the pronouns question, or null. */
  pronouns: string | null;
  /** The attendee's answer to the host's own question, or null. */
  customAnswer: string | null;
}

export function toRsvpDetailsView(rsvp: EventRsvp): RsvpDetailsView {
  return {
    guestCount: rsvp.guestCount,
    accessNeeds: rsvp.accessNeeds,
    dietaryNeeds: rsvp.dietaryNeeds,
    visibility: rsvp.visibility,
    pronouns: rsvp.pronouns ?? null,
    customAnswer: rsvp.customAnswer ?? null,
  };
}

/**
 * The care fields a gathering's detail carries, mapped by hand from the row.
 *
 * Defensive about rows loaded without the columns (a fixture, or a partial
 * select): an absent array reads as empty and the question map is always
 * completed, so the wire shape stays the same however the row was loaded.
 */
export function toEventCareFields(
  event: Event,
): Pick<
  EventDetail,
  | 'contentNotes'
  | 'houseRules'
  | 'rsvpCutoff'
  | 'rsvpClosesAt'
  | 'rsvpQuestions'
  | 'customRsvpQuestion'
> {
  const rsvpCutoff = event.rsvpCutoff ?? null;
  const closesAt = rsvpClosesAt(event.startAt, rsvpCutoff);
  return {
    contentNotes: event.contentNotes ?? [],
    houseRules: event.houseRules ?? null,
    rsvpCutoff,
    rsvpClosesAt: closesAt ? closesAt.toISOString() : null,
    rsvpQuestions: mergeRsvpQuestions(event.rsvpQuestions),
    customRsvpQuestion: event.customRsvpQuestion ?? null,
  };
}

export interface AttendeeView {
  slug: string;
  firstName: string;
  lastName: string;
  avatarUrl: string | null;
  status: RsvpStatus;
  waitlistPosition: number | null;
  /**
   * When a host or co-host marked this attendee as arrived, or null (LOC-03).
   * ORGANISERS ONLY: a regular viewer of a guest list has no business
   * knowing who has physically walked through a door and who has not.
   */
  checkedInAt: Date | null;
  /**
   * ── ATTENDEE PII, ORGANISERS ONLY (LOC-07) ────────────────────────────────
   *
   * The three things an attendee typed into "Anything we should know?": how
   * many people they are bringing, what they need to get in, what they can
   * eat. A member declaring "I use a wheelchair, I need step-free entry" and
   * choosing "everyone can see this" used to reach nobody at all: the stored
   * `visibility` column was written by the modal and read by no code path,
   * and the organiser's list carried name, avatar and status and nothing
   * else.
   *
   * One gate: the viewer is the host or a co-host. These fields are
   * `undefined` for every other reader, on every route, and the attendee list
   * is never `@Public()`. The organiser always receives every answer
   * (PRD-415): the attendee's `visibility` choice decides which other members
   * see that they are going, and the answers were written for the host.
   *
   * A row that has answered nothing simply carries a zero guest count and
   * nulls.
   */
  guestCount?: number;
  accessNeeds?: string | null;
  dietaryNeeds?: string | null;
  /** The attendee's answer to "Who can see you're going?" (PRD-414), echoed
   *  so the organiser's UI can mark a member who asked to be listed to the
   *  organisers only. Organisers only, like the three fields above. */
  detailsVisibility?: string | null;
  /** The attendee's answer to the pronouns question. Organisers only. */
  pronouns?: string | null;
  /** The attendee's answer to the host's own question. Organisers only. */
  customAnswer?: string | null;
  /**
   * The member whose invite brought this attendee in, or null when nobody
   * did. ORGANISERS ONLY: who invited whom is a social link the attendee
   * never chose to publish, so `EventsService.attendees` sets this key for
   * the host and co-hosts alone and leaves it off every other reader's row.
   */
  invitedBy?: EventOrganizerView | null;
}

/**
 * `GET /events/:slug/attendees?status=&page=` — one RSVP status's own
 * paginated page (`going` or `waitlisted`, never both at once — see
 * `EventsService.attendees`). `capacity` rides along so the FE doesn't need a
 * second request just to render the "N of capacity spots filled" bar; `total`
 * IS that status's count (going-count or waitlist-count, depending on which
 * `status` was requested).
 */
export interface AttendeesPageDTO extends Paginated<AttendeeView> {
  capacity: number | null;
  /** Members holding a 'going' RSVP, whichever status page was requested. */
  goingCount: number;
  /** Seats those RSVPs occupy: going members plus their declared guests. The
   *  number to compare against `capacity` (LOC-07). */
  seatsTaken: number;
  /** Members on the waitlist, whichever status page was requested. */
  waitlistCount: number;
  /**
   * How many 'going' members have been checked in at the door (LOC-03).
   *
   * `null` means NO LONGER RECORDED, never zero. The attendance retention
   * sweep erases `checked_in_at` once a gathering is past its window
   * (`EventAttendanceRetentionService`), at which point the count cannot be
   * stated at all and a client must render "no longer recorded" rather than a
   * figure. `0` keeps its literal meaning: nobody arrived.
   *
   * Always `0` for a non-organiser viewer, who never sees check-in state and
   * for whom "no longer recorded" would be the wrong explanation.
   */
  checkedInCount: number | null;
}

// `GET /events/:slug/lineup` and the organizer writes: the "who performed"
// list. Organizers get every row with its status; everyone else gets accepted
// rows only (`EventLineupService.buildLineupDTO`). `name` mirrors
// `EndorserView`'s single display string.
export interface EventLineupEntryView {
  id: string;
  slug: string;
  name: string;
  avatarUrl: string | null;
  role: string;
  status: EventLineupEntryStatus;
}

// `viewerEntry` is the caller's own row in any status, or null, so the
// gathering page can show a pending invite or "you're on the lineup".
export interface EventLineupDTO {
  entries: EventLineupEntryView[];
  viewerEntry: EventLineupEntryView | null;
}

export function toLineupEntryView(
  entry: EventLineupEntry,
  profile: Profile | undefined,
): EventLineupEntryView | null {
  if (!profile) return null;
  return {
    id: entry.id,
    slug: profile.slug,
    name: `${profile.firstName} ${profile.lastName}`.trim(),
    // Deliberately OUTSIDE the `photoVisible` gate, unlike every other mapper
    // in this file. The lineup is a published performance credit under a stage
    // identity, and `photoVisible` answers a different question: whether
    // strangers see this member's face on their member profile. Gating here
    // would silently strip artwork from a credit the artist chose to publish.
    // Decided with the gatherings owner alongside ENG-152.
    avatarUrl: toImageUrl(profile.avatarUrl),
    role: entry.role,
    status: entry.status,
  };
}

export function toOrganizerView(
  profile: Profile | undefined,
): EventOrganizerView | null {
  if (!profile) return null;
  return {
    slug: profile.slug,
    firstName: profile.firstName,
    lastName: profile.lastName,
    // `common/member-ref.ts` already names "an event host" as a face the
    // `photoVisible` gate exists to withhold, and the feed honours it for
    // gathering actors through `toMemberRef`. This mapper is the one that
    // reaches the event card and detail header, so it has to agree.
    avatarUrl: toVisibleAvatarUrl(profile),
  };
}

export function toEventSummary(
  e: Event,
  goingCount: number,
  myRsvp: EventRsvp | null,
  isBookmarked: boolean,
  // Pre-loaded crop lookup for `coverImageUrl` — the caller batches ONE
  // `MediaCropService.getMany` and passes the resulting Map straight through;
  // this mapper stays synchronous.
  crops: Map<string, CropRect> = new Map(),
  // Pre-resolved host profile — the caller batches ONE `profilesByUserIds`
  // lookup per page (mirrors `crops` above), keyed by `e.hostId`.
  host: EventOrganizerView | null = null,
  // Pre-loaded series row for `e.seriesId`, when set — the caller batches
  // ONE lookup per page (mirrors `crops`/`host` above), keyed by series id.
  series: EventSeries | undefined = undefined,
  // Seats occupied: `goingCount` plus every declared extra guest. Defaults to
  // the row count so a caller with no guest tally in hand (or a fixture)
  // behaves exactly as this function did before LOC-07, rather than silently
  // reporting zero seats taken.
  seatsTaken: number = goingCount,
  // The resolved "Run by" line, or null. Both callers in `EventsService`
  // (`summarize` and `buildDetail`) resolve it in one batched read and pass
  // it; the default keeps any other caller on the old shape.
  runByListing: RunByListingRef | null = null,
  // The lead community as this viewer may see it (see
  // `EventSummary.hostingCommunity`), resolved by the caller: one batched
  // read per page in `summarize`, the detail's own lookup in `buildDetail`.
  // The default keeps any other caller on a card that names no community.
  hostingCommunity: EventSummaryCommunityRef | null = null,
  // Whether an accepted guest community co-hosts it (see
  // `EventSummary.isCoHosted`), resolved by the caller like
  // `hostingCommunity`. The default reads as hosted alone.
  isCoHosted = false,
): CountedEventSummary {
  return {
    slug: e.slug,
    title: e.title,
    startAt: e.startAt,
    endAt: e.endAt,
    timezone: e.timezone,
    venue: e.venue,
    isOnline: e.isOnline,
    // SEC-04: a member storage key names whoever uploaded the cover (the host
    // or a co-host), so every read gets the event's opaque reference. The
    // edit flow sends a cover only when the host picks a new one, and the
    // write interceptor resolves a reference it does send.
    coverImageUrl: toImageUrlByReference(
      e.coverImageUrl,
      eventCoverPhotoReference(e.id),
    ),
    coverCrop: cropFor(e.coverImageUrl, crops),
    visibility: e.visibility,
    status: e.status,
    capacity: e.capacity,
    goingCount,
    seatsTaken,
    isFull: e.capacity !== null && seatsTaken >= e.capacity,
    myRsvpStatus: myRsvp ? myRsvp.status : null,
    isBookmarked,
    communityId: e.communityId,
    hostingCommunity,
    isCoHosted,
    listingId: e.listingId,
    neighbourhood: e.neighbourhood,
    eventType: e.eventType,
    gatheringFamily: e.gatheringFamily,
    formatDetails: e.formatDetails,
    cost: e.cost,
    isFree: isFreeCost(e.cost),
    themes: e.themes ?? [],
    costKind: e.costKind ?? null,
    host,
    series: toEventSeriesView(e, series),
    runByListing,
  };
}

/**
 * Whether this viewer is denied the gathering's attendee tallies: true when the
 * host turned `Event.showAttendeeCount` off and the viewer is not one of its
 * organisers. The caller decides `isOrganizerViewing` (the host or an accepted
 * co-host), so a list page can answer it from one batched co-host lookup.
 */
export function areAttendeeCountsWithheld(
  event: Pick<Event, 'showAttendeeCount'>,
  isOrganizerViewing: boolean,
): boolean {
  return !event.showAttendeeCount && !isOrganizerViewing;
}

/**
 * The gate on the going tallies (`Event.showAttendeeCount`), applied to every
 * list row and to the detail. A host who turned the count off gets
 * `goingCount` and `seatsTaken` back as null for every viewer who is not an
 * organiser; the host and co-hosts keep the real numbers, since the toggle
 * only governs what others see. `isFull` stays as computed, since a boolean
 * names no figure.
 *
 * `community-public.service.ts`'s `toUpcomingGathering` honours the same flag
 * more strictly: that public page serves no organiser view, so it withholds
 * the count from everybody, the host included.
 */
export function withholdHiddenAttendeeCounts(
  event: Event,
  summary: CountedEventSummary,
  isOrganizerViewing: boolean,
): EventSummary {
  if (!areAttendeeCountsWithheld(event, isOrganizerViewing)) return summary;
  return { ...summary, goingCount: null, seatsTaken: null };
}

/**
 * @param forOrganizer When true the viewer is the host or a co-host, so the
 *   check-in stamp and the attendee's declared needs may be attached. Defaults
 *   to FALSE — every other read of a guest list gets name, avatar and status
 *   and nothing more, which is what this route carried before LOC-07.
 */
export function toAttendeeView(
  rsvp: EventRsvp,
  profile: Profile | undefined,
  forOrganizer = false,
): AttendeeView {
  const base: AttendeeView = {
    slug: profile?.slug ?? '',
    firstName: profile?.firstName ?? '',
    lastName: profile?.lastName ?? '',
    // The attendee's `photoVisible` switch, through the one shared spelling.
    // It applies at every `forOrganizer` level: whether the host may see the
    // roster at all is already settled upstream by `event.showAttendeeCount`
    // in `EventsService.attendees`, and this is the separate question of
    // whether a member who hid their face still has it rendered to whoever is
    // entitled to the list. Attending a gathering is not republishing a photo.
    avatarUrl: toVisibleAvatarUrl(profile),
    status: rsvp.status,
    waitlistPosition: rsvp.waitlistPosition,
    checkedInAt: forOrganizer ? rsvp.checkedInAt : null,
  };
  if (!forOrganizer) return base;
  // PRD-415: the organiser always gets every answer. `rsvp.visibility` is the
  // attendee's answer to "Who can see you're going?", which decides which
  // OTHER members see this row at all (`restrictToAttendeesVisibleTo`). The
  // notes were written for the host, who needs them to run the gathering, so
  // no setting withholds them here.
  return {
    ...base,
    guestCount: rsvp.guestCount,
    accessNeeds: rsvp.accessNeeds,
    dietaryNeeds: rsvp.dietaryNeeds,
    detailsVisibility: rsvp.visibility,
    pronouns: rsvp.pronouns ?? null,
    customAnswer: rsvp.customAnswer ?? null,
  };
}

/**
 * Whether a free-text cost reads as free.
 *
 * The ONE place this rule lives: the `cost=free` browse filter's SQL mirrors
 * it, and `EventSummary.isFree` is produced by it, so a card's "free" chip
 * can never disagree with the filter that produced the card.
 *
 * An unset cost counts as free, because that is what every gathering created
 * before the column existed actually was: the wizard had no pricing step, so
 * nobody was charged at a door this platform knew about.
 */
export function isFreeCost(cost: string | null): boolean {
  if (cost === null) return true;
  const normalized = cost.trim().toLowerCase();
  if (normalized === '') return true;
  // Portuguese and English, both the way a host actually writes it.
  return (
    normalized === 'free' ||
    normalized === 'gratis' ||
    normalized === 'gratuito' ||
    normalized === 'grátis' ||
    normalized === 'free entry' ||
    normalized === 'entrada livre' ||
    normalized === 'entrada gratuita' ||
    normalized === '0' ||
    normalized === '0 eur' ||
    normalized === '0eur' ||
    normalized === 'no cost'
  );
}

/** One accepted guest community on a gathering's detail. `id` is the
 *  `event_communities` row id, which `DELETE /event-communities/:id` takes.
 *  `avatarImageUrl` is resolved (`toImageUrl`), as on `EventDetail.community`. */
export interface EventDetailGuestCommunity {
  id: string;
  slug: string;
  name: string;
  accessTier: AccessTier;
  avatarImageUrl: string | null;
  /** The viewer is an owner, co-owner or mod of this guest community. */
  viewerManages: boolean;
}

/** A row of a community's own upcoming lane (the pulse): the summary plus
 *  whether this community leads the gathering or joined it as a guest. */
export type CommunityUpcomingEventSummary = EventSummary &
  CommunityHostingFields;
