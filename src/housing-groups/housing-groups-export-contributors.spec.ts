import { Repository } from 'typeorm';
import {
  GroupJoinRequest,
  GroupJoinRequestStatus,
} from './entities/group-join-request.entity';
import { GroupJoinRequestsExportContributor } from './housing-groups-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('GroupJoinRequestsExportContributor', () => {
  it("exports the member's own requests with their answers", async () => {
    const find = jest.fn().mockResolvedValue([
      {
        id: 'request-1',
        groupId: 'group-1',
        name: 'Anika',
        relationship: 'Queer, organising in Lisbon for years',
        answers: [
          { questionId: 'q1', question: 'Why this group?', answer: 'Safety' },
        ],
        note: null,
        status: GroupJoinRequestStatus.Pending,
        createdAt: new Date('2026-05-01T00:00:00.000Z'),
      } as GroupJoinRequest,
    ]);
    const contributor = new GroupJoinRequestsExportContributor(
      repositoryWith({ find }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
    expect(result).toEqual([
      {
        id: 'request-1',
        groupId: 'group-1',
        name: 'Anika',
        relationship: 'Queer, organising in Lisbon for years',
        answers: [
          { questionId: 'q1', question: 'Why this group?', answer: 'Safety' },
        ],
        note: null,
        status: GroupJoinRequestStatus.Pending,
        createdAt: '2026-05-01T00:00:00.000Z',
      },
    ]);
  });
});
