import { Repository } from 'typeorm';
import { PushDevicesExportContributor } from './push-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('PushDevicesExportContributor', () => {
  it('never reads the endpoint or keys', async () => {
    const find = jest.fn().mockResolvedValue([]);
    const contributor = new PushDevicesExportContributor(
      repositoryWith({ find }),
    );

    await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      select: { id: true, userAgent: true, createdAt: true, lastUsedAt: true },
      where: { userId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
  });

  it('exports each device with a readable label and a null last use when unset', async () => {
    const contributor = new PushDevicesExportContributor(
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          {
            id: 'push-1',
            userAgent: null,
            createdAt: new Date('2026-04-01T00:00:00.000Z'),
            lastUsedAt: null,
          },
        ]),
      }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(result).toEqual([
      {
        id: 'push-1',
        deviceLabel: null,
        userAgent: null,
        createdAt: '2026-04-01T00:00:00.000Z',
        lastUsedAt: null,
      },
    ]);
  });
});
