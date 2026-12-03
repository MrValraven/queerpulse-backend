import { Repository } from 'typeorm';
import { Listing, ListingStatus } from './entities/listing.entity';
import {
  ListingActivityExportContributor,
  ListingsExportContributor,
} from './listings-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<
    Record<'find' | 'findOne' | 'createQueryBuilder', jest.Mock>
  >,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

/** What one repository stub was asked: its finder `where` options in call
 *  order, and every `where`/`andWhere` of the query builders it handed out. */
interface RepositoryLog {
  finderWheres: unknown[];
  builderConditions: string[];
  builderParameters: unknown[];
}

const BUILDER_CHAIN_METHODS = [
  'innerJoin',
  'leftJoin',
  'where',
  'andWhere',
  'orderBy',
  'addSelect',
] as const;

/**
 * A repository that holds nothing for anyone and logs how it was queried.
 * `find` resolves `[]`, `findOne` resolves null, and a query builder's
 * `getMany`/`getOne` resolve `[]`/null, unless `builderRows` says otherwise.
 */
function recordingRepository<Entity extends object>(
  log: RepositoryLog = {
    finderWheres: [],
    builderConditions: [],
    builderParameters: [],
  },
  builderRows: unknown[] = [],
): Repository<Entity> {
  const createQueryBuilder = jest.fn(() => {
    const builder: Record<string, jest.Mock> = {
      getMany: jest.fn().mockResolvedValue(builderRows),
      getOne: jest.fn().mockResolvedValue(builderRows[0] ?? null),
    };
    for (const method of BUILDER_CHAIN_METHODS) {
      builder[method] = jest.fn((...args: unknown[]) => {
        if (method === 'where' || method === 'andWhere') {
          log.builderConditions.push(String(args[0]));
          log.builderParameters.push(args[1]);
        }
        return builder;
      });
    }
    return builder;
  });
  return repositoryWith<Entity>({
    find: jest.fn((options: { where?: unknown }) => {
      log.finderWheres.push(options.where);
      return Promise.resolve([]);
    }),
    findOne: jest.fn((options: { where?: unknown }) => {
      log.finderWheres.push(options.where);
      return Promise.resolve(null);
    }),
    createQueryBuilder,
  });
}

/** A repository that holds nothing for anyone. */
function emptyRepository<Entity extends object>(): Repository<Entity> {
  return recordingRepository<Entity>();
}

describe('ListingsExportContributor', () => {
  const listingRow = (overrides: Partial<Listing>): Listing =>
    ({
      id: 'listing-1',
      ref: 'QPL-2026-0001',
      slug: 'lux-cafe',
      name: 'Lux Café',
      status: ListingStatus.Live,
      ownerId: 'user-1',
      suggestedByUserId: null,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      ...overrides,
    }) as Listing;

  it('reads the listings the member owns and the ones they suggested', async () => {
    const find = jest.fn().mockResolvedValue([]);
    const contributor = new ListingsExportContributor({
      find,
    } as unknown as Repository<Listing>);

    await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      where: [{ ownerId: 'user-1' }, { suggestedByUserId: 'user-1' }],
      order: { createdAt: 'ASC' },
    });
  });

  it('marks each row as owned or suggested by the member', async () => {
    const find = jest.fn().mockResolvedValue([
      listingRow({ id: 'owned-listing', ownerId: 'user-1' }),
      listingRow({
        id: 'held-suggestion',
        ownerId: null,
        suggestedByUserId: 'user-1',
      }),
      listingRow({
        id: 'claimed-suggestion',
        ownerId: 'claimant-1',
        suggestedByUserId: 'user-1',
      }),
    ]);
    const contributor = new ListingsExportContributor({
      find,
    } as unknown as Repository<Listing>);

    const result = await contributor.buildContribution('user-1');

    expect(result).toEqual([
      expect.objectContaining({ id: 'owned-listing', relationship: 'owner' }),
      expect.objectContaining({
        id: 'held-suggestion',
        relationship: 'suggested',
      }),
      expect.objectContaining({
        id: 'claimed-suggestion',
        relationship: 'suggested',
      }),
    ]);
  });

  it('reports a listing the member both suggested and now owns as owned', async () => {
    const find = jest
      .fn()
      .mockResolvedValue([
        listingRow({ ownerId: 'user-1', suggestedByUserId: 'user-1' }),
      ]);
    const contributor = new ListingsExportContributor({
      find,
    } as unknown as Repository<Listing>);

    const result = await contributor.buildContribution('user-1');

    expect(result).toEqual([
      expect.objectContaining({ relationship: 'owner' }),
    ]);
  });
});

describe('ListingActivityExportContributor', () => {
  it("exports a listing draft's content and leaves its resume token behind", async () => {
    const contributor = new ListingActivityExportContributor(
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          {
            id: 'draft-1',
            userId: 'user-1',
            payload: { name: 'Café Lume' },
            resumeToken: 'resume-token-value',
            createdAt: new Date('2026-09-01T00:00:00.000Z'),
            updatedAt: new Date('2026-09-02T00:00:00.000Z'),
          },
        ]),
      }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(result).toEqual([
      {
        type: 'draft',
        id: 'draft-1',
        payload: { name: 'Café Lume' },
        createdAt: '2026-09-01T00:00:00.000Z',
        updatedAt: '2026-09-02T00:00:00.000Z',
      },
    ]);
  });
});
