import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { titleVisibleThroughBlocksSql } from '../cinema/cinema-block-sql';
import { visibleCinemaTitleSql } from '../cinema/cinema-visibility';
import { BlockFilterService } from '../social/block-filter.service';
import { SavedItem, SavedKind } from './entities/saved-item.entity';
import {
  SAVED_FILM_HREF_PREFIX,
  SavedAvailabilityService,
} from './saved-availability.service';
import { toResolvedSavedItemDTOs } from './saved-response';

// Cinema ships behind its launch flag; this spec exercises the rule itself.
jest.mock('../launchedFeatures', () => ({
  ...jest.requireActual<Record<string, unknown>>('../launchedFeatures'),
  isFeatureLaunched: () => true,
}));

const TITLE_ID = '9c000000-0000-4000-8000-000000000001';
const SAVED_ID = `film:${TITLE_ID}`;

const filmRef = (subjectId: string) => ({
  subjectType: SavedKind.Film,
  subjectId,
});

const filmRow = (overrides: Partial<SavedItem> = {}): SavedItem =>
  ({
    subjectType: SavedKind.Film,
    subjectId: TITLE_ID,
    title: 'Noite',
    href: '/cinema/films/noite',
    meta: null,
    description: null,
    readTime: null,
    createdAt: new Date('2026-11-01T10:00:00Z'),
    ...overrides,
  }) as unknown as SavedItem;

