import { ArrayContains, Not } from 'typeorm';
import type {
  ContentModerationService,
  ContentModerationState,
} from '../content-moderation/content-moderation.service';
import {
  ListingOperatingState,
  ListingStatus,
} from './entities/listing.entity';
import {
  LISTING_READ_FACTS,
  LISTING_READ_SURFACES,
  isListingReadable,
  keepListingReadRows,
  listingReadFailingFacts,
  listingReadFindWhere,
  listingReadSql,
  listingReadSqlClauses,
  listingWithdrawnSql,
} from './listing-read-surfaces';
import type { ListingReadSurfaceSpec } from './listing-read-surfaces';
import {
  notAdultListingSql,
  publiclyVisibleListingSql,
} from './listing-team-visibility';

/*
 * Pins the listing read record and its renderers at their interface. The
 * expected table is the surface by fact map as the record stands after the
 * 2026-12-04 fix round (architecture deepening round 3); the golden SQL
 * strings are written out by hand so a change to any fragment shows up as a
 * diff here.
 */

const NON_ADULT_SQL = { at: 'sql', keep: 'nonAdult' } as const;
const NON_ADULT_FIND = { at: 'find', keep: 'nonAdult' } as const;
const NON_ADULT_ROW = { at: 'row', keep: 'nonAdult' } as const;

/** A find surface whose takedown drops loaded rows: live, shown, trading and 18+ in find. */
const FIND_THEN_ROW_TAKEDOWN: ListingReadSurfaceSpec = {
  live: 'find',
  shown: 'find',
  takedown: 'row',
  trading: 'find',
  adult: NON_ADULT_FIND,
};

/** Every fact in SQL, the 18+ category left out: the grid and the lists that share its rule. */
const GRID_IN_SQL: ListingReadSurfaceSpec = {
  live: 'sql',
  shown: 'sql',
  takedown: 'sql',
  trading: 'sql',
  adult: NON_ADULT_SQL,
};

/** The detail page: live and shown in find, the takedown on the row, closed and 18+ kept. */
const DETAIL_PAGE: ListingReadSurfaceSpec = {
  live: 'find',
  shown: 'find',
  takedown: 'row',
  trading: 'skip',
  adult: 'skip',
};

/** Live, shown and takedown in SQL: the team reads and their twins. */
const PUBLIC_IN_SQL: ListingReadSurfaceSpec = {
  live: 'sql',
  shown: 'sql',
  takedown: 'sql',
  trading: 'skip',
  adult: 'skip',
};

/** Every fact on the loaded row. */
const ALL_ON_ROW: ListingReadSurfaceSpec = {
  live: 'row',
  shown: 'row',
  takedown: 'row',
  trading: 'row',
  adult: NON_ADULT_ROW,
};

