import { ReportSubjectType } from '../reports/entities/report.entity';
import { EventStatus, EventVisibility } from './entities/event.entity';
import {
  EVENT_MODERATION_SUBJECT_TYPE,
  EVENT_READ_SURFACES,
  compileEventReadPredicate,
  effectiveRoleSpaceSql,
  eventReadFindWhere,
  eventReadSql,
  outsideEverySpaceSql,
} from './event-read-surfaces';
import type {
  EventReadSurfaceSpec,
  EventSpaceRule,
} from './event-read-surfaces';

/*
 * Pins the event read record and its two pure renderers at their interface.
 * The expected values are the contract table (S1, final values); the golden
 * SQL strings are the contract's fragment shapes, written out by hand so a
 * change to any one of them shows up as a diff here.
 */

type SqlSurface = Parameters<typeof eventReadSql>[0];
type FindOptionsSurface = Parameters<typeof eventReadFindWhere>[0];

const PUBLISHED_SQL = { rule: 'published', at: 'sql' } as const;
const ANY_STATUS = { rule: 'any' } as const;
const UNSCOPED = { form: 'unscoped' } as const;
const DISCOVERABLE = { form: 'discoverable' } as const;
const FULL_GATE = { form: 'fullGate' } as const;
const AT_SQL = { at: 'sql' } as const;
const AT_SITE = { at: 'site' } as const;
/** F5: the space rule on its own, organizers keeping their events. */
const SPACE_RULE_ORGANIZERS_PASS: EventSpaceRule = {
  rule: 'effectiveRole',
  at: 'sql',
  organizerPasses: 'hostOrCohost',
};

function tiers(
  ...visibilities: EventVisibility[]
): EventReadSurfaceSpec['audience'] {
  return { form: 'tiers', tiers: visibilities };
}

