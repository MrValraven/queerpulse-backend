import { Repository } from 'typeorm';
import { MagazineArticleVersion } from './entities/magazine-article-version.entity';
import { MagazineArticleVersionsExportContributor } from './magazine-export-contributors';

const MEMBER_ID = 'user-1';

/** A query builder stub that logs its conditions and answers `rows`. */
function recordingVersions(rows: Partial<MagazineArticleVersion>[]): {
  repository: Repository<MagazineArticleVersion>;
  conditions: string[];
  parameters: unknown[];
  orderings: unknown[][];
} {
  const conditions: string[] = [];
  const parameters: unknown[] = [];
  const orderings: unknown[][] = [];
  const builder: Record<string, jest.Mock> = {
    getMany: jest.fn().mockResolvedValue(rows),
  };
  builder.innerJoin = jest.fn(() => builder);
  builder.where = jest.fn((condition: string, conditionParameters: unknown) => {
    conditions.push(condition);
    parameters.push(conditionParameters);
    return builder;
  });
  const recordOrdering = jest.fn((...orderArguments: unknown[]) => {
    orderings.push(orderArguments);
    return builder;
  });
  builder.orderBy = recordOrdering;
  builder.addOrderBy = recordOrdering;
  const repository = {
    createQueryBuilder: jest.fn(() => builder),
  } as unknown as Repository<MagazineArticleVersion>;
  return { repository, conditions, parameters, orderings };
}

describe('MagazineArticleVersionsExportContributor', () => {
  it('rides on the magazine category under its own archive key', () => {
    const contributor = new MagazineArticleVersionsExportContributor(
      recordingVersions([]).repository,
    );

    expect(contributor.category).toBe('magazine');
    expect(contributor.archiveKey).toBe('magazineArticleVersions');
  });

  it("reads only the snapshots of the member's bylined articles, oldest first", async () => {
    const versions = recordingVersions([]);
    const contributor = new MagazineArticleVersionsExportContributor(
      versions.repository,
    );

    await expect(contributor.buildContribution(MEMBER_ID)).resolves.toEqual([]);

    expect(versions.conditions).toEqual(['author.userId = :userId']);
    expect(versions.parameters).toEqual([{ userId: MEMBER_ID }]);
    // `restoreArticleVersion` writes two snapshots with one `now()`, so the
    // id breaks the tie.
    expect(versions.orderings).toEqual([
      ['version.createdAt', 'ASC'],
      ['version.id', 'ASC'],
    ]);
  });

  it('writes each snapshot with its blocks and whether the member took it, naming no one who saved it', async () => {
    const blocks = [{ id: 'block-1', type: 'paragraph', text: 'First line' }];
    const versions = recordingVersions([
      {
        id: 'version-1',
        articleId: 'article-1',
        label: 'Filed draft',
        authorId: MEMBER_ID,
        blocks: blocks as unknown as MagazineArticleVersion['blocks'],
        createdAt: new Date('2026-09-01T10:00:00.000Z'),
      },
      {
        id: 'version-2',
        articleId: 'article-1',
        label: 'Manual save',
        authorId: 'editor-1',
        blocks: [],
        createdAt: new Date('2026-09-02T10:00:00.000Z'),
      },
    ]);
    const contributor = new MagazineArticleVersionsExportContributor(
      versions.repository,
    );

    const result = await contributor.buildContribution(MEMBER_ID);

    expect(result).toEqual([
      {
        id: 'version-1',
        articleId: 'article-1',
        label: 'Filed draft',
        blocks,
        isSavedByYou: true,
        createdAt: '2026-09-01T10:00:00.000Z',
      },
      {
        id: 'version-2',
        articleId: 'article-1',
        label: 'Manual save',
        blocks: [],
        isSavedByYou: false,
        createdAt: '2026-09-02T10:00:00.000Z',
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('editor-1');
  });
});
