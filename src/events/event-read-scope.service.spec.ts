import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Repository, SelectQueryBuilder } from 'typeorm';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { ConnectionsService } from '../connections/connections.service';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import type { ContentModerationState } from '../content-moderation/content-moderation.service';
import { BlockFilterService } from '../social/block-filter.service';
import { EventCohost } from './entities/event-cohost.entity';
import { Event, EventStatus, EventVisibility } from './entities/event.entity';
import { EventAudienceGateService } from './event-audience-gate.service';
import { EventReadScopeService } from './event-read-scope.service';
import type { EventReadScope } from './event-read-scope.service';
import { effectiveRoleSpaceSql } from './event-read-surfaces';
import type { ScopeSurface } from './event-read-surfaces';
import {
  hiddenCommunityIdsFor,
  keepUnlessEveryHostHiddenSql,
} from './hidden-event-communities.sql';

jest.mock('./hidden-event-communities.sql', () => ({
  ...jest.requireActual<typeof import('./hidden-event-communities.sql')>(
    './hidden-event-communities.sql',
  ),
  hiddenCommunityIdsFor: jest.fn(),
}));

const hiddenCommunityIdsForMock = jest.mocked(hiddenCommunityIdsFor);

/*
 * Pins EventReadScopeService at its interface: which viewer reads `open`
 * makes per surface, what `applyTo` appends to a query builder, what `keep`
 * reads and keeps, and the detail gate `assertViewable`, which mirrors every
 * `assertCanView` case in `events.service.spec.ts`.
 */

const VIEWER_ID = 'viewer-1';
const HOST_ID = 'host-1';
const COHOST_ID = 'cohost-1';
const NOT_FOUND_MESSAGE = 'Event not found';

const VIEWERLESS_SURFACES: readonly ScopeSurface[] = [
  'reminderFanOut',
  'lineupInvite',
  'batchTemplate',
];

const DISCOVERABLE_SURFACES: readonly ScopeSurface[] = [
  'browseUpcoming',
  'browseUpcomingShowingHidden',
  'globalSearch',
  'profileVisitor',
];

const SCOPE_SURFACES: readonly ScopeSurface[] = [
  'attendingList',
  'pastList',
  'savedList',
  ...DISCOVERABLE_SURFACES,
  'communityLane',
  'profileOwner',
  'eventDetail',
  'calendarFeed',
  'venueOwnerInbox',
  'venueOwnerBell',
  ...VIEWERLESS_SURFACES,
];

const SQL_BLOCK_SURFACES: readonly ScopeSurface[] = [
  'attendingList',
  'pastList',
  'savedList',
  ...DISCOVERABLE_SURFACES,
  'communityLane',
  'profileOwner',
  // F1: the venue owner's inbox drops a host blocked either way.
  'venueOwnerInbox',
];

/** Scope surfaces with no row-placed fact: `keep` reads nothing for them. */
const ROW_FREE_SURFACES: readonly ScopeSurface[] = [
  'attendingList',
  'pastList',
  ...DISCOVERABLE_SURFACES,
  'profileOwner',
  'venueOwnerInbox',
  'venueOwnerBell',
];

const STATUS_PUBLISHED_FOR_E = `"e"."status" = 'published'`;
const NOT_TAKEN_DOWN_FOR_E = `NOT EXISTS (SELECT 1 FROM "content_moderation" "e_moderation" WHERE "e_moderation"."subject_type" = 'event' AND "e_moderation"."subject_id" = "e"."id"::text AND ("e_moderation"."hidden_at" IS NOT NULL OR "e_moderation"."removed_at" IS NOT NULL))`;
/** F5: the space rule on its own, organizers passing, bound to the viewer. */
const SPACE_RULE_FOR_E = effectiveRoleSpaceSql(
  'e',
  'eventRead_e_viewerId',
  'hostOrCohost',
);

/** The whole clause `applyTo` appends under alias `e` for surfaces whose
 *  sql facts carry no viewer data; `null` means no `andWhere` at all. */
const VIEWER_FREE_CLAUSES_FOR_E: ReadonlyArray<[ScopeSurface, string | null]> =
  [
    // F3: the saved list drops a taken down event in SQL.
    ['savedList', `(${NOT_TAKEN_DOWN_FOR_E})`],
    ['eventDetail', null],
    ['lineupInvite', null],
    ['batchTemplate', null],
    ['reminderFanOut', `(${STATUS_PUBLISHED_FOR_E})`],
    [
      'communityLane',
      `(${STATUS_PUBLISHED_FOR_E} AND ${NOT_TAKEN_DOWN_FOR_E})`,
    ],
    [
      'profileOwner',
      `(${STATUS_PUBLISHED_FOR_E} AND "e"."visibility" IN ('public', 'members', 'network', 'community') AND ${NOT_TAKEN_DOWN_FOR_E})`,
    ],
  ];

/** The whole clause `applyTo` appends under alias `e` for surfaces whose
 *  space rule binds the viewer (F4 takedowns, F5 the space rule). */
const SPACE_RULE_CLAUSES_FOR_E: ReadonlyArray<[ScopeSurface, string]> = [
  ['attendingList', `(${NOT_TAKEN_DOWN_FOR_E} AND ${SPACE_RULE_FOR_E})`],
  ['pastList', `(${NOT_TAKEN_DOWN_FOR_E} AND ${SPACE_RULE_FOR_E})`],
  ['calendarFeed', `(${STATUS_PUBLISHED_FOR_E} AND ${SPACE_RULE_FOR_E})`],
  // F1: the venue owner's inbox drops a taken down event in SQL. User
  // decision 2026-12-03: and a space's event the owner holds no role in.
  [
    'venueOwnerInbox',
    `(${STATUS_PUBLISHED_FOR_E} AND "e"."visibility" IN ('public', 'members') AND ${NOT_TAKEN_DOWN_FOR_E} AND ${SPACE_RULE_FOR_E})`,
  ],
  // F60: the venue owner's bell reads the inbox clause; its blocks stay off
  // (user decision 2026-12-04), so it is absent from SQL_BLOCK_SURFACES.
  [
    'venueOwnerBell',
    `(${STATUS_PUBLISHED_FOR_E} AND "e"."visibility" IN ('public', 'members') AND ${NOT_TAKEN_DOWN_FOR_E} AND ${SPACE_RULE_FOR_E})`,
  ],
];

