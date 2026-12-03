import { In, Repository } from 'typeorm';
import {
  CardScansExportContributor,
  MembershipCardsExportContributor,
} from './membership-cards-export-contributors';
import { MyCardsService } from './my-cards.service';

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

describe('MembershipCardsExportContributor', () => {
  it('registers under the membershipCards category/archive key', () => {
    const myCards = { forUser: jest.fn() } as unknown as MyCardsService;
    const contributor = new MembershipCardsExportContributor(myCards);
    expect(contributor.category).toBe('membershipCards');
    expect(contributor.archiveKey).toBe('membershipCards');
  });

  it("includes the caller's membership cards, delegating to MyCardsService.forUser", async () => {
    const cards = [
      {
        id: 'card-1',
        serial: 'AQ-7K4M2',
        status: 'active',
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: null,
        communityName: 'Azores Queer',
        communitySlug: 'azores-queer',
        role: 'member',
        holderName: 'Anika Kovač',
        program: {
          isEnabled: true,
          skin: 'plum',
          accentToken: 'accent',
          crestUrl: null,
          cardName: 'Sócie',
          validityMonths: null,
          allowsPrint: false,
          allowsWallet: false,
          allowsPublicBadge: true,
          serialPrefix: 'AQ',
        },
      },
    ];
    const forUser = jest.fn().mockResolvedValue(cards);
    const myCards = { forUser } as unknown as MyCardsService;
    const contributor = new MembershipCardsExportContributor(myCards);

    const result = await contributor.buildContribution('user-1');

    expect(forUser).toHaveBeenCalledWith('user-1');
    expect(result).toEqual([
      expect.objectContaining({
        serial: 'AQ-7K4M2',
        communitySlug: 'azores-queer',
      }),
    ]);
  });

  it('returns an empty archive for a member holding no cards', async () => {
    const myCards = {
      forUser: jest.fn().mockResolvedValue([]),
    } as unknown as MyCardsService;
    const contributor = new MembershipCardsExportContributor(myCards);

    await expect(contributor.buildContribution('user-2')).resolves.toEqual([]);
  });
});

describe('CardScansExportContributor', () => {
  it('skips the scan query for a member who holds no card', async () => {
    const scanFind = jest.fn();
    const contributor = new CardScansExportContributor(
      emptyRepository(),
      repositoryWith({ find: scanFind }),
    );

    expect(await contributor.buildContribution('user-1')).toEqual([]);
    expect(scanFind).not.toHaveBeenCalled();
  });

  it("lists the scans of the member's cards without the scanning host", async () => {
    const scanFind = jest.fn().mockResolvedValue([
      {
        id: 'scan-1',
        cardId: 'card-1',
        eventId: 'event-1',
        scannedByUserId: 'host-1',
        result: 'valid',
        scannedAt: new Date('2026-08-01T20:00:00.000Z'),
      },
    ]);
    const contributor = new CardScansExportContributor(
      repositoryWith({ find: jest.fn().mockResolvedValue([{ id: 'card-1' }]) }),
      repositoryWith({ find: scanFind }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(scanFind).toHaveBeenCalledWith({
      where: { cardId: In(['card-1']) },
      order: { scannedAt: 'ASC' },
    });
    expect(result).toEqual([
      {
        id: 'scan-1',
        cardId: 'card-1',
        eventId: 'event-1',
        result: 'valid',
        scannedAt: '2026-08-01T20:00:00.000Z',
      },
    ]);
  });
});
