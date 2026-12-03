import { Repository } from 'typeorm';
import {
  EventParticipationExportContributor,
  HiddenEventCommunitiesExportContributor,
} from './events-export-contributors';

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

describe('EventParticipationExportContributor', () => {
  it("keeps the member's own co-host invite message and drops the inviter's", async () => {
    const createdAt = new Date('2026-04-01T00:00:00.000Z');
    const cohostInviteFind = jest.fn().mockResolvedValue([
      {
        eventId: 'event-1',
        inviterId: 'user-1',
        inviteeId: 'member-2',
        role: 'Door',
        commitment: 'Two hours',
        message: 'Would love your help',
        replyByDate: null,
        status: 'pending',
        createdAt,
      },
      {
        eventId: 'event-2',
        inviterId: 'member-3',
        inviteeId: 'user-1',
        role: 'Host',
        commitment: 'All evening',
        message: "member-3's own words",
        replyByDate: null,
        status: 'pending',
        createdAt,
      },
    ]);
    const contributor = new EventParticipationExportContributor(
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      repositoryWith({ find: cohostInviteFind }),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
    );

    const result = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    expect(cohostInviteFind).toHaveBeenCalledWith({
      where: [{ inviterId: 'user-1' }, { inviteeId: 'user-1' }],
      order: { createdAt: 'ASC' },
    });
    expect(result).toEqual([
      expect.objectContaining({
        direction: 'sent',
        counterpartyId: 'member-2',
        message: 'Would love your help',
      }),
      expect.objectContaining({
        direction: 'received',
        counterpartyId: 'member-3',
        message: null,
      }),
    ]);
  });
});

describe('HiddenEventCommunitiesExportContributor', () => {
  it('lists each hidden community by id, oldest first', async () => {
    const hiddenRowsFind = jest.fn().mockResolvedValue([
      {
        id: 'hidden-1',
        userId: 'user-1',
        communityId: 'community-1',
        createdAt: new Date('2026-10-01T00:00:00.000Z'),
      },
      {
        id: 'hidden-2',
        userId: 'user-1',
        communityId: 'community-2',
        createdAt: new Date('2026-10-02T00:00:00.000Z'),
      },
    ]);
    const contributor = new HiddenEventCommunitiesExportContributor(
      repositoryWith({ find: hiddenRowsFind }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(hiddenRowsFind).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
    expect(result).toEqual([
      {
        type: 'hiddenEventCommunity',
        id: 'hidden-1',
        communityId: 'community-1',
        createdAt: '2026-10-01T00:00:00.000Z',
      },
      {
        type: 'hiddenEventCommunity',
        id: 'hidden-2',
        communityId: 'community-2',
        createdAt: '2026-10-02T00:00:00.000Z',
      },
    ]);
  });
});