const ALLOWED_PARAMETER_NAMES_FOR_E = [
  'eventRead_e_connectionIds',
  'eventRead_e_communityIds',
  'eventRead_e_networkTier',
  'eventRead_e_communityTier',
  'eventRead_e_hiddenCommunityIds',
  'eventRead_e_viewerId',
];

const HIDDEN = { hidden: true, removed: false } as const;
const REMOVED = { hidden: false, removed: true } as const;
const CLEAR = { hidden: false, removed: false } as const;

function viewerFor(surface: ScopeSurface): string | null {
  return VIEWERLESS_SURFACES.includes(surface) ? null : VIEWER_ID;
}

function eventRow(overrides: Partial<Event> = {}): Event {
  return {
    id: 'event-1',
    slug: 'pride-picnic',
    hostId: HOST_ID,
    status: EventStatus.Published,
    visibility: EventVisibility.Public,
    communityId: null,
    ...overrides,
  } as Event;
}

/** One standalone mock per collaborator method the service may call, so a
 *  spec reads them without touching an unbound method. */
interface CollaboratorMocks {
  eventFindOne: jest.MockedFunction<Repository<Event>['findOne']>;
  eventFind: jest.MockedFunction<Repository<Event>['find']>;
  eventManager: Repository<Event>['manager'];
  cohostExists: jest.MockedFunction<Repository<EventCohost>['exists']>;
  cohostFind: jest.MockedFunction<Repository<EventCohost>['find']>;
  allAcceptedConnectionUserIds: jest.MockedFunction<
    ConnectionsService['allAcceptedConnectionUserIds']
  >;
  effectiveCommunityIdsForUser: jest.MockedFunction<
    CommunityMembershipService['effectiveCommunityIdsForUser']
  >;
  excludeBlocked: jest.MockedFunction<BlockFilterService['excludeBlocked']>;
  isBlockedEitherWay: jest.MockedFunction<
    BlockFilterService['isBlockedEitherWay']
  >;
  blockedUserIds: jest.MockedFunction<BlockFilterService['blockedUserIds']>;
  stateFor: jest.MockedFunction<ContentModerationService['stateFor']>;
  statesFor: jest.MockedFunction<ContentModerationService['statesFor']>;
  gateAssertViewable: jest.MockedFunction<
    EventAudienceGateService['assertViewable']
  >;
  filterViewable: jest.MockedFunction<
    EventAudienceGateService['filterViewable']
  >;
}

/** The collaborators the service is built with, each a `jest.Mocked<T>`
 *  whose methods are the standalone mocks above. */
interface Collaborators {
  eventRepository: jest.Mocked<Repository<Event>>;
  cohostRepository: jest.Mocked<Repository<EventCohost>>;
  connectionsService: jest.Mocked<ConnectionsService>;
  membership: jest.Mocked<CommunityMembershipService>;
  blockFilter: jest.Mocked<BlockFilterService>;
  contentModeration: jest.Mocked<ContentModerationService>;
  audienceGate: jest.Mocked<EventAudienceGateService>;
}

function buildMocks(): CollaboratorMocks {
  const mocks: CollaboratorMocks = {
    eventFindOne: jest.fn(),
    eventFind: jest.fn(),
    eventManager: {
      query: jest.fn(),
    } as unknown as Repository<Event>['manager'],
    cohostExists: jest.fn(),
    cohostFind: jest.fn(),
    allAcceptedConnectionUserIds: jest.fn(),
    effectiveCommunityIdsForUser: jest.fn(),
    excludeBlocked: jest.fn(),
    isBlockedEitherWay: jest.fn(),
    blockedUserIds: jest.fn(),
    stateFor: jest.fn(),
    statesFor: jest.fn(),
    gateAssertViewable: jest.fn(),
    filterViewable: jest.fn(),
  };
  mocks.eventFindOne.mockResolvedValue(null);
  mocks.eventFind.mockResolvedValue([]);
  mocks.cohostExists.mockResolvedValue(false);
  mocks.cohostFind.mockResolvedValue([]);
  mocks.allAcceptedConnectionUserIds.mockResolvedValue([]);
  mocks.effectiveCommunityIdsForUser.mockResolvedValue([]);
  mocks.excludeBlocked.mockImplementation((queryBuilder) => queryBuilder);
  mocks.isBlockedEitherWay.mockResolvedValue(false);
  mocks.blockedUserIds.mockResolvedValue(new Set<string>());
  mocks.stateFor.mockResolvedValue(CLEAR);
  mocks.statesFor.mockResolvedValue(new Map<string, ContentModerationState>());
  mocks.gateAssertViewable.mockResolvedValue(undefined);
  mocks.filterViewable.mockImplementation((events) => Promise.resolve(events));
  return mocks;
}

function buildCollaborators(mocks: CollaboratorMocks): Collaborators {
  return {
    eventRepository: {
      findOne: mocks.eventFindOne,
      find: mocks.eventFind,
      manager: mocks.eventManager,
    } as unknown as jest.Mocked<Repository<Event>>,
    cohostRepository: {
      exists: mocks.cohostExists,
      find: mocks.cohostFind,
    } as unknown as jest.Mocked<Repository<EventCohost>>,
    connectionsService: {
      allAcceptedConnectionUserIds: mocks.allAcceptedConnectionUserIds,
    } as unknown as jest.Mocked<ConnectionsService>,
    membership: {
      effectiveCommunityIdsForUser: mocks.effectiveCommunityIdsForUser,
    } as unknown as jest.Mocked<CommunityMembershipService>,
    blockFilter: {
      excludeBlocked: mocks.excludeBlocked,
      isBlockedEitherWay: mocks.isBlockedEitherWay,
      blockedUserIds: mocks.blockedUserIds,
    } as unknown as jest.Mocked<BlockFilterService>,
    contentModeration: {
      stateFor: mocks.stateFor,
      statesFor: mocks.statesFor,
    } as unknown as jest.Mocked<ContentModerationService>,
    audienceGate: {
      assertViewable: mocks.gateAssertViewable,
      filterViewable: mocks.filterViewable,
    } as unknown as jest.Mocked<EventAudienceGateService>,
  };
}

