import { FindOptionsWhere, In } from 'typeorm';
import { ReportSubjectType } from '../reports/entities/report.entity';
import {
  ownRosterRowCountsSql,
  parentStaffOfSpaceSql,
} from '../communities/subcommunity-rules';
import { Event, EventStatus, EventVisibility } from './entities/event.entity';
import { acceptedGuestExistsSql } from './event-community-hosting';
import { keepUnlessEveryHostHiddenSql } from './hidden-event-communities.sql';

/*
 * Event read surfaces: every place that lists or shows events to someone,
 * and which events it hides from them. One row per surface in
 * `EVENT_READ_SURFACES` states each fact (status, audience, takedown, blocks,
 * hidden communities, spaces) and where it is applied: in SQL, on loaded
 * rows, or at the call site. Changing who sees an event on a surface means
 * changing its row here.
 *
 * Three ways in, picked by a row's `engine`:
 *  - `scope`: `EventReadScopeService.open` (viewer reads, then `applyTo` a
 *    query builder and `keep` loaded rows),
 *  - `sql`: `eventReadSql`, a viewer-free predicate for raw SQL strings and
 *    for `andWhere`,
 *  - `findOptions`: `eventReadFindWhere`, viewer-free find options.
 */

/**
 * The moderation subject type events are reported and taken down under,
 * keyed by the event's uuid. Every event takedown read (SQL or row) names
 * this constant; the surface record says which surfaces apply it.
 */
export const EVENT_MODERATION_SUBJECT_TYPE = ReportSubjectType.Event;

/** One fact a surface may hide an event on. */
export type EventReadFact =
  | 'status'
  | 'audience'
  | 'takedown'
  | 'blocks'
  | 'hiddenCommunities'
  | 'spaces';

/** Where a fact is applied: in the query, on loaded rows, or by the caller (`site`, named in the record). */
export type EventReadPlacement = 'sql' | 'row' | 'site';

/** Who skips a row-placed fact because they organize the event. */
export type EventOrganizerPass = 'nobody' | 'host' | 'hostOrCohost';

/**
 * The space rule (user decision 2026-12-03, "effective role everywhere") on
 * its own, for a surface whose audience carries none: an event hosted by a
 * space (a community with a `parent_id`) stays only for a viewer holding an
 * effective role in that space, parent staff included, plus the organizers
 * `organizerPasses` names. Rendered in SQL by `effectiveRoleSpaceSql`.
 */
export interface EventSpaceRule {
  readonly rule: 'effectiveRole';
  readonly at: 'sql';
  readonly organizerPasses: EventOrganizerPass;
}

/** One surface's row in `EVENT_READ_SURFACES`. */
export interface EventReadSurfaceSpec {
  /** scope = `EventReadScopeService.open`; sql = `eventReadSql`; findOptions = `eventReadFindWhere`. */
  readonly engine: 'scope' | 'sql' | 'findOptions';
  readonly viewer: 'member' | 'none';
  readonly status:
    | { readonly rule: 'any' }
    | { readonly rule: 'published'; readonly at: EventReadPlacement }
    | {
        readonly rule: 'notDraft';
        readonly at: 'row';
        readonly organizerPasses: EventOrganizerPass;
      }
    | { readonly rule: 'notCancelled'; readonly at: 'site' };
  readonly audience:
    /** The site's own join or relation scopes the rows. */
    | { readonly form: 'unscoped' }
    /** A fixed tier list, always in SQL. */
    | { readonly form: 'tiers'; readonly tiers: readonly EventVisibility[] }
    /** Browse discovery in SQL, the space rule included. */
    | { readonly form: 'discoverable' }
    /** On rows through `EventAudienceGateService`; organizers pass inside the gate. */
    | { readonly form: 'fullGate' };
  readonly takedown:
    | false
    | { readonly at: 'sql' }
    | { readonly at: 'row'; readonly organizerPasses: EventOrganizerPass };
  readonly blocks:
    | false
    | { readonly at: 'sql' | 'site' }
    | { readonly at: 'row'; readonly organizerPasses: EventOrganizerPass };
  /** The viewer's hidden event communities, in SQL, browse only. */
  readonly hiddenCommunities: boolean;
  /**
   * Events hosted by a space. `ignored`: no space test (the viewer organizes
   * the events, or the surface is a staff or organizer tool).
   * `insideDiscoverable` / `insideFullGate`: the audience applies the space
   * rule itself. An `EventSpaceRule`: the rule on its own, in SQL.
   * `excludedForEveryone`: no space event at all. `site`: the call site
   * applies it, named in the record.
   */
  readonly spaces:
    | 'ignored'
    | 'insideDiscoverable'
    | 'insideFullGate'
    | EventSpaceRule
    | 'excludedForEveryone'
    | 'site';
}

