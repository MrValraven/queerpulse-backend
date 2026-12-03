import { Repository } from 'typeorm';
import { HousingSavedSearchesExportContributor } from './housing-saved-searches-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('HousingSavedSearchesExportContributor', () => {
  it("exports the member's saved searches with their criteria", async () => {
    const find = jest.fn().mockResolvedValue([
      {
        id: 'search-1',
        memberId: 'user-1',
        name: 'Arroios under 700',
        criteria: { city: 'Lisboa', maxRentEuros: 700 },
        alertsEnabled: true,
        createdAt: new Date('2026-05-05T00:00:00.000Z'),
        updatedAt: new Date('2026-05-06T00:00:00.000Z'),
      },
    ]);
    const contributor = new HousingSavedSearchesExportContributor(
      repositoryWith({ find }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      where: { memberId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
    expect(result).toEqual([
      {
        id: 'search-1',
        name: 'Arroios under 700',
        criteria: { city: 'Lisboa', maxRentEuros: 700 },
        alertsEnabled: true,
        createdAt: '2026-05-05T00:00:00.000Z',
        updatedAt: '2026-05-06T00:00:00.000Z',
      },
    ]);
  });
});