/** Every read a collaborator can make, by name, with its call count. */
function readCounts(mocks: CollaboratorMocks): Record<string, number> {
  return {
    allAcceptedConnectionUserIds:
      mocks.allAcceptedConnectionUserIds.mock.calls.length,
    effectiveCommunityIdsForUser:
      mocks.effectiveCommunityIdsForUser.mock.calls.length,
    hiddenCommunityIdsFor: hiddenCommunityIdsForMock.mock.calls.length,
    eventFindOne: mocks.eventFindOne.mock.calls.length,
    eventFind: mocks.eventFind.mock.calls.length,
    cohostExists: mocks.cohostExists.mock.calls.length,
    cohostFind: mocks.cohostFind.mock.calls.length,
    stateFor: mocks.stateFor.mock.calls.length,
    statesFor: mocks.statesFor.mock.calls.length,
    isBlockedEitherWay: mocks.isBlockedEitherWay.mock.calls.length,
    blockedUserIds: mocks.blockedUserIds.mock.calls.length,
    filterViewable: mocks.filterViewable.mock.calls.length,
    assertViewable: mocks.gateAssertViewable.mock.calls.length,
  };
}

function noReads(): Record<string, number> {
  return {
    allAcceptedConnectionUserIds: 0,
    effectiveCommunityIdsForUser: 0,
    hiddenCommunityIdsFor: 0,
    eventFindOne: 0,
    eventFind: 0,
    cohostExists: 0,
    cohostFind: 0,
    stateFor: 0,
    statesFor: 0,
    isBlockedEitherWay: 0,
    blockedUserIds: 0,
    filterViewable: 0,
    assertViewable: 0,
  };
}

interface AndWhereCall {
  clause: string;
  parameters: Record<string, unknown>;
}

interface FakeQueryBuilder {
  queryBuilder: SelectQueryBuilder<Event>;
  andWhereCalls: AndWhereCall[];
  whereMock: jest.Mock;
  parameters: Record<string, unknown>;
}

/** A query builder that records `andWhere` and keeps its parameters the way
 *  TypeORM does, readable through `getParameters` and `expressionMap`. */
function fakeQueryBuilder(): FakeQueryBuilder {
  const parameters: Record<string, unknown> = {};
  const andWhereCalls: AndWhereCall[] = [];
  const whereMock = jest.fn();
  const fakeMembers: Record<string, unknown> = {
    expressionMap: { parameters },
  };
  fakeMembers.andWhere = jest.fn(
    (clause: string, clauseParameters?: Record<string, unknown>) => {
      andWhereCalls.push({ clause, parameters: { ...clauseParameters } });
      Object.assign(parameters, clauseParameters);
      return fakeMembers;
    },
  );
  fakeMembers.where = whereMock.mockImplementation(() => fakeMembers);
  fakeMembers.setParameter = jest.fn((name: string, value: unknown) => {
    parameters[name] = value;
    return fakeMembers;
  });
  fakeMembers.setParameters = jest.fn(
    (nextParameters: Record<string, unknown>) => {
      Object.assign(parameters, nextParameters);
      return fakeMembers;
    },
  );
  fakeMembers.getParameters = jest.fn(() => ({ ...parameters }));
  const partialQueryBuilder = fakeMembers as unknown as Partial<
    SelectQueryBuilder<Event>
  >;
  return {
    queryBuilder: partialQueryBuilder as SelectQueryBuilder<Event>,
    andWhereCalls,
    whereMock,
    parameters,
  };
}