/** The space rule for a viewer's own RSVP lists and the venue owner inbox: hosts and co-hosts keep their events. */
const SPACE_RULE_ORGANIZERS_PASS: EventSpaceRule = {
  rule: 'effectiveRole',
  at: 'sql',
  organizerPasses: 'hostOrCohost',
};

/**
 * Which events each surface hides, and where. The single place to change a
 * visibility rule for a surface: the renderers below and
 * `EventReadScopeService` read nothing else. Sites name the call site each
 * row serves.
 */
export const EVENT_READ_SURFACES = {
  // `EventsService.list 'hosting'`
  hostingList: {
    engine: 'findOptions',
    viewer: 'none',
    status: { rule: 'any' },
    audience: { form: 'unscoped' },
    takedown: false,
    blocks: false,
    hiddenCommunities: false,
    spaces: 'ignored',
  },
  // `EventsService.list 'going'/'waitlisted'`
  attendingList: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'any' },
    audience: { form: 'unscoped' },
    takedown: { at: 'sql' },
    blocks: { at: 'sql' },
    hiddenCommunities: false,
    spaces: SPACE_RULE_ORGANIZERS_PASS,
  },
  // `EventsService.list 'past'`
  pastList: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'any' },
    audience: { form: 'unscoped' },
    takedown: { at: 'sql' },
    blocks: { at: 'sql' },
    hiddenCommunities: false,
    spaces: SPACE_RULE_ORGANIZERS_PASS,
  },
  // `EventBookmarksService.listSaved`. Drafts, takedowns and spaces as the
  // detail gate answers them, so a saved card never opens onto a 404.
  savedList: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'notDraft', at: 'row', organizerPasses: 'hostOrCohost' },
    audience: { form: 'fullGate' },
    takedown: { at: 'sql' },
    blocks: { at: 'sql' },
    hiddenCommunities: false,
    spaces: 'insideFullGate',
  },
  // `EventsService.list 'upcoming'`, `listBrowsePage`
  browseUpcoming: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'published', at: 'sql' },
    audience: { form: 'discoverable' },
    takedown: { at: 'sql' },
    blocks: { at: 'sql' },
    hiddenCommunities: true,
    spaces: 'insideDiscoverable',
  },
  // The same browse with `includeHidden`
  browseUpcomingShowingHidden: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'published', at: 'sql' },
    audience: { form: 'discoverable' },
    takedown: { at: 'sql' },
    blocks: { at: 'sql' },
    hiddenCommunities: false,
    spaces: 'insideDiscoverable',
  },
  // `EventsService.searchByText`
  globalSearch: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'published', at: 'sql' },
    audience: { form: 'discoverable' },
    takedown: { at: 'sql' },
    blocks: { at: 'sql' },
    hiddenCommunities: false,
    spaces: 'insideDiscoverable',
  },
  // `EventsService.listUpcomingByCommunity`
  communityLane: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'published', at: 'sql' },
    audience: { form: 'fullGate' },
    takedown: { at: 'sql' },
    blocks: { at: 'sql' },
    hiddenCommunities: false,
    spaces: 'insideFullGate',
  },
  // `EventsService.listForMemberProfile`, a visitor
  profileVisitor: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'published', at: 'sql' },
    audience: { form: 'discoverable' },
    takedown: { at: 'sql' },
    blocks: { at: 'sql' },
    hiddenCommunities: false,
    spaces: 'insideDiscoverable',
  },
  // `EventsService.listForMemberProfile`, the owner
  profileOwner: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'published', at: 'sql' },
    audience: {
      form: 'tiers',
      tiers: [
        EventVisibility.Public,
        EventVisibility.Members,
        EventVisibility.Network,
        EventVisibility.Community,
      ],
    },
    takedown: { at: 'sql' },
    blocks: { at: 'sql' },
    hiddenCommunities: false,
    spaces: 'ignored',
  },
  // `EventsService.assertCanView`, through `EventReadScopeService.assertViewable`
  eventDetail: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'notDraft', at: 'row', organizerPasses: 'hostOrCohost' },
    audience: { form: 'fullGate' },
    takedown: { at: 'row', organizerPasses: 'hostOrCohost' },
    // An erased host (null `hostId`) has no block to honour and passes.
    blocks: { at: 'row', organizerPasses: 'hostOrCohost' },
    hiddenCommunities: false,
    spaces: 'insideFullGate',
  },
  // `CalendarFeedService.buildFeed`. The organizers the detail gate admits
  // keep their own events: host and co-hosts.
  calendarFeed: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'published', at: 'sql' },
    audience: { form: 'unscoped' },
    takedown: { at: 'row', organizerPasses: 'hostOrCohost' },
    blocks: false,
    hiddenCommunities: false,
    spaces: SPACE_RULE_ORGANIZERS_PASS,
  },
  // `EventRemindersService.fanOutDueReminders`; its find applies the status.
  // The space rule is per recipient at the site (F46):
  // `EventAudienceGateService.candidatesInsideHostingSpaces` drops an RSVP
  // holder with no effective role in the space, host and co-hosts passing.
  reminderFanOut: {
    engine: 'scope',
    viewer: 'none',
    status: { rule: 'published', at: 'sql' },
    audience: { form: 'unscoped' },
    takedown: { at: 'row', organizerPasses: 'nobody' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'site',
  },
  // `EventLineupService.getInvite`/`respond`
  lineupInvite: {
    engine: 'scope',
    viewer: 'none',
    status: { rule: 'any' },
    audience: { form: 'unscoped' },
    takedown: { at: 'row', organizerPasses: 'nobody' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'ignored',
  },
  // `EventBatchTemplateService.resolveForCaller`
  batchTemplate: {
    engine: 'scope',
    viewer: 'none',
    status: { rule: 'notCancelled', at: 'site' },
    audience: { form: 'unscoped' },
    takedown: { at: 'row', organizerPasses: 'nobody' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'ignored',
  },
  // `LandingService.gatheringEligibilityQuery`. The homepage is read signed
  // out, so a space's event never shows there (F47); the row form in
  // `gatheringHiddenReason` names it `space_event` for the admin.
  landingFeature: {
    engine: 'sql',
    viewer: 'none',
    status: { rule: 'published', at: 'sql' },
    audience: { form: 'tiers', tiers: [EventVisibility.Public] },
    takedown: { at: 'sql' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'excludedForEveryone',
  },
  // The community public upcoming page. The space rule is
  // `effectiveRoleSpaceSql` at `CommunityPublicService.listUpcomingGatherings`,
  // which binds the viewer.
  communityPublicList: {
    engine: 'sql',
    viewer: 'none',
    status: { rule: 'published', at: 'sql' },
    audience: {
      form: 'tiers',
      tiers: [EventVisibility.Public, EventVisibility.Members],
    },
    takedown: { at: 'sql' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'site',
  },
  // `CommunityPublicService.loadCardFacts`: the card outsiders see, signed-out
  // teaser included, so a space's event never names itself there.
  communityCardNext: {
    engine: 'sql',
    viewer: 'none',
    status: { rule: 'published', at: 'sql' },
    audience: { form: 'tiers', tiers: [EventVisibility.Public] },
    takedown: { at: 'sql' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'excludedForEveryone',
  },
  // `ListingVenueEventsService.listForOwner`, `loadAttachedEventOr404`
  // (confirm); the viewer is the venue owner. A space's event stays only for
  // an owner with an effective role there or who organizes it (user decision
  // 2026-12-03). Detach reads outside this row: any event naming the venue.
  venueOwnerInbox: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'published', at: 'sql' },
    audience: {
      form: 'tiers',
      tiers: [EventVisibility.Public, EventVisibility.Members],
    },
    takedown: { at: 'sql' },
    blocks: { at: 'sql' },
    hiddenCommunities: false,
    spaces: SPACE_RULE_ORGANIZERS_PASS,
  },
  // `EventsService.notifyVenueOwnerBestEffort`, the venue owner's bell; the
  // viewer is the venue owner. The `venueOwnerInbox` row with blocks off: the
  // bell follows the inbox's status, tier, takedown and space rules and keeps
  // the warning across a block between the owner and the host (F60, user
  // decision 2026-12-04).
  venueOwnerBell: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'published', at: 'sql' },
    audience: {
      form: 'tiers',
      tiers: [EventVisibility.Public, EventVisibility.Members],
    },
    takedown: { at: 'sql' },
    blocks: false,
    hiddenCommunities: false,
    spaces: SPACE_RULE_ORGANIZERS_PASS,
  },
  // The feed gathering arm, general tabs. Blocks, mutes and sensitive tags
  // stay in `FeedService`; the space rule is `effectiveRoleSpaceSql` there.
  feedGeneral: {
    engine: 'sql',
    viewer: 'none',
    status: { rule: 'published', at: 'sql' },
    audience: {
      form: 'tiers',
      tiers: [EventVisibility.Public, EventVisibility.Members],
    },
    takedown: { at: 'sql' },
    blocks: { at: 'site' },
    hiddenCommunities: false,
    spaces: 'site',
  },
  // The feed gathering arm, communities tab. The membership arm stays in
  // `FeedService`; it admits a space event through the viewer's own space
  // roster row, inside the space rule.
  feedCommunities: {
    engine: 'sql',
    viewer: 'none',
    status: { rule: 'published', at: 'sql' },
    audience: {
      form: 'tiers',
      tiers: [
        EventVisibility.Public,
        EventVisibility.Members,
        EventVisibility.Community,
      ],
    },
    takedown: { at: 'sql' },
    blocks: { at: 'site' },
    hiddenCommunities: false,
    spaces: 'site',
  },
  // `openBrowsableEventSql` in `studio-discovery-sql.ts`
  studioOpenBrowsable: {
    engine: 'sql',
    viewer: 'none',
    status: { rule: 'published', at: 'sql' },
    audience: {
      form: 'tiers',
      tiers: [EventVisibility.Public, EventVisibility.Members],
    },
    takedown: { at: 'sql' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'excludedForEveryone',
  },
  // `VJ_UPCOMING_EVENTS_SQL`
  vjListed: {
    engine: 'sql',
    viewer: 'none',
    status: { rule: 'published', at: 'sql' },
    audience: {
      form: 'tiers',
      tiers: [EventVisibility.Public, EventVisibility.Members],
    },
    takedown: false,
    blocks: false,
    hiddenCommunities: false,
    spaces: 'ignored',
  },
  // `VJ_MEMBER_WITHHELD_EVENT_IDS_SQL`, used as `NOT (...)`
  vjMemberClear: {
    engine: 'sql',
    viewer: 'none',
    status: { rule: 'any' },
    audience: { form: 'unscoped' },
    takedown: { at: 'sql' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'excludedForEveryone',
  },
} as const satisfies Record<string, EventReadSurfaceSpec>;

/** Every surface name in `EVENT_READ_SURFACES`. */
export type EventReadSurface = keyof typeof EVENT_READ_SURFACES;

type EventReadSurfaceRecord = typeof EVENT_READ_SURFACES;

type EngineOf<Surface extends EventReadSurface> =
  EventReadSurfaceRecord[Surface]['engine'];

type SurfaceWithEngine<Engine extends EventReadSurfaceSpec['engine']> = {
  [Surface in EventReadSurface]: EngineOf<Surface> extends Engine
    ? Surface
    : never;
}[EventReadSurface];

/** The surfaces read through `EventReadScopeService.open`. */
export type ScopeSurface = SurfaceWithEngine<'scope'>;
/** The surfaces read through `eventReadSql`. */
export type SqlSurface = SurfaceWithEngine<'sql'>;
/** The surfaces read through `eventReadFindWhere`. */
export type FindOptionsSurface = SurfaceWithEngine<'findOptions'>;

/** The viewer id a surface takes: a member id when its row says `member`, null when `none`. */
export type ViewerIdFor<Surface extends EventReadSurface> =
  Surface extends EventReadSurface
    ? EventReadSurfaceRecord[Surface]['viewer'] extends 'member'
      ? string
      : null
    : never;

/** The viewer's id sets a scope reads once per request in `open`. */
export interface EventReadViewerSets {
  /** Accepted connections, uncapped. Read for `discoverable` only. */
  readonly connectionIds: readonly string[];
  /** Communities the viewer holds an effective role in. Read for `discoverable` only. */
  readonly communityIds: readonly string[];
  /** Communities the viewer hid from the browse. Read when `hiddenCommunities` only. */
  readonly hiddenCommunityIds: readonly string[];
}

/** The bound parameter names a predicate may carry, before the alias prefix. */
export type EventReadParameter =
  | 'connectionIds'
  | 'communityIds'
  | 'networkTier'
  | 'communityTier'
  | 'hiddenCommunityIds'
  | 'scoped'
  | 'viewerId';

/** A compiled predicate: its fragments in fact order and its bound parameters. */
export interface EventReadPredicate {
  readonly clauses: readonly string[];
  readonly parameters: Readonly<Record<string, unknown>>;
}

const EVENT_ALIAS_PATTERN = /^[a-z_][a-z0-9_]*$/;

/**
 * Throws a plain Error naming the surface and alias when the alias could not
 * be spliced into SQL safely. Every renderer here checks it first.
 */
export function assertEventReadAlias(
  surface: EventReadSurface,
  eventAlias: string,
): void {
  if (!EVENT_ALIAS_PATTERN.test(eventAlias)) {
    throw new Error(
      `Event read surface "${surface}": alias "${eventAlias}" must match ^[a-z_][a-z0-9_]*$`,
    );
  }
}

/** `eventRead_<alias>_<name>`: the one naming scheme for every parameter a read scope binds. */
export function eventReadParameterName(
  eventAlias: string,
  name: EventReadParameter,
): string {
  return `eventRead_${eventAlias}_${name}`;
}

function sqlLiteral(value: string): string {
  return `'${value}'`;
}

function columnSql(eventAlias: string, column: string): string {
  return `"${eventAlias}"."${column}"`;
}

function tiersSql(
  eventAlias: string,
  tiers: readonly EventVisibility[],
): string {
  return `${columnSql(eventAlias, 'visibility')} IN (${tiers.map(sqlLiteral).join(', ')})`;
}

function takedownSql(eventAlias: string): string {
  const moderation = `"${eventAlias}_moderation"`;
  return `NOT EXISTS (SELECT 1 FROM "content_moderation" ${moderation} WHERE ${moderation}."subject_type" = ${sqlLiteral(EVENT_MODERATION_SUBJECT_TYPE)} AND ${moderation}."subject_id" = ${columnSql(eventAlias, 'id')}::text AND (${moderation}."hidden_at" IS NOT NULL OR ${moderation}."removed_at" IS NOT NULL))`;
}

/** Spaces (communities with a parent) leave the rows, plus `admittedSql` when given. */
function spaceSql(eventAlias: string, admittedSql: string): string {
  const space = `"${eventAlias}_space"`;
  const communityColumn = columnSql(eventAlias, 'community_id');
  return `(${communityColumn} IS NULL OR NOT EXISTS (SELECT 1 FROM "communities" ${space} WHERE ${space}."id" = ${communityColumn} AND ${space}."parent_id" IS NOT NULL)${admittedSql})`;
}

/**
 * The space rule by effective role, in SQL: an event hosted by a space (a
 * community with a `parent_id`) stays only when the viewer holds an effective
 * role in that space, which is `resolveEffectiveRole`'s answer and the one
 * `effectiveCommunityIdsForUser` gives browse: a space roster row while a
 * parent roster row stands, or owner, co-owner or mod of the parent. An event
 * outside every space always stays. `organizerPasses` keeps the event for its
 * host (`host`) or its host and co-hosts (`hostOrCohost`) as well.
 *
 * `viewerParameter` is the name, without its colon, of a parameter the caller
 * binds to the viewer's id. Reads nothing ahead of the query: the space test
 * runs first, so the role subqueries only run for a space's events.
 */
export function effectiveRoleSpaceSql(
  eventAlias: string,
  viewerParameter: string,
  organizerPasses: EventOrganizerPass,
): string {
  if (!EVENT_ALIAS_PATTERN.test(eventAlias)) {
    throw new Error(
      `Event space rule: alias "${eventAlias}" must match ^[a-z_][a-z0-9_]*$`,
    );
  }
  if (!EVENT_ALIAS_PATTERN.test(viewerParameter.toLowerCase())) {
    throw new Error(
      `Event space rule: viewer parameter "${viewerParameter}" must be a plain parameter name`,
    );
  }
  const communityColumn = columnSql(eventAlias, 'community_id');
  const spaceMember = `"${eventAlias}_space_member"`;
  const admittedArms = [
    `EXISTS (SELECT 1 FROM "community_members" ${spaceMember} WHERE ${spaceMember}."community_id" = ${communityColumn} AND ${spaceMember}."user_id" = :${viewerParameter} AND ${ownRosterRowCountsSql(communityColumn, viewerParameter)})`,
    parentStaffOfSpaceSql(communityColumn, viewerParameter),
  ];
  if (organizerPasses !== 'nobody') {
    admittedArms.push(
      `${columnSql(eventAlias, 'host_id')} = :${viewerParameter}`,
    );
  }
  if (organizerPasses === 'hostOrCohost') {
    const spaceCohost = `"${eventAlias}_space_cohost"`;
    admittedArms.push(
      `EXISTS (SELECT 1 FROM "event_cohosts" ${spaceCohost} WHERE ${spaceCohost}."event_id" = ${columnSql(eventAlias, 'id')} AND ${spaceCohost}."user_id" = :${viewerParameter})`,
    );
  }
  return spaceSql(
    eventAlias,
    admittedArms.map((admittedArm) => ` OR ${admittedArm}`).join(''),
  );
}

/**
 * The space rule's `excludedForEveryone` form on its own, in SQL: an event
 * hosted by a space (a community with a `parent_id`) never stays, and an
 * event outside every space always does. For a read with no viewer to test,
 * such as a signed-out one, and for any raw query that needs the same clause
 * `eventReadSql` renders for a surface whose `spaces` is `excludedForEveryone`.
 */
export function outsideEverySpaceSql(eventAlias: string): string {
  if (!EVENT_ALIAS_PATTERN.test(eventAlias)) {
    throw new Error(
      `Event space rule: alias "${eventAlias}" must match ^[a-z_][a-z0-9_]*$`,
    );
  }
  return spaceSql(eventAlias, '');
}

/**
 * Browse discovery: `public`/`members`
 * for everyone, `network` to the viewer's connections, `community` to the
 * communities the viewer stands in (lead or accepted guest), and every
 * gathering a space hosts only to viewers who stand in that space. An arm
 * whose id set is empty is left out.
 */
function discoverableSql(
  eventAlias: string,
  viewerSets: EventReadViewerSets,
): EventReadPredicate {
  const parameters: Record<string, unknown> = {};
  const arms = [
    tiersSql(eventAlias, [EventVisibility.Public, EventVisibility.Members]),
  ];
  const visibilityColumn = columnSql(eventAlias, 'visibility');
  const communityColumn = columnSql(eventAlias, 'community_id');
  if (viewerSets.connectionIds.length > 0) {
    const networkTier = eventReadParameterName(eventAlias, 'networkTier');
    const connectionIds = eventReadParameterName(eventAlias, 'connectionIds');
    arms.push(
      `(${visibilityColumn} = :${networkTier} AND ${columnSql(eventAlias, 'host_id')} IN (:...${connectionIds}))`,
    );
    parameters[networkTier] = EventVisibility.Network;
    parameters[connectionIds] = [...viewerSets.connectionIds];
  }
  const communityIds = eventReadParameterName(eventAlias, 'communityIds');
  const hasCommunityIds = viewerSets.communityIds.length > 0;
  if (hasCommunityIds) {
    const communityTier = eventReadParameterName(eventAlias, 'communityTier');
    const guestAlias = `${eventAlias}_scope_guest`;
    arms.push(
      `(${visibilityColumn} = :${communityTier} AND (${communityColumn} IN (:...${communityIds}) OR ${acceptedGuestExistsSql(
        columnSql(eventAlias, 'id'),
        guestAlias,
        `"${guestAlias}"."community_id" IN (:...${communityIds})`,
      )}))`,
    );
    parameters[communityTier] = EventVisibility.Community;
    parameters[communityIds] = [...viewerSets.communityIds];
  }
  const spaceAdmitted = hasCommunityIds
    ? ` OR ${communityColumn} IN (:...${communityIds})`
    : '';
  return {
    clauses: [
      `((${arms.join(' OR ')}) AND ${spaceSql(eventAlias, spaceAdmitted)})`,
    ],
    parameters,
  };
}

/**
 * Compiles a surface's SQL-placed facts under `eventAlias`, in the order
 * status, audience, takedown, spaces, hidden communities. Blocks are left to
 * `BlockFilterService.excludeBlocked`, which binds its own parameter.
 * `viewerSets` is required by `discoverable` and `hiddenCommunities` rows and
 * ignored by the rest; hidden communities add nothing when the viewer hid
 * none. `viewerId` is required by a row whose `spaces` is an
 * `EventSpaceRule`, bound as `eventRead_<alias>_viewerId`. The rule itself
 * lives in `EVENT_READ_SURFACES`.
 */
export function compileEventReadPredicate(
  surface: EventReadSurface,
  eventAlias: string,
  viewerSets: EventReadViewerSets | null,
  viewerId: string | null = null,
): EventReadPredicate {
  assertEventReadAlias(surface, eventAlias);
  const spec: EventReadSurfaceSpec = EVENT_READ_SURFACES[surface];
  const needsViewerSets =
    spec.audience.form === 'discoverable' || spec.hiddenCommunities;
  if (needsViewerSets && viewerSets === null) {
    throw new Error(
      `Event read surface "${surface}": needs the viewer's id sets, open it through EventReadScopeService`,
    );
  }
  const spaceRule = typeof spec.spaces === 'object' ? spec.spaces : null;
  if (spaceRule !== null && (viewerId === null || viewerId === '')) {
    throw new Error(
      `Event read surface "${surface}": the space rule needs the viewer id, open it through EventReadScopeService`,
    );
  }
  const clauses: string[] = [];
  const parameters: Record<string, unknown> = {};
  if (spec.status.rule === 'published' && spec.status.at === 'sql') {
    clauses.push(
      `${columnSql(eventAlias, 'status')} = ${sqlLiteral(EventStatus.Published)}`,
    );
  }
  if (spec.audience.form === 'tiers') {
    clauses.push(tiersSql(eventAlias, spec.audience.tiers));
  } else if (spec.audience.form === 'discoverable' && viewerSets !== null) {
    const discoverable = discoverableSql(eventAlias, viewerSets);
    clauses.push(...discoverable.clauses);
    Object.assign(parameters, discoverable.parameters);
  }
  if (spec.takedown !== false && spec.takedown.at === 'sql') {
    clauses.push(takedownSql(eventAlias));
  }
  if (spec.spaces === 'excludedForEveryone') {
    clauses.push(spaceSql(eventAlias, ''));
  } else if (spaceRule !== null && viewerId !== null) {
    const viewerParameter = eventReadParameterName(eventAlias, 'viewerId');
    clauses.push(
      effectiveRoleSpaceSql(
        eventAlias,
        viewerParameter,
        spaceRule.organizerPasses,
      ),
    );
    parameters[viewerParameter] = viewerId;
  }
  if (
    spec.hiddenCommunities &&
    viewerSets !== null &&
    viewerSets.hiddenCommunityIds.length > 0
  ) {
    const hiddenCommunityIds = eventReadParameterName(
      eventAlias,
      'hiddenCommunityIds',
    );
    clauses.push(keepUnlessEveryHostHiddenSql(eventAlias, hiddenCommunityIds));
    parameters[hiddenCommunityIds] = [...viewerSets.hiddenCommunityIds];
  }
  return { clauses, parameters };
}

/** Joins compiled fragments with ` AND ` inside one pair of parentheses; `TRUE` when there are none. */
export function renderEventReadClauses(clauses: readonly string[]): string {
  return clauses.length > 0 ? `(${clauses.join(' AND ')})` : 'TRUE';
}

/**
 * Viewer-free SQL with inlined enum literals, for raw SQL strings and for
 * TypeORM `andWhere`. Hides what the surface's row in `EVENT_READ_SURFACES`
 * places in SQL (status, tiers, takedown, spaces); change a rule there.
 */
export function eventReadSql(surface: SqlSurface, eventAlias: string): string {
  return renderEventReadClauses(
    compileEventReadPredicate(surface, eventAlias, null).clauses,
  );
}

/**
 * Viewer-free find options: `{ status, visibility }` (a single tier is an
 * equality, several are `In([...])`); `{}` when the surface has neither.
 * Hides what the surface's row in `EVENT_READ_SURFACES` states; change a rule
 * there. Find options carry status and tiers alone, so a row placing a
 * takedown, a block, hidden communities or a space rule on this engine throws
 * a plain Error naming the surface; give that row the `sql` or `scope` engine.
 */
export function eventReadFindWhere(
  surface: FindOptionsSurface,
): FindOptionsWhere<Event> {
  const spec: EventReadSurfaceSpec = EVENT_READ_SURFACES[surface];
  if (
    spec.takedown !== false ||
    spec.blocks !== false ||
    spec.hiddenCommunities ||
    spec.spaces !== 'ignored'
  ) {
    throw new Error(
      `Event read surface "${surface}": find options render status and tiers only, move the row to the sql or scope engine`,
    );
  }
  const where: FindOptionsWhere<Event> = {};
  if (spec.status.rule === 'published' && spec.status.at === 'sql') {
    where.status = EventStatus.Published;
  }
  if (spec.audience.form === 'tiers') {
    const tiers = spec.audience.tiers;
    where.visibility = tiers.length === 1 ? tiers[0] : In([...tiers]);
  }
  return where;
}