/** The contract table, one row per surface, every column. */
const EXPECTED_SURFACES: Record<string, ListingReadSurfaceSpec> = {
  directoryGrid: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'sql',
    adult: NON_ADULT_SQL,
  },
  adultDirectory: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'sql',
    adult: { at: 'sql', keep: 'adultOnly' },
  },
  partnerSpaces: GRID_IN_SQL,
  directoryPartners: FIND_THEN_ROW_TAKEDOWN,
  partnerPublicState: ALL_ON_ROW,
  runByMemberStrip: GRID_IN_SQL,
  safeSpacesHub: GRID_IN_SQL,
  listingDetail: DETAIL_PAGE,
  safeSpaceDetail: DETAIL_PAGE,
  movedSuccessor: ALL_ON_ROW,
  movedSuccessorPicker: {
    live: 'find',
    shown: 'find',
    takedown: 'skip',
    trading: 'skip',
    adult: 'skip',
  },
  enquiryContact: DETAIL_PAGE,
  editSuggestion: DETAIL_PAGE,
  venueOnEvent: {
    live: 'find',
    shown: 'skip',
    takedown: 'skip',
    trading: 'skip',
    adult: 'skip',
  },
  venuePinAndAddress: {
    live: 'skip',
    shown: 'row',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  venueAttach: FIND_THEN_ROW_TAKEDOWN,
  runByAttach: FIND_THEN_ROW_TAKEDOWN,
  runByDisplay: DETAIL_PAGE,
  runByPicker: {
    live: 'find',
    shown: 'find',
    takedown: 'skip',
    trading: 'find',
    adult: NON_ADULT_FIND,
  },
  teamPublic: PUBLIC_IN_SQL,
  worksAt: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'skip',
    adult: { at: 'sql', keep: 'nonAdultUnlessActiveMember' },
  },
  identityAvatar: PUBLIC_IN_SQL,
  creatorDraftLink: {
    live: 'row',
    shown: 'row',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  inquiryStatus: {
    live: 'row',
    shown: 'row',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  savedAvailability: PUBLIC_IN_SQL,
  mention: DETAIL_PAGE,
  safeSpaceFlag: DETAIL_PAGE,
  safeSpaceVouch: DETAIL_PAGE,
  safeSpaceReReview: {
    live: 'sql',
    shown: 'skip',
    takedown: 'skip',
    trading: 'skip',
    adult: 'skip',
  },
  duplicateCheck: {
    live: 'sql',
    shown: 'sql',
    takedown: 'sql',
    trading: 'skip',
    adult: { at: 'sql', keep: 'nonAdultUnlessActiveMember' },
  },
  photoFramingOutsider: {
    live: 'row',
    shown: 'row',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  mySuggestionLink: {
    live: 'row',
    shown: 'row',
    takedown: 'row',
    trading: 'skip',
    adult: 'skip',
  },
  publicMedia: PUBLIC_IN_SQL,
};

const LIVE_SQL = `"listing"."status" = 'live'`;
const SHOWN_SQL = `"listing"."is_hidden_by_owner" = false`;
const NOT_TAKEN_DOWN_SQL = `NOT EXISTS (SELECT 1 FROM "content_moderation" "listing_moderation" WHERE "listing_moderation"."subject_type" IN ('business', 'listing') AND "listing_moderation"."subject_id" = "listing"."slug" AND ("listing_moderation"."hidden_at" IS NOT NULL OR "listing_moderation"."removed_at" IS NOT NULL))`;
const TRADING_SQL = `"listing"."operating_state" <> 'permanently_closed'`;
const NON_ADULT_CATEGORY_SQL = `NOT ('intimacy' = ANY("listing"."cats"))`;
const ADULT_CATEGORY_SQL = `'intimacy' = ANY("listing"."cats")`;

type ModerationReads = Pick<
  ContentModerationService,
  'stateFor' | 'statesFor' | 'statesForAnyType'
>;

const HIDDEN_STATE: ContentModerationState = { hidden: true, removed: false };
const REMOVED_STATE: ContentModerationState = { hidden: true, removed: true };

/** A moderation double answering from `states`; a slug it does not hold is visible. */
function moderationAnswering(
  states: ReadonlyMap<string, ContentModerationState>,
): {
  reads: jest.Mocked<ModerationReads>;
  moderation: ContentModerationService;
} {
  const reads: jest.Mocked<ModerationReads> = {
    stateFor: jest.fn(),
    statesFor: jest.fn(),
    statesForAnyType: jest.fn(),
  };
  reads.statesForAnyType.mockImplementation((_subjectTypes, subjectIds) => {
    const page = new Map<string, ContentModerationState>();
    for (const subjectId of subjectIds) {
      const state = states.get(subjectId);
      if (state) page.set(subjectId, state);
    }
    return Promise.resolve(page);
  });
  return { reads, moderation: reads as unknown as ContentModerationService };
}

/** A listing row passing every fact, with `overrides` applied. */
function listingRow(
  overrides: Partial<{
    slug: string;
    status: ListingStatus;
    isHiddenByOwner: boolean;
    operatingState: ListingOperatingState;
    cats: string[];
  }> = {},
) {
  return {
    slug: 'casa-t',
    status: ListingStatus.Live,
    isHiddenByOwner: false,
    operatingState: ListingOperatingState.Open,
    cats: ['space'],
    ...overrides,
  };
}

describe('LISTING_READ_SURFACES', () => {
  it('holds exactly the pinned surfaces, every fact as found', () => {
    expect(LISTING_READ_SURFACES).toEqual(EXPECTED_SURFACES);
  });

  it('holds no gap cell: every unapplied fact is a deliberate skip', () => {
    const gapCells = Object.entries(LISTING_READ_SURFACES).flatMap(
      ([surface, spec]) =>
        LISTING_READ_FACTS.filter(
          (fact) => (spec as ListingReadSurfaceSpec)[fact] === 'gap',
        ).map((fact) => `${surface}.${fact}`),
    );
    expect(gapCells).toEqual([]);
  });

  it('names the five facts in render order', () => {
    expect(LISTING_READ_FACTS).toEqual([
      'live',
      'shown',
      'takedown',
      'trading',
      'adult',
    ]);
  });
});

describe('listingReadSql', () => {
  it('renders the grid with every fact, literals inlined', () => {
    expect(listingReadSql('directoryGrid', 'listing')).toBe(
      `(${LIVE_SQL} AND ${SHOWN_SQL} AND ${NOT_TAKEN_DOWN_SQL} AND ${TRADING_SQL} AND ${NON_ADULT_CATEGORY_SQL})`,
    );
  });

  it('keeps only 18+ listings on the adult directory', () => {
    expect(listingReadSql('adultDirectory', 'listing')).toBe(
      `(${LIVE_SQL} AND ${SHOWN_SQL} AND ${NOT_TAKEN_DOWN_SQL} AND ${TRADING_SQL} AND ${ADULT_CATEGORY_SQL})`,
    );
  });

  it('leaves the 18+ category out of works at for a viewer who is not an active member', () => {
    expect(
      listingReadSql('worksAt', 'listing', { isActiveMember: false }),
    ).toBe(
      `(${LIVE_SQL} AND ${SHOWN_SQL} AND ${NOT_TAKEN_DOWN_SQL} AND ${NON_ADULT_CATEGORY_SQL})`,
    );
  });

  it('keeps the 18+ category in works at for an active member', () => {
    expect(listingReadSql('worksAt', 'listing', { isActiveMember: true })).toBe(
      `(${LIVE_SQL} AND ${SHOWN_SQL} AND ${NOT_TAKEN_DOWN_SQL})`,
    );
  });

  it('renders the team, avatar and saved rows identically', () => {
    const expected = `(${LIVE_SQL} AND ${SHOWN_SQL} AND ${NOT_TAKEN_DOWN_SQL})`;
    expect(listingReadSql('teamPublic', 'listing')).toBe(expected);
    expect(listingReadSql('identityAvatar', 'listing')).toBe(expected);
    expect(listingReadSql('savedAvailability', 'listing')).toBe(expected);
  });

  it('renders live alone for the staff re-review queue', () => {
    expect(listingReadSql('safeSpaceReReview', 'listing')).toBe(
      `(${LIVE_SQL})`,
    );
  });

  it('renders the duplicate check with the takedown and the 18+ exclusion for a viewer who is not an active member', () => {
    const sql = listingReadSql('duplicateCheck', 'listing', {
      isActiveMember: false,
    });
    expect(sql).toBe(
      `(${LIVE_SQL} AND ${SHOWN_SQL} AND ${NOT_TAKEN_DOWN_SQL} AND ${NON_ADULT_CATEGORY_SQL})`,
    );
    expect(sql).toContain('content_moderation');
    expect(sql).toContain(NON_ADULT_CATEGORY_SQL);
  });

  it('renders the duplicate check with the takedown and no 18+ clause for an active member', () => {
    const sql = listingReadSql('duplicateCheck', 'listing', {
      isActiveMember: true,
    });
    expect(sql).toBe(
      `(${LIVE_SQL} AND ${SHOWN_SQL} AND ${NOT_TAKEN_DOWN_SQL})`,
    );
    expect(sql).not.toContain('intimacy');
  });

  it('renders the partner spaces, run-by strip and safe spaces hub like the grid', () => {
    const gridSql = listingReadSql('directoryGrid', 'listing');
    expect(listingReadSql('partnerSpaces', 'listing')).toBe(gridSql);
    expect(listingReadSql('runByMemberStrip', 'listing')).toBe(gridSql);
    expect(listingReadSql('safeSpacesHub', 'listing')).toBe(gridSql);
  });

  it('scopes the takedown inner alias to the listing alias', () => {
    expect(listingReadSql('teamPublic', 'venue')).toContain(
      `"content_moderation" "venue_moderation"`,
    );
  });

  it('refuses an alias that is not a plain identifier, naming the surface', () => {
    expect(() => listingReadSql('directoryGrid', 'listing"; --')).toThrow(
      'Listing read surface "directoryGrid": alias',
    );
  });

  it('refuses a viewer-dependent row with no viewer at run time', () => {
    const untypedSql = listingReadSql as unknown as (
      surface: string,
      listingAlias: string,
    ) => string;
    expect(() => untypedSql('worksAt', 'listing')).toThrow(
      'Listing read surface "worksAt": the 18+ rule needs the viewer',
    );
  });
});

describe('listingReadSqlClauses', () => {
  it('keeps the team helpers byte for byte', () => {
    expect(listingReadSqlClauses('teamPublic', 'listing').join(' AND ')).toBe(
      publiclyVisibleListingSql('listing'),
    );
    expect(
      listingReadSqlClauses('worksAt', 'listing', { isActiveMember: false }),
    ).toEqual([
      LIVE_SQL,
      SHOWN_SQL,
      NOT_TAKEN_DOWN_SQL,
      notAdultListingSql('listing'),
    ]);
  });
});

describe('listingWithdrawnSql', () => {
  it('negates the public media row: live, shown and no takedown', () => {
    expect(listingWithdrawnSql('publicMedia', 'listing')).toBe(
      `(NOT (${LIVE_SQL} AND ${SHOWN_SQL} AND ${NOT_TAKEN_DOWN_SQL}))`,
    );
  });

  it('withdraws a listing its owner paused from public media', () => {
    expect(listingWithdrawnSql('publicMedia', 'listing')).toContain(
      '"listing"."is_hidden_by_owner" = false',
    );
  });
});

describe('listingReadFindWhere', () => {
  it('spreads live, shown, trading and the 18+ exclusion for the find-then-row surfaces', () => {
    const expected = {
      status: ListingStatus.Live,
      isHiddenByOwner: false,
      operatingState: Not(ListingOperatingState.PermanentlyClosed),
      cats: Not(ArrayContains(['intimacy'])),
    };
    expect(listingReadFindWhere('directoryPartners')).toEqual(expected);
    expect(listingReadFindWhere('venueAttach')).toEqual(expected);
    expect(listingReadFindWhere('runByAttach')).toEqual(expected);
    expect(listingReadFindWhere('runByPicker')).toEqual(expected);
  });

  it('spreads live and shown for the detail page and its twins', () => {
    const expected = { status: ListingStatus.Live, isHiddenByOwner: false };
    expect(listingReadFindWhere('listingDetail')).toEqual(expected);
    expect(listingReadFindWhere('safeSpaceDetail')).toEqual(expected);
    expect(listingReadFindWhere('enquiryContact')).toEqual(expected);
    expect(listingReadFindWhere('editSuggestion')).toEqual(expected);
    expect(listingReadFindWhere('runByDisplay')).toEqual(expected);
    expect(listingReadFindWhere('movedSuccessorPicker')).toEqual(expected);
    expect(listingReadFindWhere('safeSpaceFlag')).toEqual(expected);
    expect(listingReadFindWhere('safeSpaceVouch')).toEqual(expected);
    expect(listingReadFindWhere('mention')).toEqual(expected);
  });

  it('leaves the 18+ category out of the run-by check and picker', () => {
    const adultExclusion = Not(ArrayContains(['intimacy']));
    expect(listingReadFindWhere('runByAttach').cats).toEqual(adultExclusion);
    expect(listingReadFindWhere('runByPicker').cats).toEqual(adultExclusion);
  });

  it('spreads live alone for an event venue', () => {
    expect(listingReadFindWhere('venueOnEvent')).toEqual({
      status: ListingStatus.Live,
    });
  });
});

describe('listingReadFailingFacts', () => {
  it('passes a row meeting every fact', () => {
    expect(
      listingReadFailingFacts('movedSuccessor', listingRow(), false),
    ).toEqual([]);
  });

  it('names every failing fact in render order', () => {
    expect(
      listingReadFailingFacts(
        'partnerPublicState',
        listingRow({
          status: ListingStatus.Review,
          isHiddenByOwner: true,
          operatingState: ListingOperatingState.PermanentlyClosed,
          cats: ['intimacy'],
        }),
        true,
      ),
    ).toEqual(['live', 'shown', 'takedown', 'trading', 'adult']);
  });

  it('keeps temporarily closed and moved businesses', () => {
    for (const operatingState of [
      ListingOperatingState.TemporarilyClosed,
      ListingOperatingState.Moved,
    ]) {
      expect(
        listingReadFailingFacts(
          'movedSuccessor',
          listingRow({ operatingState }),
          false,
        ),
      ).toEqual([]);
    }
  });

  it('reads only the row-placed facts of a surface', () => {
    const pausedRow = listingRow({
      isHiddenByOwner: true,
      operatingState: ListingOperatingState.PermanentlyClosed,
      cats: ['intimacy'],
    });
    expect(listingReadFailingFacts('inquiryStatus', pausedRow, true)).toEqual([
      'shown',
      'takedown',
    ]);
    expect(
      listingReadFailingFacts('photoFramingOutsider', pausedRow, true),
    ).toEqual(['shown', 'takedown']);
    expect(
      listingReadFailingFacts('mySuggestionLink', pausedRow, true),
    ).toEqual(['shown', 'takedown']);
    // The 18+ category is no fact of the safe space page.
    expect(
      listingReadFailingFacts('safeSpaceDetail', pausedRow, false),
    ).toEqual([]);
    expect(listingReadFailingFacts('listingDetail', pausedRow, true)).toEqual([
      'takedown',
    ]);
  });

  it('fails a paused live row and an in-review row on the creator draft link', () => {
    expect(
      listingReadFailingFacts(
        'creatorDraftLink',
        listingRow({ isHiddenByOwner: true }),
        false,
      ),
    ).toEqual(['shown']);
    expect(
      listingReadFailingFacts(
        'creatorDraftLink',
        listingRow({ status: ListingStatus.Review }),
        false,
      ),
    ).toEqual(['live']);
    expect(
      listingReadFailingFacts('creatorDraftLink', listingRow(), false),
    ).toEqual([]);
  });

  it('fails a taken-down row on the photo framing and suggestion link checks', () => {
    expect(
      listingReadFailingFacts('photoFramingOutsider', listingRow(), true),
    ).toEqual(['takedown']);
    expect(
      listingReadFailingFacts('mySuggestionLink', listingRow(), true),
    ).toEqual(['takedown']);
    expect(
      listingReadFailingFacts('photoFramingOutsider', listingRow(), false),
    ).toEqual([]);
  });
});

describe('keepListingReadRows', () => {
  it('drops taken-down rows with one batched read of every slug', async () => {
    const { reads, moderation } = moderationAnswering(
      new Map([['gone', REMOVED_STATE]]),
    );
    const kept = listingRow({ slug: 'kept' });
    const gone = listingRow({ slug: 'gone' });

    expect(
      await keepListingReadRows(moderation, 'directoryPartners', [kept, gone]),
    ).toEqual([kept]);
    expect(reads.statesForAnyType).toHaveBeenCalledTimes(1);
    expect(reads.statesForAnyType).toHaveBeenCalledWith(
      ['business', 'listing'],
      ['kept', 'gone'],
    );
  });

  it('applies the column facts and the takedown together for the successor rule', async () => {
    const { reads, moderation } = moderationAnswering(
      new Map([['hidden', HIDDEN_STATE]]),
    );
    const linkable = listingRow({ slug: 'linkable' });
    const closed = listingRow({
      slug: 'closed',
      operatingState: ListingOperatingState.PermanentlyClosed,
    });
    const hidden = listingRow({ slug: 'hidden' });

    expect(
      await keepListingReadRows(moderation, 'movedSuccessor', [
        linkable,
        closed,
        hidden,
      ]),
    ).toEqual([linkable]);
    expect(reads.statesForAnyType).toHaveBeenCalledWith(
      ['business', 'listing'],
      ['linkable', 'closed', 'hidden'],
    );
  });

  it('reads nothing for an empty page', async () => {
    const { reads, moderation } = moderationAnswering(new Map());
    expect(
      await keepListingReadRows(moderation, 'directoryPartners', []),
    ).toEqual([]);
    expect(reads.statesForAnyType).not.toHaveBeenCalled();
  });

  it('reads the takedown once for the whole batch, a paused row included, on a surface that places it on rows', async () => {
    const { reads, moderation } = moderationAnswering(new Map());
    const paused = listingRow({ slug: 'paused', isHiddenByOwner: true });
    const shown = listingRow({ slug: 'shown' });
    expect(
      await keepListingReadRows(moderation, 'mySuggestionLink', [
        paused,
        shown,
      ]),
    ).toEqual([shown]);
    expect(reads.statesForAnyType).toHaveBeenCalledTimes(1);
    expect(reads.statesForAnyType).toHaveBeenCalledWith(
      ['business', 'listing'],
      ['paused', 'shown'],
    );
  });
});

describe('isListingReadable', () => {
  it('reads the takedown for a row that passes its column facts', async () => {
    const { reads, moderation } = moderationAnswering(
      new Map([['casa-t', HIDDEN_STATE]]),
    );
    expect(
      await isListingReadable(moderation, 'listingDetail', listingRow()),
    ).toBe(false);
    expect(reads.statesForAnyType).toHaveBeenCalledWith(
      ['business', 'listing'],
      ['casa-t'],
    );
  });

  it('answers a visible row as readable', async () => {
    const { moderation } = moderationAnswering(new Map());
    expect(
      await isListingReadable(moderation, 'enquiryContact', listingRow()),
    ).toBe(true);
  });

  it('skips the takedown read for a paused venue', async () => {
    const { reads, moderation } = moderationAnswering(new Map());
    expect(
      await isListingReadable(
        moderation,
        'venuePinAndAddress',
        listingRow({ isHiddenByOwner: true }),
      ),
    ).toBe(false);
    expect(reads.statesForAnyType).not.toHaveBeenCalled();
  });
});