describe('EventReadScopeService', () => {
  let mocks: CollaboratorMocks;
  let service: EventReadScopeService;

  beforeEach(async () => {
    hiddenCommunityIdsForMock.mockReset();
    hiddenCommunityIdsForMock.mockResolvedValue([]);
    mocks = buildMocks();
    const collaborators = buildCollaborators(mocks);
    const testingModule = await Test.createTestingModule({
      providers: [
        EventReadScopeService,
        {
          provide: getRepositoryToken(Event),
          useValue: collaborators.eventRepository,
        },
        {
          provide: getRepositoryToken(EventCohost),
          useValue: collaborators.cohostRepository,
        },
        {
          provide: ConnectionsService,
          useValue: collaborators.connectionsService,
        },
        {
          provide: CommunityMembershipService,
          useValue: collaborators.membership,
        },
        { provide: BlockFilterService, useValue: collaborators.blockFilter },
        {
          provide: ContentModerationService,
          useValue: collaborators.contentModeration,
        },
        {
          provide: EventAudienceGateService,
          useValue: collaborators.audienceGate,
        },
      ],
    }).compile();
    service = testingModule.get(EventReadScopeService);
  });

  function openScope(surface: ScopeSurface): Promise<EventReadScope> {
    return service.open(surface, viewerFor(surface));
  }

  describe('open', () => {
    it.each(SCOPE_SURFACES)('answers a scope for %s', async (surface) => {
      const scope = await openScope(surface);
      expect(scope.surface).toBe(surface);
    });

    it.each(DISCOVERABLE_SURFACES)(
      'reads the viewer connections and effective communities once for %s',
      async (surface) => {
        await openScope(surface);
        expect(mocks.allAcceptedConnectionUserIds).toHaveBeenCalledTimes(1);
        expect(mocks.allAcceptedConnectionUserIds).toHaveBeenCalledWith(
          VIEWER_ID,
        );
        expect(mocks.effectiveCommunityIdsForUser).toHaveBeenCalledTimes(1);
        expect(mocks.effectiveCommunityIdsForUser).toHaveBeenCalledWith(
          VIEWER_ID,
        );
      },
    );

    it('reads the hidden community ids once for browseUpcoming, through the events manager', async () => {
      await openScope('browseUpcoming');
      expect(hiddenCommunityIdsForMock).toHaveBeenCalledTimes(1);
      expect(hiddenCommunityIdsForMock).toHaveBeenCalledWith(
        mocks.eventManager,
        VIEWER_ID,
      );
      expect(readCounts(mocks)).toEqual({
        ...noReads(),
        allAcceptedConnectionUserIds: 1,
        effectiveCommunityIdsForUser: 1,
        hiddenCommunityIdsFor: 1,
      });
    });

    it.each(
      DISCOVERABLE_SURFACES.filter((surface) => surface !== 'browseUpcoming'),
    )('reads no hidden community ids for %s', async (surface) => {
      await openScope(surface);
      expect(readCounts(mocks)).toEqual({
        ...noReads(),
        allAcceptedConnectionUserIds: 1,
        effectiveCommunityIdsForUser: 1,
      });
    });

    it.each(
      SCOPE_SURFACES.filter(
        (surface) => !DISCOVERABLE_SURFACES.includes(surface),
      ),
    )('reads nothing for %s', async (surface) => {
      await openScope(surface);
      expect(readCounts(mocks)).toEqual(noReads());
    });
  });

  describe('applyTo', () => {
    it.each(SCOPE_SURFACES)(
      'returns the query builder it was given for %s',
      async (surface) => {
        const scope = await openScope(surface);
        const fake = fakeQueryBuilder();
        expect(scope.applyTo(fake.queryBuilder, 'e')).toBe(fake.queryBuilder);
      },
    );

    it.each(SCOPE_SURFACES)('never calls where for %s', async (surface) => {
      const scope = await openScope(surface);
      const fake = fakeQueryBuilder();
      scope.applyTo(fake.queryBuilder, 'e');
      expect(fake.whereMock).not.toHaveBeenCalled();
    });

    it.each(VIEWER_FREE_CLAUSES_FOR_E)(
      'appends exactly the viewer free clause for %s',
      async (surface, clause) => {
        const scope = await openScope(surface);
        const fake = fakeQueryBuilder();
        scope.applyTo(fake.queryBuilder, 'e');
        if (clause === null) {
          expect(fake.andWhereCalls).toHaveLength(0);
        } else {
          expect(fake.andWhereCalls).toHaveLength(1);
          expect(fake.andWhereCalls[0]!.clause).toBe(clause);
          expect(fake.andWhereCalls[0]!.parameters).toEqual({});
        }
      },
    );

    it.each(SPACE_RULE_CLAUSES_FOR_E)(
      'appends the takedown and the space rule bound to the viewer for %s',
      async (surface, clause) => {
        const scope = await openScope(surface);
        const fake = fakeQueryBuilder();
        scope.applyTo(fake.queryBuilder, 'e');
        expect(fake.andWhereCalls).toHaveLength(1);
        expect(fake.andWhereCalls[0]!.clause).toBe(clause);
        expect(fake.andWhereCalls[0]!.parameters).toEqual({
          eventRead_e_viewerId: VIEWER_ID,
        });
      },
    );

    // F5: the space rule renders in SQL alone, so these surfaces stay lazy:
    // `open` reads no effective community ids for them.
    it.each(SPACE_RULE_CLAUSES_FOR_E)(
      'reads no effective community ids for the space rule on %s',
      async (surface) => {
        const scope = await openScope(surface);
        scope.applyTo(fakeQueryBuilder().queryBuilder, 'e');
        expect(mocks.effectiveCommunityIdsForUser).not.toHaveBeenCalled();
      },
    );

    it.each(SQL_BLOCK_SURFACES)(
      'calls the block filter on the host column for %s',
      async (surface) => {
        const scope = await openScope(surface);
        const fake = fakeQueryBuilder();
        scope.applyTo(fake.queryBuilder, 'e');
        expect(mocks.excludeBlocked).toHaveBeenCalledTimes(1);
        expect(mocks.excludeBlocked).toHaveBeenCalledWith(
          fake.queryBuilder,
          VIEWER_ID,
          '"e"."host_id"',
        );
      },
    );

    it.each(
      SCOPE_SURFACES.filter((surface) => !SQL_BLOCK_SURFACES.includes(surface)),
    )('leaves the block filter alone for %s', async (surface) => {
      const scope = await openScope(surface);
      const fake = fakeQueryBuilder();
      scope.applyTo(fake.queryBuilder, 'e');
      expect(mocks.excludeBlocked).not.toHaveBeenCalled();
    });

    it('lifts the block filter column with the alias', async () => {
      const scope = await openScope('attendingList');
      const fake = fakeQueryBuilder();
      scope.applyTo(fake.queryBuilder, 'gathering');
      expect(mocks.excludeBlocked).toHaveBeenCalledWith(
        fake.queryBuilder,
        VIEWER_ID,
        '"gathering"."host_id"',
      );
    });

    it.each(SCOPE_SURFACES)(
      'sets the scoped marker and throws on a second call for %s',
      async (surface) => {
        const scope = await openScope(surface);
        const fake = fakeQueryBuilder();
        scope.applyTo(fake.queryBuilder, 'e');
        expect(Object.keys(fake.parameters)).toContain('eventRead_e_scoped');
        expect(() => scope.applyTo(fake.queryBuilder, 'e')).toThrow(Error);
        expect(fake.whereMock).not.toHaveBeenCalled();
      },
    );

    it('scopes a second, fresh query builder from the same scope', async () => {
      const scope = await openScope('browseUpcoming');
      const listQuery = fakeQueryBuilder();
      const countQuery = fakeQueryBuilder();
      scope.applyTo(listQuery.queryBuilder, 'e');
      expect(() => scope.applyTo(countQuery.queryBuilder, 'e')).not.toThrow();
      expect(countQuery.andWhereCalls).toEqual(listQuery.andWhereCalls);
    });

    it.each(['e" OR TRUE --', '', '1e'])(
      'throws on the bad alias %p',
      async (badAlias) => {
        const scope = await openScope('profileOwner');
        const fake = fakeQueryBuilder();
        expect(() => scope.applyTo(fake.queryBuilder, badAlias)).toThrow(Error);
        expect(fake.andWhereCalls).toHaveLength(0);
      },
    );

    describe('discoverable with every id set filled (browseUpcoming)', () => {
      let fake: FakeQueryBuilder;

      beforeEach(async () => {
        mocks.allAcceptedConnectionUserIds.mockResolvedValue([
          'friend-1',
          'friend-2',
        ]);
        mocks.effectiveCommunityIdsForUser.mockResolvedValue(['community-1']);
        hiddenCommunityIdsForMock.mockResolvedValue(['hidden-1']);
        const scope = await openScope('browseUpcoming');
        fake = fakeQueryBuilder();
        scope.applyTo(fake.queryBuilder, 'e');
      });

      it('appends one andWhere with the status, audience, takedown and hidden facts', () => {
        expect(fake.andWhereCalls).toHaveLength(1);
        const { clause } = fake.andWhereCalls[0]!;
        expect(clause).toContain(STATUS_PUBLISHED_FOR_E);
        expect(clause).toContain(`"e"."visibility" IN ('public', 'members')`);
        expect(clause).toContain(
          '"e"."host_id" IN (:...eventRead_e_connectionIds)',
        );
        expect(clause).toContain(
          '"e"."community_id" IN (:...eventRead_e_communityIds)',
        );
        expect(clause).toContain('"e_scope_guest"');
        expect(clause).toContain(`"e_scope_guest"."status" = 'accepted'`);
        expect(clause).toContain('"e_scope_guest"."event_id" = "e"."id"');
        expect(clause).toContain(
          '"e_scope_guest"."community_id" IN (:...eventRead_e_communityIds)',
        );
        expect(clause).not.toMatch(/\.communityId|"communityId"/);
        expect(clause).toContain('"e_space"');
        // A space's gathering reaches a viewer through the same effective
        // community set the community arm binds.
        expect(clause).toContain(
          '"e_space"."parent_id" IS NOT NULL) OR "e"."community_id" IN (:...eventRead_e_communityIds))',
        );
        expect(clause).toContain(NOT_TAKEN_DOWN_FOR_E);
        expect(clause).toContain(
          keepUnlessEveryHostHiddenSql().replaceAll(
            ':...hiddenCommunityIds',
            ':...eventRead_e_hiddenCommunityIds',
          ),
        );
        expect(clause.indexOf(STATUS_PUBLISHED_FOR_E)).toBeLessThan(
          clause.indexOf('"e"."visibility"'),
        );
        expect(clause.indexOf('"e"."visibility"')).toBeLessThan(
          clause.indexOf(NOT_TAKEN_DOWN_FOR_E),
        );
      });

      it('binds the viewer id sets under prefixed names only', () => {
        const { parameters } = fake.andWhereCalls[0]!;
        expect(parameters).toEqual(
          expect.objectContaining({
            eventRead_e_connectionIds: ['friend-1', 'friend-2'],
            eventRead_e_communityIds: ['community-1'],
            eventRead_e_communityTier: EventVisibility.Community,
            eventRead_e_hiddenCommunityIds: ['hidden-1'],
          }),
        );
        for (const parameterName of Object.keys(parameters)) {
          expect(ALLOWED_PARAMETER_NAMES_FOR_E).toContain(parameterName);
        }
        for (const parameterName of Object.keys(fake.parameters)) {
          expect(parameterName.startsWith('eventRead_e_')).toBe(true);
        }
      });

      it('carries none of the old unprefixed parameter names', () => {
        const { clause } = fake.andWhereCalls[0]!;
        expect(clause).not.toContain(':...vis');
        expect(clause).not.toContain(':...viewerConnectionIds');
        expect(clause).not.toContain(':...viewerCommunityIds');
        expect(clause).not.toContain(':...hiddenCommunityIds');
      });
    });

    describe('discoverable with empty id sets', () => {
      it('leaves the network and community arms out, keeps the space rule (globalSearch)', async () => {
        const scope = await openScope('globalSearch');
        const fake = fakeQueryBuilder();
        scope.applyTo(fake.queryBuilder, 'e');
        expect(fake.andWhereCalls).toHaveLength(1);
        const { clause, parameters } = fake.andWhereCalls[0]!;
        expect(clause).toContain(`"e"."visibility" IN ('public', 'members')`);
        expect(clause).toContain('"e_space"');
        // A viewer in no community keeps every space gathering out.
        expect(clause).toContain(
          '("e"."community_id" IS NULL OR NOT EXISTS (SELECT 1 FROM "communities" "e_space" WHERE "e_space"."id" = "e"."community_id" AND "e_space"."parent_id" IS NOT NULL))',
        );
        expect(clause).not.toContain('eventRead_e_connectionIds');
        expect(clause).not.toContain('eventRead_e_communityIds');
        expect(clause).not.toContain('"e_scope_guest"');
        expect(parameters).toEqual({});
      });

      it('quotes every column it names', async () => {
        mocks.allAcceptedConnectionUserIds.mockResolvedValue(['friend-1']);
        mocks.effectiveCommunityIdsForUser.mockResolvedValue(['community-1']);
        const scope = await openScope('globalSearch');
        const fake = fakeQueryBuilder();
        scope.applyTo(fake.queryBuilder, 'e');
        expect(fake.andWhereCalls[0]!.clause).not.toMatch(
          /(^|[^"\w])e\.(visibility|host_id|community_id|status|id)\b/,
        );
      });

      it('adds no hidden predicate when the viewer hid nothing (browseUpcoming)', async () => {
        hiddenCommunityIdsForMock.mockResolvedValue([]);
        const scope = await openScope('browseUpcoming');
        const fake = fakeQueryBuilder();
        scope.applyTo(fake.queryBuilder, 'e');
        const { clause, parameters } = fake.andWhereCalls[0]!;
        expect(clause).not.toContain('hidden_guest');
        expect(clause).not.toContain('eventRead_e_hiddenCommunityIds');
        expect(parameters).not.toHaveProperty('eventRead_e_hiddenCommunityIds');
      });

      it('adds no hidden predicate for browseUpcomingShowingHidden', async () => {
        hiddenCommunityIdsForMock.mockResolvedValue(['hidden-1']);
        const scope = await openScope('browseUpcomingShowingHidden');
        const fake = fakeQueryBuilder();
        scope.applyTo(fake.queryBuilder, 'e');
        expect(hiddenCommunityIdsForMock).not.toHaveBeenCalled();
        expect(fake.andWhereCalls[0]!.clause).not.toContain('hidden_guest');
      });
    });

    it('lifts the discoverable clause and its parameters with the alias', async () => {
      mocks.allAcceptedConnectionUserIds.mockResolvedValue(['friend-1']);
      mocks.effectiveCommunityIdsForUser.mockResolvedValue(['community-1']);
      const scope = await openScope('profileVisitor');
      const fake = fakeQueryBuilder();
      scope.applyTo(fake.queryBuilder, 'gathering');
      const { clause, parameters } = fake.andWhereCalls[0]!;
      expect(clause).toContain(`"gathering"."status" = 'published'`);
      expect(clause).toContain('"gathering_space"');
      expect(clause).toContain('"gathering_scope_guest"');
      expect(clause).toContain('"gathering_moderation"');
      expect(clause).not.toContain('"e"');
      expect(parameters).toEqual(
        expect.objectContaining({
          eventRead_gathering_connectionIds: ['friend-1'],
          eventRead_gathering_communityIds: ['community-1'],
        }),
      );
      expect(Object.keys(fake.parameters)).toContain(
        'eventRead_gathering_scoped',
      );
    });
  });

  describe('keep', () => {
    const firstEvent = eventRow({ id: 'event-1', hostId: HOST_ID });
    const secondEvent = eventRow({ id: 'event-2', hostId: 'host-2' });
    const thirdEvent = eventRow({ id: 'event-3', hostId: 'host-3' });

    it.each(ROW_FREE_SURFACES)(
      'reads nothing and keeps every row in order for %s',
      async (surface) => {
        const scope = await openScope(surface);
        const readsAfterOpen = readCounts(mocks);
        const kept = await scope.keep([firstEvent, secondEvent, thirdEvent]);
        expect(readCounts(mocks)).toEqual(readsAfterOpen);
        expect(kept.events).toEqual([firstEvent, secondEvent, thirdEvent]);
        for (const event of [firstEvent, secondEvent, thirdEvent]) {
          expect(kept.verdictFor(event.id)).toEqual({
            isViewable: true,
            withheldBy: null,
          });
        }
      },
    );

    // The saved list's draft fact (F3) lets host and co-hosts pass, so it
    // reads the viewer's co-host rows once for the rows they do not host.
    describe.each([
      ['savedList', { cohostFind: 1 }],
      ['communityLane', {}],
    ] as const)(
      '%s (full audience gate, the space rule inside it)',
      (surface, extraReads) => {
        it('makes exactly one filterViewable call and no other audience read', async () => {
          const scope = await openScope(surface);
          mocks.filterViewable.mockResolvedValue([firstEvent, thirdEvent]);
          const kept = await scope.keep([firstEvent, secondEvent, thirdEvent]);
          expect(mocks.filterViewable).toHaveBeenCalledTimes(1);
          expect(mocks.filterViewable).toHaveBeenCalledWith(
            [firstEvent, secondEvent, thirdEvent],
            VIEWER_ID,
          );
          expect(readCounts(mocks)).toEqual({
            ...noReads(),
            ...extraReads,
            filterViewable: 1,
          });
          expect(kept.events).toEqual([firstEvent, thirdEvent]);
        });

        it('names the audience as what withheld a row', async () => {
          const scope = await openScope(surface);
          mocks.filterViewable.mockResolvedValue([firstEvent]);
          const kept = await scope.keep([firstEvent, secondEvent]);
          expect(kept.verdictFor(firstEvent.id)).toEqual({
            isViewable: true,
            withheldBy: null,
          });
          expect(kept.verdictFor(secondEvent.id)).toEqual({
            isViewable: false,
            withheldBy: 'audience',
          });
        });

        it('keeps input order when the gate answers in another order', async () => {
          const scope = await openScope(surface);
          mocks.filterViewable.mockResolvedValue([thirdEvent, firstEvent]);
          const kept = await scope.keep([firstEvent, secondEvent, thirdEvent]);
          expect(kept.events).toEqual([firstEvent, thirdEvent]);
        });

        it('does not throw when the gate withholds every row', async () => {
          const scope = await openScope(surface);
          mocks.filterViewable.mockResolvedValue([]);
          const kept = await scope.keep([firstEvent]);
          expect(kept.events).toEqual([]);
        });
      },
    );

    describe('savedList (drafts on the rows, organizers pass)', () => {
      it('drops a draft for a viewer who does not organize it, before the gate (F3)', async () => {
        const draftEvent = eventRow({
          id: 'event-draft',
          hostId: HOST_ID,
          status: EventStatus.Draft,
        });
        const scope = await openScope('savedList');
        const kept = await scope.keep([draftEvent, secondEvent]);
        expect(kept.events).toEqual([secondEvent]);
        expect(kept.verdictFor('event-draft')).toEqual({
          isViewable: false,
          withheldBy: 'status',
        });
        expect(mocks.filterViewable).toHaveBeenCalledWith(
          [secondEvent],
          VIEWER_ID,
        );
      });

      it('keeps a saved draft for its host and its co-host (F3)', async () => {
        const hostedDraft = eventRow({
          id: 'event-hosted-draft',
          hostId: VIEWER_ID,
          status: EventStatus.Draft,
        });
        const cohostedDraft = eventRow({
          id: 'event-cohosted-draft',
          hostId: HOST_ID,
          status: EventStatus.Draft,
        });
        mocks.cohostFind.mockResolvedValue([
          { eventId: 'event-cohosted-draft', userId: VIEWER_ID } as EventCohost,
        ]);
        const scope = await openScope('savedList');
        const kept = await scope.keep([hostedDraft, cohostedDraft]);
        expect(kept.events).toEqual([hostedDraft, cohostedDraft]);
        expect(mocks.cohostFind).toHaveBeenCalledTimes(1);
      });
    });

    describe('calendarFeed (row takedown, host and co-hosts pass)', () => {
      it('reads statesFor over every fetched id', async () => {
        const scope = await openScope('calendarFeed');
        await scope.keep([firstEvent, secondEvent, thirdEvent]);
        expect(mocks.statesFor).toHaveBeenCalledTimes(1);
        expect(mocks.statesFor).toHaveBeenCalledWith('event', [
          'event-1',
          'event-2',
          'event-3',
        ]);
        expect(mocks.stateFor).not.toHaveBeenCalled();
      });

      // F6: the detail gate admits co-hosts past a takedown, so the feed
      // keeps a co-host's own taken down event too.
      it('keeps a taken down event for its host and co-host and drops it for anyone else', async () => {
        const hostedEvent = eventRow({ id: 'event-hosted', hostId: VIEWER_ID });
        const cohostedEvent = eventRow({
          id: 'event-cohosted',
          hostId: HOST_ID,
        });
        const strangersEvent = eventRow({
          id: 'event-strangers',
          hostId: 'host-4',
        });
        mocks.statesFor.mockResolvedValue(
          new Map<string, ContentModerationState>([
            ['event-hosted', HIDDEN],
            ['event-cohosted', REMOVED],
            ['event-strangers', HIDDEN],
          ]),
        );
        // The viewer co-hosts `event-cohosted`.
        mocks.cohostFind.mockResolvedValue([
          { eventId: 'event-cohosted', userId: VIEWER_ID } as EventCohost,
        ]);
        const scope = await openScope('calendarFeed');
        const kept = await scope.keep([
          hostedEvent,
          cohostedEvent,
          strangersEvent,
          thirdEvent,
        ]);
        expect(kept.events).toEqual([hostedEvent, cohostedEvent, thirdEvent]);
        expect(kept.verdictFor('event-hosted')).toEqual({
          isViewable: true,
          withheldBy: null,
        });
        expect(kept.verdictFor('event-cohosted')).toEqual({
          isViewable: true,
          withheldBy: null,
        });
        expect(kept.verdictFor('event-strangers')).toEqual({
          isViewable: false,
          withheldBy: 'takedown',
        });
        // One co-host read, for the rows the viewer does not host.
        expect(mocks.cohostExists).not.toHaveBeenCalled();
        expect(mocks.cohostFind).toHaveBeenCalledTimes(1);
        expect(mocks.cohostFind.mock.calls[0]![0]).toEqual(
          expect.objectContaining({
            select: { eventId: true },
          }),
        );
      });
    });

    describe('reminderFanOut (row takedown, no bypass)', () => {
      it('drops every taken down event, its host notwithstanding', async () => {
        mocks.statesFor.mockResolvedValue(
          new Map<string, ContentModerationState>([
            ['event-1', HIDDEN],
            ['event-3', REMOVED],
          ]),
        );
        const scope = await openScope('reminderFanOut');
        const kept = await scope.keep([firstEvent, secondEvent, thirdEvent]);
        expect(mocks.statesFor).toHaveBeenCalledWith('event', [
          'event-1',
          'event-2',
          'event-3',
        ]);
        expect(kept.events).toEqual([secondEvent]);
        expect(kept.verdictFor('event-1')).toEqual({
          isViewable: false,
          withheldBy: 'takedown',
        });
        expect(kept.verdictFor('event-3')).toEqual({
          isViewable: false,
          withheldBy: 'takedown',
        });
        expect(readCounts(mocks)).toEqual({
          ...noReads(),
          statesFor: 1,
        });
      });
    });

    describe.each(['lineupInvite', 'batchTemplate'] as const)(
      '%s (row takedown, single row)',
      (surface) => {
        it('reads stateFor for a single row and keeps it when clear', async () => {
          const scope = await openScope(surface);
          const kept = await scope.keep([firstEvent]);
          expect(mocks.stateFor).toHaveBeenCalledTimes(1);
          expect(mocks.stateFor).toHaveBeenCalledWith('event', 'event-1');
          expect(mocks.statesFor).not.toHaveBeenCalled();
          expect(kept.events).toEqual([firstEvent]);
          expect(kept.verdictFor('event-1')).toEqual({
            isViewable: true,
            withheldBy: null,
          });
        });

        it.each([
          ['hidden', HIDDEN],
          ['removed', REMOVED],
        ])(
          'withholds a %s single row by takedown without throwing',
          async (_label, moderationState) => {
            mocks.stateFor.mockResolvedValue(moderationState);
            const scope = await openScope(surface);
            const kept = await scope.keep([firstEvent]);
            expect(kept.events).toEqual([]);
            expect(kept.verdictFor('event-1')).toEqual({
              isViewable: false,
              withheldBy: 'takedown',
            });
          },
        );

        it('reads statesFor once for several rows', async () => {
          mocks.statesFor.mockResolvedValue(
            new Map<string, ContentModerationState>([['event-2', HIDDEN]]),
          );
          const scope = await openScope(surface);
          const kept = await scope.keep([firstEvent, secondEvent]);
          expect(mocks.statesFor).toHaveBeenCalledTimes(1);
          expect(mocks.statesFor).toHaveBeenCalledWith('event', [
            'event-1',
            'event-2',
          ]);
          expect(mocks.stateFor).not.toHaveBeenCalled();
          expect(kept.events).toEqual([firstEvent]);
        });
      },
    );
  });

  // Mirrors every `assertCanView` case in `events.service.spec.ts`
  // (getBySlug drafts, invite_only through the gate, the SEC-111 host block)
  // plus the SEC-117 takedown, against the moved body.
  describe('assertViewable', () => {
    function givenStoredEvent(event: Event): void {
      mocks.eventFindOne.mockResolvedValue(event);
    }

    it('reads the organizer facts like isOrganizer: the event by id, then a co-host row', async () => {
      const event = eventRow();
      givenStoredEvent(event);
      await service.assertViewable(event, VIEWER_ID);
      expect(mocks.eventFindOne).toHaveBeenCalledWith({
        where: { id: 'event-1' },
      });
      expect(mocks.cohostExists).toHaveBeenCalledWith({
        where: { eventId: 'event-1', userId: VIEWER_ID },
      });
    });

    it('runs the reads in today order: organizer, takedown, block, audience gate', async () => {
      const event = eventRow();
      givenStoredEvent(event);
      await service.assertViewable(event, VIEWER_ID);
      const callOrder = [
        mocks.eventFindOne.mock.invocationCallOrder[0]!,
        mocks.cohostExists.mock.invocationCallOrder[0]!,
        mocks.stateFor.mock.invocationCallOrder[0]!,
        mocks.isBlockedEitherWay.mock.invocationCallOrder[0]!,
        mocks.gateAssertViewable.mock.invocationCallOrder[0]!,
      ];
      expect([...callOrder].sort((left, right) => left - right)).toEqual(
        callOrder,
      );
      expect(mocks.stateFor).toHaveBeenCalledWith('event', 'event-1');
      expect(mocks.isBlockedEitherWay).toHaveBeenCalledWith(VIEWER_ID, HOST_ID);
    });

    it('returns isOrganizer false and delegates to the gate with false for a plain viewer', async () => {
      const event = eventRow();
      givenStoredEvent(event);
      await expect(service.assertViewable(event, VIEWER_ID)).resolves.toEqual({
        isOrganizer: false,
      });
      expect(mocks.gateAssertViewable).toHaveBeenCalledTimes(1);
      expect(mocks.gateAssertViewable).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'event-1' }),
        VIEWER_ID,
        false,
      );
    });

    it('returns isOrganizer true and delegates to the gate with true for the host', async () => {
      const event = eventRow();
      givenStoredEvent(event);
      await expect(service.assertViewable(event, HOST_ID)).resolves.toEqual({
        isOrganizer: true,
      });
      expect(mocks.cohostExists).not.toHaveBeenCalled();
      expect(mocks.gateAssertViewable).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'event-1' }),
        HOST_ID,
        true,
      );
    });

    describe.each([
      ['the host', HOST_ID, false],
      ['a co-host', COHOST_ID, true],
    ])('an organizer (%s)', (_label, organizerId, isCohostRow) => {
      beforeEach(() => {
        mocks.cohostExists.mockResolvedValue(isCohostRow);
      });

      it('passes a takedown without reading it', async () => {
        const event = eventRow();
        givenStoredEvent(event);
        mocks.stateFor.mockResolvedValue(HIDDEN);
        await expect(
          service.assertViewable(event, organizerId),
        ).resolves.toEqual({ isOrganizer: true });
        expect(mocks.stateFor).not.toHaveBeenCalled();
      });

      it('passes a block without reading it', async () => {
        const event = eventRow();
        givenStoredEvent(event);
        mocks.isBlockedEitherWay.mockResolvedValue(true);
        await expect(
          service.assertViewable(event, organizerId),
        ).resolves.toEqual({ isOrganizer: true });
        expect(mocks.isBlockedEitherWay).not.toHaveBeenCalled();
      });

      it('sees a draft, returning before the audience gate', async () => {
        const event = eventRow({ status: EventStatus.Draft });
        givenStoredEvent(event);
        await expect(
          service.assertViewable(event, organizerId),
        ).resolves.toEqual({ isOrganizer: true });
        expect(mocks.gateAssertViewable).not.toHaveBeenCalled();
      });

      it('delegates a published event to the gate with true', async () => {
        const event = eventRow();
        givenStoredEvent(event);
        await service.assertViewable(event, organizerId);
        expect(mocks.gateAssertViewable).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'event-1' }),
          organizerId,
          true,
        );
      });
    });

    describe('a viewer who does not organize', () => {
      async function expectNotFound(attempt: Promise<unknown>): Promise<void> {
        await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
        await expect(attempt).rejects.toThrow(NOT_FOUND_MESSAGE);
      }

      it.each([
        ['hidden', HIDDEN],
        ['removed', REMOVED],
      ])(
        'gets a 404 for a %s event, before any block or gate read',
        async (_label, moderationState) => {
          const event = eventRow();
          givenStoredEvent(event);
          mocks.stateFor.mockResolvedValue(moderationState);
          await expectNotFound(service.assertViewable(event, VIEWER_ID));
          expect(mocks.isBlockedEitherWay).not.toHaveBeenCalled();
          expect(mocks.gateAssertViewable).not.toHaveBeenCalled();
        },
      );

      it('gets a 404 when the host and the viewer blocked each other', async () => {
        const event = eventRow();
        givenStoredEvent(event);
        mocks.isBlockedEitherWay.mockResolvedValue(true);
        await expectNotFound(service.assertViewable(event, VIEWER_ID));
        expect(mocks.isBlockedEitherWay).toHaveBeenCalledWith(
          VIEWER_ID,
          HOST_ID,
        );
        expect(mocks.gateAssertViewable).not.toHaveBeenCalled();
      });

      it('answers a block with the very exception an unknown event gets', async () => {
        const event = eventRow();
        givenStoredEvent(event);
        mocks.isBlockedEitherWay.mockResolvedValue(true);
        const unknownEventError = new NotFoundException(NOT_FOUND_MESSAGE);
        let blockedError: unknown = null;
        try {
          await service.assertViewable(event, VIEWER_ID);
        } catch (error) {
          blockedError = error;
        }
        expect(blockedError).toBeInstanceOf(NotFoundException);
        const blockedNotFound = blockedError as NotFoundException;
        expect(blockedNotFound.getStatus()).toBe(unknownEventError.getStatus());
        expect(blockedNotFound.getResponse()).toEqual(
          unknownEventError.getResponse(),
        );
      });

      it('skips the block lookup for an erased host and passes', async () => {
        const event = eventRow({ hostId: null });
        givenStoredEvent(event);
        await expect(service.assertViewable(event, VIEWER_ID)).resolves.toEqual(
          { isOrganizer: false },
        );
        expect(mocks.isBlockedEitherWay).not.toHaveBeenCalled();
      });

      it('gets a 404 for a draft, without reaching the gate', async () => {
        const event = eventRow({ status: EventStatus.Draft });
        givenStoredEvent(event);
        await expectNotFound(service.assertViewable(event, VIEWER_ID));
        expect(mocks.gateAssertViewable).not.toHaveBeenCalled();
      });

      // F5: the space rule sits inside the full gate (`insideFullGate`), so a
      // space's event refused to a viewer outside the space surfaces as the
      // gate's own 404, the very answer an unknown event gets.
      it('passes the gate refusal for a space event through as the same 404', async () => {
        const event = eventRow({ communityId: 'space-1' });
        givenStoredEvent(event);
        mocks.gateAssertViewable.mockRejectedValue(
          new NotFoundException(NOT_FOUND_MESSAGE),
        );
        await expectNotFound(service.assertViewable(event, VIEWER_ID));
        expect(mocks.gateAssertViewable).toHaveBeenCalledWith(
          event,
          VIEWER_ID,
          false,
        );
      });

      it('gets the gate rejection for an invite_only event (stranger)', async () => {
        const event = eventRow({ visibility: EventVisibility.InviteOnly });
        givenStoredEvent(event);
        mocks.gateAssertViewable.mockRejectedValue(
          new NotFoundException(NOT_FOUND_MESSAGE),
        );
        await expectNotFound(service.assertViewable(event, 'stranger'));
        expect(mocks.gateAssertViewable).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'event-1' }),
          'stranger',
          false,
        );
      });

      it('passes an invite_only event the gate admits (invitee)', async () => {
        const event = eventRow({ visibility: EventVisibility.InviteOnly });
        givenStoredEvent(event);
        await expect(
          service.assertViewable(event, 'invited-user'),
        ).resolves.toEqual({ isOrganizer: false });
        expect(mocks.gateAssertViewable).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'event-1' }),
          'invited-user',
          false,
        );
      });
    });
  });
});
