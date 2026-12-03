import { Repository } from 'typeorm';
import { SavedListsExportContributor } from './saved-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('SavedListsExportContributor', () => {
  it('groups saved item ids under their list and reports sharing without the token', async () => {
    const contributor = new SavedListsExportContributor(
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          {
            id: 'list-1',
            userId: 'user-1',
            name: 'Weekend',
            isDefault: false,
            shareToken: 'share-token-value',
            sharedAt: new Date('2026-06-02T00:00:00.000Z'),
            createdAt: new Date('2026-06-01T00:00:00.000Z'),
            updatedAt: new Date('2026-06-02T00:00:00.000Z'),
          },
        ]),
      }),
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          { listId: 'list-1', savedItemId: 'saved-1' },
          { listId: 'list-1', savedItemId: 'saved-2' },
        ]),
      }),
    );

    const [row] = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    expect(row).toMatchObject({
      isShared: true,
      savedItemIds: ['saved-1', 'saved-2'],
    });
    expect(JSON.stringify(row)).not.toContain('share-token-value');
  });
});
