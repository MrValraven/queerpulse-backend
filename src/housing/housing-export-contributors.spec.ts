import { Repository } from 'typeorm';
import {
  CoopJoinRequest,
  JoinRequestStatus,
} from './entities/coop-join-request.entity';
import { CoopJoinRequestsExportContributor } from './housing-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('CoopJoinRequestsExportContributor', () => {
  it("exports the member's own co-op requests", async () => {
    const find = jest.fn().mockResolvedValue([
      {
        id: 'coop-request-1',
        coopId: 'coop-1',
        name: 'Anika',
        householdSize: '2',
        note: 'We have a cat',
        status: JoinRequestStatus.Accepted,
        createdAt: new Date('2026-05-02T00:00:00.000Z'),
      } as CoopJoinRequest,
    ]);
    const contributor = new CoopJoinRequestsExportContributor(
      repositoryWith({ find }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
    expect(result).toEqual([
      {
        id: 'coop-request-1',
        coopId: 'coop-1',
        name: 'Anika',
        householdSize: '2',
        note: 'We have a cat',
        status: JoinRequestStatus.Accepted,
        createdAt: '2026-05-02T00:00:00.000Z',
      },
    ]);
  });
});
