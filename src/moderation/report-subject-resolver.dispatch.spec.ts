import { Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import {
  COMMUNITY_POST_SQL,
  FORUM_POST_SQL,
  LISTING_SQL,
  PROFILE_BY_SLUG_SQL,
  PROFILE_BY_USER_ID_SQL,
  QUIZSHOW_GAME_SNAPSHOT_SQL,
  QUIZSHOW_GAME_SQL,
} from '../reports/subjects/report-subject-lookup-statements';
import { REPORT_SUBJECTS } from '../reports/subjects/report-subjects';
import { ReportSubjectResolverService } from './report-subject-resolver.service';

/**
 * The resolver as a dispatcher over `REPORT_SUBJECTS[type].lookups`, driven
 * through its public interface with a recording fake `DataSource`: every
 * `query(statement, parameters)` call is recorded, and each statement answers
 * the rows the test put in a `Map` for it.
 */

const firstUuid = '11111111-2222-3333-4444-555555555555';
const secondUuid = '22222222-3333-4444-5555-666666666666';
const thirdUuid = '33333333-4444-5555-6666-777777777777';

const unresolvedResolution = {
  authorUserId: null,
  excerpt: null,
  communityId: null,
  isAuthorAmbiguous: false,
};

/** The raw row shape every lookup statement selects. */
interface RawSubjectRow {
  key: string;
  author_user_id: string | null;
  excerpt: string | null;
  community_id: string | null;
}

interface RecordedQuery {
  statement: string;
  parameters: unknown[];
}

function buildReport(overrides: Partial<Report> = {}): Report {
  return {
    id: 'report-1',
    subjectType: ReportSubjectType.Post,
    subjectId: firstUuid,
    reasonCode: 'harassment',
    detail: null,
    anonymous: false,
    contactEmail: null,
    anonymousReporterKey: null,
    evidence: null,
    severity: ReportSeverity.High,
    slaDueAt: new Date('2026-01-02T00:00:00.000Z'),
    status: ReportStatus.Open,
    reporterId: 'reporter-1',
    assignedModeratorId: null,
    assignedAt: null,
    resolvedAt: null,
    resolutionActorId: null,
    resolutionAction: null,
    resolutionDuration: null,
    resolutionNote: null,
    resolutionNotified: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function buildRow(
  key: string,
  authorUserId: string,
  excerpt: string | null = null,
): RawSubjectRow {
  return {
    key,
    author_user_id: authorUserId,
    excerpt,
    community_id: null,
  };
}

/** A resolver over a fake `DataSource` that records every query and answers
 *  each statement from `rowsByStatement` (no rows for an unlisted one). A
 *  statement in `failingStatements` rejects the way a Postgres error would. */
function buildResolver(
  rowsByStatement: Map<string, RawSubjectRow[]> = new Map(),
  failingStatements: ReadonlySet<string> = new Set(),
) {
  const recordedQueries: RecordedQuery[] = [];
  const query = jest.fn(
    (
      statement: string,
      parameters: unknown[] = [],
    ): Promise<RawSubjectRow[]> => {
      recordedQueries.push({ statement, parameters });
      if (failingStatements.has(statement)) {
        return Promise.reject(new Error('relation does not exist'));
      }
      return Promise.resolve(rowsByStatement.get(statement) ?? []);
    },
  );
  const fakeDataSource: Partial<DataSource> = {
    query: query as unknown as DataSource['query'],
  };
  const resolver = new ReportSubjectResolverService(
    fakeDataSource as unknown as DataSource,
  );
  return { resolver, recordedQueries };
}

/** The subject-id arrays the recorded queries of one statement were given. */
function idArraysFor(
  recordedQueries: RecordedQuery[],
  statement: string,
): unknown[] {
  return recordedQueries
    .filter((recordedQuery) => recordedQuery.statement === statement)
    .map((recordedQuery) => recordedQuery.parameters[0]);
}

describe('ReportSubjectResolverService dispatch over REPORT_SUBJECTS', () => {
  describe('batching', () => {
    it("issues one query per lookup per subject type present on a page, each with all of that type's ids", async () => {
      const { resolver, recordedQueries } = buildResolver();
      const page = [
        buildReport({ id: 'post-report-1', subjectId: firstUuid }),
        buildReport({ id: 'post-report-2', subjectId: secondUuid }),
        buildReport({ id: 'post-report-3', subjectId: thirdUuid }),
        buildReport({
          id: 'listing-report-1',
          subjectType: ReportSubjectType.Listing,
          subjectId: 'listing-one',
        }),
        buildReport({
          id: 'listing-report-2',
          subjectType: ReportSubjectType.Listing,
          subjectId: 'listing-two',
        }),
        buildReport({
          id: 'business-report-1',
          subjectType: ReportSubjectType.Business,
          subjectId: 'business-one',
        }),
      ];

      await resolver.resolveMany(page);

      expect(recordedQueries).toHaveLength(4);
      expect(idArraysFor(recordedQueries, COMMUNITY_POST_SQL)).toEqual([
        [firstUuid, secondUuid, thirdUuid],
      ]);
      expect(idArraysFor(recordedQueries, FORUM_POST_SQL)).toEqual([
        [firstUuid, secondUuid, thirdUuid],
      ]);
      const listingIdArrays = idArraysFor(recordedQueries, LISTING_SQL);
      expect(listingIdArrays).toHaveLength(2);
      expect(listingIdArrays).toEqual(
        expect.arrayContaining([
          ['listing-one', 'listing-two'],
          ['business-one'],
        ]),
      );
    });
  });

  describe('key filtering', () => {
    it('keeps a non-uuid id away from every uuid lookup', async () => {
      const { resolver, recordedQueries } = buildResolver();

      const resolution = await resolver.resolve(
        buildReport({ subjectId: 'not-a-uuid' }),
      );

      expect(recordedQueries).toEqual([]);
      expect(resolution).toEqual(unresolvedResolution);
    });

    it('sends a non-uuid member id to the slug lookup only', async () => {
      const { resolver, recordedQueries } = buildResolver();

      await resolver.resolve(
        buildReport({
          subjectType: ReportSubjectType.Member,
          subjectId: 'some-slug',
        }),
      );

      expect(recordedQueries).toEqual([
        { statement: PROFILE_BY_SLUG_SQL, parameters: [['some-slug']] },
      ]);
    });
  });

  describe('merge order', () => {
    it('lets the member slug lookup win an id the user-id lookup also answers', async () => {
      const { resolver } = buildResolver(
        new Map([
          [PROFILE_BY_USER_ID_SQL, [buildRow(firstUuid, 'user-id-author')]],
          [PROFILE_BY_SLUG_SQL, [buildRow(firstUuid, 'slug-author')]],
        ]),
      );

      const resolution = await resolver.resolve(
        buildReport({
          subjectType: ReportSubjectType.Member,
          subjectId: firstUuid,
        }),
      );

      expect(resolution.authorUserId).toBe('slug-author');
    });

    it('lets the live quizshow game win over its snapshot', async () => {
      const { resolver } = buildResolver(
        new Map([
          [QUIZSHOW_GAME_SNAPSHOT_SQL, [buildRow(firstUuid, 'snapshot-host')]],
          [QUIZSHOW_GAME_SQL, [buildRow(firstUuid, 'live-host')]],
        ]),
      );

      const resolution = await resolver.resolve(
        buildReport({
          subjectType: ReportSubjectType.QuizshowGame,
          subjectId: firstUuid,
        }),
      );

      expect(resolution.authorUserId).toBe('live-host');
    });
  });

  describe('excerpt shape', () => {
    const markedUpBody =
      '**Bold** and *soft* with [a link](https://example.com)\n- an item';

    it('strips markdown-lite marks from a community post excerpt', async () => {
      const { resolver } = buildResolver(
        new Map([
          [
            COMMUNITY_POST_SQL,
            [buildRow(firstUuid, 'post-author', markedUpBody)],
          ],
        ]),
      );

      const resolution = await resolver.resolve(
        buildReport({ subjectId: firstUuid }),
      );

      expect(resolution.excerpt).toBe('Bold and soft with a link an item');
    });

    it('reads a forum post excerpt as stored, with whitespace collapsed', async () => {
      const { resolver } = buildResolver(
        new Map([
          [FORUM_POST_SQL, [buildRow(firstUuid, 'post-author', markedUpBody)]],
        ]),
      );

      const resolution = await resolver.resolve(
        buildReport({ subjectId: firstUuid }),
      );

      expect(resolution.excerpt).toBe(
        '**Bold** and *soft* with [a link](https://example.com) - an item',
      );
    });
  });

  describe('a subject with no lookups', () => {
    it.each([firstUuid, 'unlinked:44444444-5555-6666-7777-888888888888'])(
      'resolves a venue report on %s as unresolved without a query',
      async (subjectId) => {
        const { resolver, recordedQueries } = buildResolver();

        const resolution = await resolver.resolve(
          buildReport({ subjectType: ReportSubjectType.Venue, subjectId }),
        );

        expect(resolution).toEqual(unresolvedResolution);
        expect(recordedQueries).toEqual([]);
      },
    );
  });

  // OT-07: `resolve` is documented as never throwing, and a queue page must
  // not lose every excerpt because one subject type's table could not be read.
  describe('a failed lookup', () => {
    let loggerErrorSpy: jest.SpyInstance;

    beforeEach(() => {
      loggerErrorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
    });

    afterEach(() => {
      loggerErrorSpy.mockRestore();
    });

    it('leaves only that subject type unresolved and still resolves the rest of the page', async () => {
      const { resolver } = buildResolver(
        new Map([
          [COMMUNITY_POST_SQL, [buildRow(firstUuid, 'post-author', 'body')]],
          [PROFILE_BY_SLUG_SQL, [buildRow('member-slug', 'member-author')]],
        ]),
        new Set([LISTING_SQL]),
      );

      const resolutions = await resolver.resolveMany([
        buildReport({ id: 'post-report', subjectId: firstUuid }),
        buildReport({
          id: 'listing-report',
          subjectType: ReportSubjectType.Listing,
          subjectId: 'listing-one',
        }),
        buildReport({
          id: 'member-report',
          subjectType: ReportSubjectType.Member,
          subjectId: 'member-slug',
        }),
      ]);

      expect(resolutions.get('post-report')?.authorUserId).toBe('post-author');
      expect(resolutions.get('member-report')?.authorUserId).toBe(
        'member-author',
      );
      expect(resolutions.has('listing-report')).toBe(false);
      expect(loggerErrorSpy).toHaveBeenCalledTimes(1);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        `Report subject lookup failed for subject type ${ReportSubjectType.Listing}`,
        expect.stringContaining('relation does not exist'),
      );
    });

    it('answers a single report as unresolved when its lookup rejects', async () => {
      const { resolver } = buildResolver(new Map(), new Set([LISTING_SQL]));

      const resolution = await resolver.resolve(
        buildReport({
          subjectType: ReportSubjectType.Listing,
          subjectId: 'listing-one',
        }),
      );

      expect(resolution).toEqual(unresolvedResolution);
    });
  });

  describe('every subject type', () => {
    it.each(Object.values(ReportSubjectType))(
      'dispatches %s to each of its lookups for a uuid and a slug id',
      async (subjectType) => {
        const { resolver, recordedQueries } = buildResolver();
        const slugId = 'a-slug';

        await resolver.resolveMany([
          buildReport({ id: 'uuid-report', subjectType, subjectId: firstUuid }),
          buildReport({ id: 'slug-report', subjectType, subjectId: slugId }),
        ]);

        const lookups = REPORT_SUBJECTS[subjectType].lookups;
        if (lookups.length > 0) {
          expect(recordedQueries.length).toBeGreaterThan(0);
        }
        expect(recordedQueries).toHaveLength(lookups.length);
        expect(recordedQueries).toEqual(
          expect.arrayContaining(
            lookups.map((lookup) => ({
              statement: lookup.statement,
              parameters: [
                lookup.keyedBy === 'uuid' ? [firstUuid] : [firstUuid, slugId],
              ],
            })),
          ),
        );
      },
    );
  });
});