/** The contract table, one row per surface, every column. */
const EXPECTED_SURFACES: Record<string, EventReadSurfaceSpec> = {
  hostingList: {
    engine: 'findOptions',
    viewer: 'none',
    status: ANY_STATUS,
    audience: UNSCOPED,
    takedown: false,
    blocks: false,
    hiddenCommunities: false,
    spaces: 'ignored',
  },
  // F4: takedowns in SQL. F5: the space rule in SQL, organizers passing.
  attendingList: {
    engine: 'scope',
    viewer: 'member',
    status: ANY_STATUS,
    audience: UNSCOPED,
    takedown: AT_SQL,
    blocks: AT_SQL,
    hiddenCommunities: false,
    spaces: SPACE_RULE_ORGANIZERS_PASS,
  },
  // F4, F5: as `attendingList`.
  pastList: {
    engine: 'scope',
    viewer: 'member',
    status: ANY_STATUS,
    audience: UNSCOPED,
    takedown: AT_SQL,
    blocks: AT_SQL,
    hiddenCommunities: false,
    spaces: SPACE_RULE_ORGANIZERS_PASS,
  },
  // F3: takedowns in SQL and drafts on the rows, organizers passing, as the
  // detail gate answers them. F5: the space rule inside the full gate.
  savedList: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'notDraft', at: 'row', organizerPasses: 'hostOrCohost' },
    audience: FULL_GATE,
    takedown: AT_SQL,
    blocks: AT_SQL,
    hiddenCommunities: false,
    spaces: 'insideFullGate',
  },
  browseUpcoming: {
    engine: 'scope',
    viewer: 'member',
    status: PUBLISHED_SQL,
    audience: DISCOVERABLE,
    takedown: AT_SQL,
    blocks: AT_SQL,
    hiddenCommunities: true,
    spaces: 'insideDiscoverable',
  },
  browseUpcomingShowingHidden: {
    engine: 'scope',
    viewer: 'member',
    status: PUBLISHED_SQL,
    audience: DISCOVERABLE,
    takedown: AT_SQL,
    blocks: AT_SQL,
    hiddenCommunities: false,
    spaces: 'insideDiscoverable',
  },
  globalSearch: {
    engine: 'scope',
    viewer: 'member',
    status: PUBLISHED_SQL,
    audience: DISCOVERABLE,
    takedown: AT_SQL,
    blocks: AT_SQL,
    hiddenCommunities: false,
    spaces: 'insideDiscoverable',
  },
  // F5: the space rule inside the full gate.
  communityLane: {
    engine: 'scope',
    viewer: 'member',
    status: PUBLISHED_SQL,
    audience: FULL_GATE,
    takedown: AT_SQL,
    blocks: AT_SQL,
    hiddenCommunities: false,
    spaces: 'insideFullGate',
  },
  profileVisitor: {
    engine: 'scope',
    viewer: 'member',
    status: PUBLISHED_SQL,
    audience: DISCOVERABLE,
    takedown: AT_SQL,
    blocks: AT_SQL,
    hiddenCommunities: false,
    spaces: 'insideDiscoverable',
  },
  profileOwner: {
    engine: 'scope',
    viewer: 'member',
    status: PUBLISHED_SQL,
    audience: tiers(
      EventVisibility.Public,
      EventVisibility.Members,
      EventVisibility.Network,
      EventVisibility.Community,
    ),
    takedown: AT_SQL,
    blocks: AT_SQL,
    hiddenCommunities: false,
    spaces: 'ignored',
  },
  eventDetail: {
    engine: 'scope',
    viewer: 'member',
    status: { rule: 'notDraft', at: 'row', organizerPasses: 'hostOrCohost' },
    audience: FULL_GATE,
    takedown: { at: 'row', organizerPasses: 'hostOrCohost' },
    blocks: { at: 'row', organizerPasses: 'hostOrCohost' },
    hiddenCommunities: false,
    // F5: the space rule inside the full gate.
    spaces: 'insideFullGate',
  },
  // F6: co-hosts keep their own taken-down events, as the detail gate admits
  // them. F5: the space rule in SQL, organizers passing.
  calendarFeed: {
    engine: 'scope',
    viewer: 'member',
    status: PUBLISHED_SQL,
    audience: UNSCOPED,
    takedown: { at: 'row', organizerPasses: 'hostOrCohost' },
    blocks: false,
    hiddenCommunities: false,
    spaces: SPACE_RULE_ORGANIZERS_PASS,
  },
  // F46: the space rule per recipient at the site (the audience gate's
  // batched `candidatesInsideHostingSpaces`).
  reminderFanOut: {
    engine: 'scope',
    viewer: 'none',
    status: PUBLISHED_SQL,
    audience: UNSCOPED,
    takedown: { at: 'row', organizerPasses: 'nobody' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'site',
  },
  lineupInvite: {
    engine: 'scope',
    viewer: 'none',
    status: ANY_STATUS,
    audience: UNSCOPED,
    takedown: { at: 'row', organizerPasses: 'nobody' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'ignored',
  },
  batchTemplate: {
    engine: 'scope',
    viewer: 'none',
    status: { rule: 'notCancelled', at: 'site' },
    audience: UNSCOPED,
    takedown: { at: 'row', organizerPasses: 'nobody' },
    blocks: false,
    hiddenCommunities: false,
    spaces: 'ignored',
  },
  // F47: the homepage is read signed out, so no space's event.
  landingFeature: {
    engine: 'sql',
    viewer: 'none',
    status: PUBLISHED_SQL,
    audience: tiers(EventVisibility.Public),
    takedown: AT_SQL,
    blocks: false,
    hiddenCommunities: false,
    spaces: 'excludedForEveryone',
  },
  // F5: the space rule at the site, which binds the viewer.
  communityPublicList: {
    engine: 'sql',
    viewer: 'none',
    status: PUBLISHED_SQL,
    audience: tiers(EventVisibility.Public, EventVisibility.Members),
    takedown: AT_SQL,
    blocks: false,
    hiddenCommunities: false,
    spaces: 'site',
  },
  // F2: rendered in SQL with the takedown arm. F5: outsiders read the card,
  // so a space's event never names itself there.
  communityCardNext: {
    engine: 'sql',
    viewer: 'none',
    status: PUBLISHED_SQL,
    audience: tiers(EventVisibility.Public),
    takedown: AT_SQL,
    blocks: false,
    hiddenCommunities: false,
    spaces: 'excludedForEveryone',
  },
  // F1: opened for the venue owner, takedowns and blocks in-query. User
  // decision 2026-12-03: the space rule in SQL, organizers passing.
  venueOwnerInbox: {
    engine: 'scope',
    viewer: 'member',
    status: PUBLISHED_SQL,
    audience: tiers(EventVisibility.Public, EventVisibility.Members),
    takedown: AT_SQL,
    blocks: AT_SQL,
    hiddenCommunities: false,
    spaces: SPACE_RULE_ORGANIZERS_PASS,
  },
  // F60: the venue owner's bell, the inbox row with blocks off (user
  // decision 2026-12-04: the warning reaches the owner across a block).
  venueOwnerBell: {
    engine: 'scope',
    viewer: 'member',
    status: PUBLISHED_SQL,
    audience: tiers(EventVisibility.Public, EventVisibility.Members),
    takedown: AT_SQL,
    blocks: false,
    hiddenCommunities: false,
    spaces: SPACE_RULE_ORGANIZERS_PASS,
  },
  feedGeneral: {
    engine: 'sql',
    viewer: 'none',
    status: PUBLISHED_SQL,
    audience: tiers(EventVisibility.Public, EventVisibility.Members),
    takedown: AT_SQL,
    blocks: AT_SITE,
    hiddenCommunities: false,
    spaces: 'site',
  },
  feedCommunities: {
    engine: 'sql',
    viewer: 'none',
    status: PUBLISHED_SQL,
    audience: tiers(
      EventVisibility.Public,
      EventVisibility.Members,
      EventVisibility.Community,
    ),
    takedown: AT_SQL,
    blocks: AT_SITE,
    hiddenCommunities: false,
    spaces: 'site',
  },
  studioOpenBrowsable: {
    engine: 'sql',
    viewer: 'none',
    status: PUBLISHED_SQL,
    audience: tiers(EventVisibility.Public, EventVisibility.Members),
    takedown: AT_SQL,
    blocks: false,
    hiddenCommunities: false,
    spaces: 'excludedForEveryone',
  },
  vjListed: {
    engine: 'sql',
    viewer: 'none',
    status: PUBLISHED_SQL,
    audience: tiers(EventVisibility.Public, EventVisibility.Members),
    takedown: false,
    blocks: false,
    hiddenCommunities: false,
    spaces: 'ignored',
  },
  vjMemberClear: {
    engine: 'sql',
    viewer: 'none',
    status: ANY_STATUS,
    audience: UNSCOPED,
    takedown: AT_SQL,
    blocks: false,
    hiddenCommunities: false,
    spaces: 'excludedForEveryone',
  },
};

const EXPECTED_SURFACE_NAMES = Object.keys(EXPECTED_SURFACES);

const SQL_SURFACES: readonly SqlSurface[] = [
  'landingFeature',
  'communityPublicList',
  'communityCardNext',
  'feedGeneral',
  'feedCommunities',
  'studioOpenBrowsable',
  'vjListed',
  'vjMemberClear',
];

const FIND_OPTIONS_SURFACES: readonly FindOptionsSurface[] = ['hostingList'];

// ---- golden fragments under alias `event`, exactly the contract's shapes ----

const STATUS_PUBLISHED = `"event"."status" = 'published'`;
const TIERS_PUBLIC = `"event"."visibility" IN ('public')`;
const TIERS_PUBLIC_MEMBERS = `"event"."visibility" IN ('public', 'members')`;
const TIERS_PUBLIC_MEMBERS_COMMUNITY = `"event"."visibility" IN ('public', 'members', 'community')`;
const TAKEDOWN_EXISTS = `EXISTS (SELECT 1 FROM "content_moderation" "event_moderation" WHERE "event_moderation"."subject_type" = 'event' AND "event_moderation"."subject_id" = "event"."id"::text AND ("event_moderation"."hidden_at" IS NOT NULL OR "event_moderation"."removed_at" IS NOT NULL))`;
const NOT_TAKEN_DOWN = `NOT ${TAKEDOWN_EXISTS}`;
const SPACE_EXISTS = `EXISTS (SELECT 1 FROM "communities" "event_space" WHERE "event_space"."id" = "event"."community_id" AND "event_space"."parent_id" IS NOT NULL)`;
const OUTSIDE_EVERY_SPACE = `("event"."community_id" IS NULL OR NOT ${SPACE_EXISTS})`;

function joinedFacts(...fragments: string[]): string {
  return `(${fragments.join(' AND ')})`;
}

const GOLDEN_SQL_FOR_EVENT_ALIAS: Record<SqlSurface, string> = {
  landingFeature: joinedFacts(
    STATUS_PUBLISHED,
    TIERS_PUBLIC,
    NOT_TAKEN_DOWN,
    OUTSIDE_EVERY_SPACE,
  ),
  communityPublicList: joinedFacts(
    STATUS_PUBLISHED,
    TIERS_PUBLIC_MEMBERS,
    NOT_TAKEN_DOWN,
  ),
  communityCardNext: joinedFacts(
    STATUS_PUBLISHED,
    TIERS_PUBLIC,
    NOT_TAKEN_DOWN,
    OUTSIDE_EVERY_SPACE,
  ),
  feedGeneral: joinedFacts(
    STATUS_PUBLISHED,
    TIERS_PUBLIC_MEMBERS,
    NOT_TAKEN_DOWN,
  ),
  feedCommunities: joinedFacts(
    STATUS_PUBLISHED,
    TIERS_PUBLIC_MEMBERS_COMMUNITY,
    NOT_TAKEN_DOWN,
  ),
  studioOpenBrowsable: joinedFacts(
    STATUS_PUBLISHED,
    TIERS_PUBLIC_MEMBERS,
    NOT_TAKEN_DOWN,
    OUTSIDE_EVERY_SPACE,
  ),
  vjListed: joinedFacts(STATUS_PUBLISHED, TIERS_PUBLIC_MEMBERS),
  vjMemberClear: joinedFacts(NOT_TAKEN_DOWN, OUTSIDE_EVERY_SPACE),
};

/** Lifting the alias is a pure rename: the alias itself and every
 *  subquery alias derived from it (`<alias>_moderation`, `<alias>_space`). */
function withAlias(sqlForEventAlias: string, eventAlias: string): string {
  return sqlForEventAlias
    .replaceAll('"event"', `"${eventAlias}"`)
    .replaceAll('"event_', `"${eventAlias}_`);
}

/** Collapses whitespace, and the whitespace just inside parentheses, so a
 *  multi-line template compares with a one-line render. */
function normalizedSql(sql: string): string {
  return sql
    .replace(/\s+/g, ' ')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .trim();
}

/**
 * Today's `VJ_MEMBER_WITHHELD_EVENT_IDS_SQL` condition (after its id test),
 * copied from `src/vj/vj-event-link.service.ts` at the S1 start commit: the
 * event ids a member's listings leave out. `vjMemberClear` is its negation.
 */
const TODAY_VJ_WITHHELD_CONDITION = `(EXISTS (SELECT 1 FROM "content_moderation" "moderation" WHERE "moderation"."subject_type" = 'event' AND "moderation"."subject_id" = "event"."id"::text AND ("moderation"."hidden_at" IS NOT NULL OR "moderation"."removed_at" IS NOT NULL)) OR EXISTS (SELECT 1 FROM "communities" "host_community" WHERE "host_community"."id" = "event"."community_id" AND "host_community"."parent_id" IS NOT NULL))`;

describe('EVENT_READ_SURFACES', () => {
  it('holds exactly the 25 contract surfaces', () => {
    expect(EXPECTED_SURFACE_NAMES).toHaveLength(25);
    expect(Object.keys(EVENT_READ_SURFACES).sort()).toEqual(
      [...EXPECTED_SURFACE_NAMES].sort(),
    );
  });

  it.each(EXPECTED_SURFACE_NAMES)(
    'pins every column of %s to the contract table',
    (surfaceName) => {
      const recordedSpec: unknown = (
        EVENT_READ_SURFACES as Record<string, EventReadSurfaceSpec>
      )[surfaceName];
      expect(recordedSpec).toStrictEqual(EXPECTED_SURFACES[surfaceName]);
    },
  );

  it('lists every sql engine surface and every find options surface this spec renders', () => {
    const recordedSpecs = EVENT_READ_SURFACES as Record<
      string,
      EventReadSurfaceSpec
    >;
    const sqlSurfaceNames = EXPECTED_SURFACE_NAMES.filter(
      (surfaceName) => recordedSpecs[surfaceName]?.engine === 'sql',
    );
    const findOptionsSurfaceNames = EXPECTED_SURFACE_NAMES.filter(
      (surfaceName) => recordedSpecs[surfaceName]?.engine === 'findOptions',
    );
    expect([...sqlSurfaceNames].sort()).toEqual([...SQL_SURFACES].sort());
    expect([...findOptionsSurfaceNames].sort()).toEqual(
      [...FIND_OPTIONS_SURFACES].sort(),
    );
  });

  // F60 (user decision 2026-12-04): the bell follows every inbox rule but
  // blocks, so the warning reaches the owner across a block.
  it('keeps venueOwnerBell equal to venueOwnerInbox with blocks off', () => {
    expect(EVENT_READ_SURFACES.venueOwnerBell).toStrictEqual({
      ...EVENT_READ_SURFACES.venueOwnerInbox,
      blocks: false,
    });
  });
});

describe('eventReadSql', () => {
  it.each(SQL_SURFACES)(
    'renders the golden text for %s under alias event',
    (surface) => {
      expect(eventReadSql(surface, 'event')).toBe(
        GOLDEN_SQL_FOR_EVENT_ALIAS[surface],
      );
    },
  );

  it.each(SQL_SURFACES)(
    'renders the golden text for %s under alias gathering',
    (surface) => {
      expect(eventReadSql(surface, 'gathering')).toBe(
        withAlias(GOLDEN_SQL_FOR_EVENT_ALIAS[surface], 'gathering'),
      );
    },
  );

  it('spells the landing feature under alias gathering exactly', () => {
    expect(eventReadSql('landingFeature', 'gathering')).toBe(
      `("gathering"."status" = 'published' AND "gathering"."visibility" IN ('public') AND NOT EXISTS (SELECT 1 FROM "content_moderation" "gathering_moderation" WHERE "gathering_moderation"."subject_type" = 'event' AND "gathering_moderation"."subject_id" = "gathering"."id"::text AND ("gathering_moderation"."hidden_at" IS NOT NULL OR "gathering_moderation"."removed_at" IS NOT NULL)) AND ("gathering"."community_id" IS NULL OR NOT EXISTS (SELECT 1 FROM "communities" "gathering_space" WHERE "gathering_space"."id" = "gathering"."community_id" AND "gathering_space"."parent_id" IS NOT NULL)))`,
    );
  });

  it.each(SQL_SURFACES)(
    'inlines every literal for %s and binds no parameter',
    (surface) => {
      const renderedSql = eventReadSql(surface, 'event');
      // `::text` is a cast; a named TypeORM parameter is one colon then a name.
      expect(renderedSql).not.toMatch(/(^|[^:]):[A-Za-z_]/);
      expect(renderedSql).not.toMatch(/\$\d/);
    },
  );

  describe('vjMemberClear against VJ_MEMBER_WITHHELD_EVENT_IDS_SQL', () => {
    it('uses the same two subqueries as today, under its own aliases', () => {
      const todayConditionWithLiftedAliases =
        TODAY_VJ_WITHHELD_CONDITION.replaceAll(
          '"moderation"',
          '"event_moderation"',
        ).replaceAll('"host_community"', '"event_space"');
      expect(todayConditionWithLiftedAliases).toBe(
        `(${TAKEDOWN_EXISTS} OR ${SPACE_EXISTS})`,
      );
      expect(eventReadSql('vjMemberClear', 'event')).toBe(
        `(NOT ${TAKEDOWN_EXISTS} AND ("event"."community_id" IS NULL OR NOT ${SPACE_EXISTS}))`,
      );
    });

    it('negated, withholds exactly the rows today withholds', () => {
      // NOT (NOT takedown AND (no community OR NOT space)) is
      // takedown OR (has community AND space). The space subquery matches
      // only through a set `community_id`, so a matching space implies a
      // community, and the negation reads as today's (takedown OR space).
      const isClearByRecord = (
        isTakenDown: boolean,
        isInSpace: boolean,
        hasNoCommunity: boolean,
      ): boolean => !isTakenDown && (hasNoCommunity || !isInSpace);
      const isWithheldToday = (isTakenDown: boolean, isInSpace: boolean) =>
        isTakenDown || isInSpace;
      for (const isTakenDown of [false, true]) {
        for (const isInSpace of [false, true]) {
          for (const hasNoCommunity of [false, true]) {
            if (isInSpace && hasNoCommunity) continue;
            expect(
              !isClearByRecord(isTakenDown, isInSpace, hasNoCommunity),
            ).toBe(isWithheldToday(isTakenDown, isInSpace));
          }
        }
      }
    });
  });
});

describe('eventReadFindWhere', () => {
  it('answers no condition for hostingList', () => {
    expect(eventReadFindWhere('hostingList')).toEqual({});
  });

  // F2 moved `communityCardNext` to the sql engine: find options could not
  // carry its takedown arm, so the card named a taken-down event.
  it('renders communityCardNext through eventReadSql, its single tier and the takedown arm included', () => {
    const renderedSql = eventReadSql('communityCardNext', 'event');
    expect(renderedSql).toContain(TIERS_PUBLIC);
    expect(renderedSql).toContain(STATUS_PUBLISHED);
    expect(renderedSql).toContain(NOT_TAKEN_DOWN);
  });

  // F1 moved `venueOwnerInbox` to the scope engine: find options carried
  // neither its takedown nor its blocks. User decision 2026-12-03: the space
  // rule follows, bound to the owner.
  it('renders venueOwnerInbox several tiers as one IN list with the takedown arm and the space rule', () => {
    const predicate = compileEventReadPredicate(
      'venueOwnerInbox',
      'event',
      null,
      'owner-1',
    );
    expect(predicate.clauses).toEqual([
      STATUS_PUBLISHED,
      TIERS_PUBLIC_MEMBERS,
      NOT_TAKEN_DOWN,
      effectiveRoleSpaceSql(
        'event',
        'eventRead_event_viewerId',
        'hostOrCohost',
      ),
    ]);
    expect(predicate.parameters).toEqual({
      eventRead_event_viewerId: 'owner-1',
    });
  });

  it('refuses a row whose facts find options cannot carry', () => {
    const surfaceWithTakedown =
      'communityCardNext' as unknown as FindOptionsSurface;
    expect(() => eventReadFindWhere(surfaceWithTakedown)).toThrow(
      'Event read surface "communityCardNext": find options render status and tiers only',
    );
  });
});

// F5 (user decision 2026-12-03, "effective role everywhere"): one space rule.
describe('effectiveRoleSpaceSql', () => {
  const SPACE_MEMBER_ARM = `EXISTS (SELECT 1 FROM "community_members" "event_space_member" WHERE "event_space_member"."community_id" = "event"."community_id" AND "event_space_member"."user_id" = :viewer AND EXISTS (`;
  const HOST_ARM = `"event"."host_id" = :viewer`;
  const COHOST_ARM = `EXISTS (SELECT 1 FROM "event_cohosts" "event_space_cohost" WHERE "event_space_cohost"."event_id" = "event"."id" AND "event_space_cohost"."user_id" = :viewer)`;

  it('keeps an event outside every space, then admits a space roster row or parent staff', () => {
    const renderedSql = normalizedSql(
      effectiveRoleSpaceSql('event', 'viewer', 'nobody'),
    );
    expect(
      renderedSql.startsWith(
        `("event"."community_id" IS NULL OR NOT ${SPACE_EXISTS} OR ${SPACE_MEMBER_ARM}`,
      ),
    ).toBe(true);
    // The space row counts only while a parent roster row stands.
    expect(renderedSql).toContain(`"own_pm"."user_id" = :viewer`);
    // Parent owner, co-owner or mod reach every space with no space row.
    expect(renderedSql).toContain(`"staff_pm"."user_id" = :viewer`);
    expect(renderedSql).toContain(
      `"staff_pm"."role" IN ('owner', 'co_owner', 'mod')`,
    );
    expect(renderedSql).not.toContain(HOST_ARM);
    expect(renderedSql).not.toContain('event_cohosts');
  });

  it('adds the host arm for host and the co-host arm for hostOrCohost', () => {
    const hostSql = effectiveRoleSpaceSql('event', 'viewer', 'host');
    expect(hostSql).toContain(`OR ${HOST_ARM}`);
    expect(hostSql).not.toContain('event_cohosts');
    const organizerSql = effectiveRoleSpaceSql(
      'event',
      'viewer',
      'hostOrCohost',
    );
    expect(organizerSql.endsWith(`OR ${HOST_ARM} OR ${COHOST_ARM})`)).toBe(
      true,
    );
  });

  it('refuses an alias outside the safe pattern', () => {
    expect(() =>
      effectiveRoleSpaceSql('event"; drop', 'viewer', 'nobody'),
    ).toThrow('must match');
  });

  it('binds the viewer once per surface whose spaces is the rule on its own', () => {
    for (const surface of [
      'attendingList',
      'pastList',
      'calendarFeed',
      'venueOwnerInbox',
      'venueOwnerBell',
    ] as const) {
      const predicate = compileEventReadPredicate(
        surface,
        'e',
        null,
        'viewer-1',
      );
      expect(predicate.parameters).toEqual({
        eventRead_e_viewerId: 'viewer-1',
      });
      expect(predicate.clauses).toContain(
        effectiveRoleSpaceSql('e', 'eventRead_e_viewerId', 'hostOrCohost'),
      );
    }
  });

  it('throws for the rule on its own without a viewer id', () => {
    expect(() => compileEventReadPredicate('attendingList', 'e', null)).toThrow(
      'Event read surface "attendingList": the space rule needs the viewer id',
    );
  });

  it('places the takedown before the space rule on attendingList (F4)', () => {
    const predicate = compileEventReadPredicate(
      'attendingList',
      'event',
      null,
      'viewer-1',
    );
    expect(predicate.clauses).toEqual([
      NOT_TAKEN_DOWN,
      effectiveRoleSpaceSql(
        'event',
        'eventRead_event_viewerId',
        'hostOrCohost',
      ),
    ]);
  });

  it('renders savedList takedown in SQL and leaves drafts and spaces to the rows (F3)', () => {
    expect(
      compileEventReadPredicate('savedList', 'e', null, 'viewer-1'),
    ).toEqual({
      clauses: [withAlias(NOT_TAKEN_DOWN, 'e')],
      parameters: {},
    });
  });
});

describe('outsideEverySpaceSql', () => {
  it('renders the excludedForEveryone clause eventReadSql places for a surface', () => {
    expect(outsideEverySpaceSql('event')).toBe(OUTSIDE_EVERY_SPACE);
    expect(eventReadSql('studioOpenBrowsable', 'event')).toContain(
      outsideEverySpaceSql('event'),
    );
    expect(outsideEverySpaceSql('gathering')).toBe(
      withAlias(OUTSIDE_EVERY_SPACE, 'gathering'),
    );
  });

  it('binds no parameter', () => {
    expect(outsideEverySpaceSql('event')).not.toMatch(/(^|[^:]):[A-Za-z_]/);
  });

  it('refuses an alias outside the safe pattern', () => {
    expect(() => outsideEverySpaceSql('event"; drop')).toThrow('must match');
  });
});

describe('EVENT_MODERATION_SUBJECT_TYPE', () => {
  it('is the event report subject type', () => {
    expect(EVENT_MODERATION_SUBJECT_TYPE).toBe('event');
    expect(EVENT_MODERATION_SUBJECT_TYPE).toBe(ReportSubjectType.Event);
  });
});

describe('landingFeature agrees with landing gatheringHiddenReason', () => {
  // `gatheringHiddenReason` in `src/landing/landing.service.ts` (module
  // private) hides a gathering that is cancelled, unpublished, outside the
  // public tier or taken down, before its time test. Restated here as data.
  const isAdmittedByLandingRule = (
    status: EventStatus,
    visibility: EventVisibility,
    isTakenDown: boolean,
  ): boolean =>
    status === EventStatus.Published &&
    visibility === EventVisibility.Public &&
    !isTakenDown;

  const isAdmittedByRecord = (
    surfaceSpec: EventReadSurfaceSpec,
    status: EventStatus,
    visibility: EventVisibility,
    isTakenDown: boolean,
  ): boolean => {
    const isStatusAdmitted =
      surfaceSpec.status.rule === 'any' ||
      (surfaceSpec.status.rule === 'published' &&
        status === EventStatus.Published);
    const isAudienceAdmitted =
      surfaceSpec.audience.form === 'tiers' &&
      surfaceSpec.audience.tiers.includes(visibility);
    const isTakedownAdmitted = surfaceSpec.takedown === false || !isTakenDown;
    return isStatusAdmitted && isAudienceAdmitted && isTakedownAdmitted;
  };

  it('states the landing rule facts in the record row', () => {
    const landingSpec: EventReadSurfaceSpec =
      EVENT_READ_SURFACES.landingFeature;
    expect(landingSpec.status).toEqual({ rule: 'published', at: 'sql' });
    expect(landingSpec.audience).toEqual({
      form: 'tiers',
      tiers: [EventVisibility.Public],
    });
    expect(landingSpec.takedown).toEqual({ at: 'sql' });
    // F47: `gatheringHiddenReason` names a space's event `space_event`.
    expect(landingSpec.spaces).toBe('excludedForEveryone');
  });

  it('keeps the landing feature off every space event in SQL (F47)', () => {
    expect(eventReadSql('landingFeature', 'event')).toContain(
      outsideEverySpaceSql('event'),
    );
  });

  it('admits exactly the status, tier and takedown combinations landing admits', () => {
    const landingSpec: EventReadSurfaceSpec =
      EVENT_READ_SURFACES.landingFeature;
    for (const status of Object.values(EventStatus)) {
      for (const visibility of Object.values(EventVisibility)) {
        for (const isTakenDown of [false, true]) {
          expect(
            isAdmittedByRecord(landingSpec, status, visibility, isTakenDown),
          ).toBe(isAdmittedByLandingRule(status, visibility, isTakenDown));
        }
      }
    }
  });
});
