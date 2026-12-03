import { DataSource, Repository } from 'typeorm';
import {
  CommunitiesExportContributor,
  CommunityOwnershipOffersExportContributor,
  CommunityRequestsExportContributor,
} from './communities-export-contributors';
import { CommunityPostReply } from './entities/community-post-reply.entity';
import { CommunityPost } from './entities/community-post.entity';
import { Community, CommunityKind } from './entities/community.entity';

const USER_ID = '73000000-0000-4000-8000-000000000514';
const OWNER_ID = '73000000-0000-4000-8000-000000000515';

interface DataSourceStandIn {
  query: jest.Mock;
}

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

describe('CommunitiesExportContributor', () => {
  it('exports each owned community with its kind', async () => {
    const community = {
      id: 'community-1',
      ref: 'QPC-2026-0001',
      slug: 'pride-club',
      kind: CommunityKind.Community,
      name: 'Pride Club',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      archivedAt: null,
    } as unknown as Community;
    const bookClub = {
      id: 'book-club-1',
      ref: 'QPC-2026-0002',
      slug: 'poetry-reading',
      kind: CommunityKind.BookClub,
      name: 'Poetry Reading',
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
      archivedAt: null,
    } as unknown as Community;
    const communities = {
      find: jest.fn().mockResolvedValue([community, bookClub]),
    } as unknown as Repository<Community>;
    const emptyRepository = {
      find: jest.fn().mockResolvedValue([]),
    } as unknown as Repository<CommunityPost>;
    const contributor = new CommunitiesExportContributor(
      communities,
      emptyRepository,
      emptyRepository as unknown as Repository<CommunityPostReply>,
    );

    const exported = (await contributor.buildContribution('user-1')) as Array<{
      type: string;
      id: string;
      kind: string;
    }>;

    expect(exported.filter((row) => row.type === 'ownedCommunity')).toEqual([
      expect.objectContaining({ id: 'community-1', kind: 'community' }),
      expect.objectContaining({ id: 'book-club-1', kind: 'book_club' }),
    ]);
  });
});

describe('CommunityRequestsExportContributor', () => {
  it('keeps the decline reason meant for the applicant and leaves the internal note behind', async () => {
    const contributor = new CommunityRequestsExportContributor(
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          {
            id: 'join-1',
            communityId: 'community-1',
            userId: 'user-1',
            note: 'I run the book swap',
            involvement: 'participate',
            status: 'declined',
            declineKind: 'not_right_now',
            declineReason: 'We are full this month',
            reapplyAfter: null,
            claimedByUserId: 'moderator-1',
            claimedAt: new Date('2026-01-02T00:00:00.000Z'),
            internalNote: 'moderator-only context',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ]),
      }),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
    );

    const [row] = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    expect(row).toMatchObject({
      type: 'joinRequest',
      note: 'I run the book swap',
      declineReason: 'We are full this month',
      reapplyAfter: null,
    });
    expect(row).not.toHaveProperty('internalNote');
    expect(row).not.toHaveProperty('claimedByUserId');
  });
});

// PRD-514. The ownership offers a member received or made belong to their own
// record, so the export carries them, with the other party named by id only.
describe('community ownership offers export contributor', () => {
  let dataSource: DataSourceStandIn;
  let contributor: CommunityOwnershipOffersExportContributor;

  beforeEach(() => {
    dataSource = { query: jest.fn().mockResolvedValue([]) };
    contributor = new CommunityOwnershipOffersExportContributor(
      dataSource as unknown as DataSource,
    );
  });

  it('reads both the offers addressed to the member and the ones they made', async () => {
    await contributor.buildContribution(USER_ID);

    expect(dataSource.query).toHaveBeenCalledWith(
      expect.stringContaining(
        '"o"."offeree_id" = $1 OR "o"."offered_by_user_id" = $1',
      ),
      [USER_ID],
    );
  });

  it('writes one row per offer with the other party as an id', async () => {
    dataSource.query.mockResolvedValue([
      {
        id: 'offer-1',
        community_id: 'c1',
        community_slug: 'night-swim',
        community_name: 'Night swim',
        side: 'received',
        other_party_user_id: OWNER_ID,
        status: 'declined',
        offered_at: new Date('2026-11-01T00:00:00.000Z'),
        expires_at: new Date('2026-11-15T00:00:00.000Z'),
        responded_at: new Date('2026-11-02T00:00:00.000Z'),
      },
    ]);

    expect(await contributor.buildContribution(USER_ID)).toEqual([
      {
        id: 'offer-1',
        communityId: 'c1',
        communitySlug: 'night-swim',
        communityName: 'Night swim',
        side: 'received',
        otherPartyUserId: OWNER_ID,
        status: 'declined',
        offeredAt: '2026-11-01T00:00:00.000Z',
        expiresAt: '2026-11-15T00:00:00.000Z',
        respondedAt: '2026-11-02T00:00:00.000Z',
      },
    ]);
  });
});