describe('SavedAvailabilityService, saved films', () => {
  let service: SavedAvailabilityService;
  let whereCalls: [string, Record<string, unknown> | undefined][];
  let andWhereCalls: [string, Record<string, unknown> | undefined][];
  let rawRows: { subject_key: string }[];
  let titleRows: jest.Mock;
  let createQueryBuilder: jest.Mock;

  const whereClauses = () => [
    ...whereCalls.map(([clause]) => clause),
    ...andWhereCalls.map(([clause]) => clause),
  ];
  const parameters = () =>
    Object.assign(
      {},
      ...[...whereCalls, ...andWhereCalls].map(([, params]) => params ?? {}),
    ) as Record<string, unknown>;

  const resolve = (
    kind: SavedKind,
    subjectIds: string[],
    viewerId: string | null,
  ) =>
    service.availableRefs(
      subjectIds.map((subjectId) => ({ subjectType: kind, subjectId })),
      viewerId,
    );

  beforeEach(async () => {
    whereCalls = [];
    andWhereCalls = [];
    rawRows = [{ subject_key: TITLE_ID }];
    titleRows = jest.fn().mockResolvedValue([]);
    createQueryBuilder = jest.fn(() => {
      const queryBuilder: Record<string, jest.Mock> = {};
      queryBuilder.where = jest.fn((clause: string, params?: never) => {
        whereCalls.push([clause, params]);
        return queryBuilder;
      });
      queryBuilder.andWhere = jest.fn((clause: string, params?: never) => {
        andWhereCalls.push([clause, params]);
        return queryBuilder;
      });
      queryBuilder.select = jest.fn().mockReturnValue(queryBuilder);
      queryBuilder.getRawMany = jest.fn(() => Promise.resolve(rawRows));
      return queryBuilder;
    });
    const moduleRef = await Test.createTestingModule({
      providers: [
        SavedAvailabilityService,
        {
          provide: getRepositoryToken(SavedItem),
          useValue: { manager: { createQueryBuilder, query: titleRows } },
        },
        {
          provide: BlockFilterService,
          useValue: { excludeBlocked: jest.fn() },
        },
      ],
    }).compile();
    service = moduleRef.get(SavedAvailabilityService);
  });

  it('answers nothing for an anonymous viewer', async () => {
    expect(await resolve(SavedKind.Film, [TITLE_ID], null)).toEqual(new Set());
    expect(createQueryBuilder).not.toHaveBeenCalled();
  });

  it('applies the grant and the visibility rule, removed_at included', async () => {
    const available = await resolve(SavedKind.Film, [TITLE_ID], 'viewer-1');

    expect(available).toEqual(new Set([SAVED_ID]));
    expect(whereClauses()).toEqual(
      expect.arrayContaining([
        visibleCinemaTitleSql('title'),
        expect.stringContaining(
          'FROM "cinema_access_grants" "saved_cinema_grant"',
        ),
        'title.publishedAt <= now()',
      ]),
    );
    expect(visibleCinemaTitleSql('title')).toContain(
      '"title"."removed_at" IS NULL',
    );
    expect(parameters()).toMatchObject({ savedCinemaViewerId: 'viewer-1' });
  });

  it('applies the Cinema block rule with the same viewer parameter, so a block reads as a takedown', async () => {
    await resolve(SavedKind.Film, [TITLE_ID], 'viewer-1');

    expect(whereClauses()).toContain(
      titleVisibleThroughBlocksSql('title', ':savedCinemaViewerId'),
    );
    expect(parameters()).toMatchObject({ savedCinemaViewerId: 'viewer-1' });
  });

  it('drops a film taken down after it was saved', async () => {
    rawRows = [];

    const available = await resolve(SavedKind.Film, [TITLE_ID], 'viewer-1');

    expect(available.size).toBe(0);
  });

  it('resolves nothing for a subject id that is not a uuid, without a query', async () => {
    const available = await resolve(SavedKind.Film, ['not-a-uuid'], 'viewer-1');

    expect(available.size).toBe(0);
    expect(createQueryBuilder).not.toHaveBeenCalled();
  });

  it('serves the current slug as the href of an available film', async () => {
    titleRows.mockResolvedValue([{ id: TITLE_ID, slug: 'noite-2' }]);

    const hrefs = await service.filmHrefs(new Set([SAVED_ID]), [
      filmRef(TITLE_ID),
    ]);

    expect(hrefs).toEqual(
      new Map([[SAVED_ID, `${SAVED_FILM_HREF_PREFIX}noite-2`]]),
    );
    expect(titleRows).toHaveBeenCalledTimes(1);
    expect(titleRows).toHaveBeenCalledWith(
      'SELECT "id", "slug" FROM "cinema_titles" WHERE "id" = ANY($1::uuid[])',
      [[TITLE_ID]],
    );
  });

  it('reads the slug only for films that are available', async () => {
    const otherId = '9c000000-0000-4000-8000-000000000002';
    titleRows.mockResolvedValue([{ id: TITLE_ID, slug: 'noite-2' }]);

    await service.filmHrefs(new Set([SAVED_ID]), [
      filmRef(TITLE_ID),
      filmRef(otherId),
    ]);

    expect(titleRows).toHaveBeenCalledWith(expect.any(String), [[TITLE_ID]]);
  });

  it('runs no film query for a page without films', async () => {
    const hrefs = await service.filmHrefs(new Set(['job:senior-eng']), [
      { subjectType: SavedKind.Job, subjectId: 'senior-eng' },
    ]);

    expect(hrefs.size).toBe(0);
    expect(titleRows).not.toHaveBeenCalled();
  });

  it('runs no film query when no film is available', async () => {
    const hrefs = await service.filmHrefs(new Set(), [filmRef(TITLE_ID)]);

    expect(hrefs.size).toBe(0);
    expect(titleRows).not.toHaveBeenCalled();
  });

  it('lets the live slug win over the stored snapshot href', () => {
    const [item] = toResolvedSavedItemDTOs(
      [filmRow()],
      new Set([SAVED_ID]),
      new Set(),
      undefined,
      new Map([[SAVED_ID, '/cinema/films/noite-2']]),
    );

    expect(item).toMatchObject({
      href: '/cinema/films/noite-2',
      availability: 'available',
    });
  });

  it('keeps href null for an unavailable film whatever its snapshot says', () => {
    const [item] = toResolvedSavedItemDTOs(
      [filmRow({ href: '/cinema/films/old' })],
      new Set(),
      new Set(),
      new Map(),
      new Map([[SAVED_ID, '/cinema/films/noite-2']]),
    );

    expect(item).toMatchObject({ href: null, availability: 'unavailable' });
  });
});
