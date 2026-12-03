import { Repository } from 'typeorm';
import { PolicyStatusExportContributor } from './users-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('PolicyStatusExportContributor', () => {
  it('reads only the policy stamps from the users row', async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    const contributor = new PolicyStatusExportContributor(
      repositoryWith({ findOne }),
    );

    await expect(contributor.buildContribution('user-1')).resolves.toBeNull();
    expect(findOne).toHaveBeenCalledWith({
      select: {
        id: true,
        termsVersion: true,
        ageAttestedAt: true,
        guidelinesVersion: true,
        guidelinesAcceptedAt: true,
        affirmingPledgeAcceptedAt: true,
        underAgeDisclosedAt: true,
      },
      where: { id: 'user-1' },
    });
  });

  it('exports the stamps as ISO dates and keeps unset ones null', async () => {
    const contributor = new PolicyStatusExportContributor(
      repositoryWith({
        findOne: jest.fn().mockResolvedValue({
          id: 'user-1',
          termsVersion: '2.4',
          ageAttestedAt: new Date('2026-01-01T00:00:00.000Z'),
          guidelinesVersion: '1.0',
          guidelinesAcceptedAt: new Date('2026-01-02T00:00:00.000Z'),
          affirmingPledgeAcceptedAt: null,
          underAgeDisclosedAt: null,
        }),
      }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(result).toEqual({
      termsVersion: '2.4',
      ageAttestedAt: '2026-01-01T00:00:00.000Z',
      guidelinesVersion: '1.0',
      guidelinesAcceptedAt: '2026-01-02T00:00:00.000Z',
      affirmingPledgeAcceptedAt: null,
      underAgeDisclosedAt: null,
    });
  });
});
