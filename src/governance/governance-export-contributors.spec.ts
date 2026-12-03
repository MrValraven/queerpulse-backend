import { Repository } from 'typeorm';
import { GovernanceActivityExportContributor } from './governance-export-contributors';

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

describe('GovernanceActivityExportContributor', () => {
  const nomination = (overrides: Record<string, unknown>) => ({
    id: 'nomination-1',
    nominatorId: 'user-1',
    nomineeName: 'Rui',
    nomineeUserId: null,
    nomineeContact: 'rui@example.com',
    reason: 'Runs the food bank',
    status: 'pending',
    reviewedBy: 'staff-1',
    reviewNote: 'staff-only note',
    reviewedAt: null,
    createdAt: new Date('2026-07-01T00:00:00.000Z'),
    ...overrides,
  });

  it("names a member nominee by id alone and never carries a nominee's contact", async () => {
    const contributor = new GovernanceActivityExportContributor(
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      emptyRepository(),
      repositoryWith({
        find: jest
          .fn()
          .mockResolvedValue([
            nomination({}),
            nomination({ id: 'nomination-2', nomineeUserId: 'member-4' }),
          ]),
      }),
      emptyRepository(),
    );

    const rows = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    expect(rows.map((row) => [row.nomineeUserId, row.nomineeName])).toEqual([
      [null, 'Rui'],
      ['member-4', null],
    ]);
    expect(JSON.stringify(rows)).not.toContain('rui@example.com');
    expect(JSON.stringify(rows)).not.toContain('staff-only note');
  });
});
