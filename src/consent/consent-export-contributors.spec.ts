import { Repository } from 'typeorm';
import { PolicyAcceptancesExportContributor } from './consent-export-contributors';
import {
  PolicyAcceptance,
  PolicyAcceptanceSource,
} from './entities/policy-acceptance.entity';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('PolicyAcceptancesExportContributor', () => {
  it('exports every acceptance the member recorded', async () => {
    const find = jest.fn().mockResolvedValue([
      {
        id: 'acceptance-1',
        userId: 'user-1',
        termsVersion: '1.1',
        guidelinesVersion: '1.2',
        previousTermsVersion: '1.0',
        previousGuidelinesVersion: null,
        source: PolicyAcceptanceSource.Reacceptance,
        createdAt: new Date('2026-07-01T00:00:00.000Z'),
      } as PolicyAcceptance,
    ]);
    const contributor = new PolicyAcceptancesExportContributor(
      repositoryWith({ find }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
    expect(result).toEqual([
      {
        id: 'acceptance-1',
        termsVersion: '1.1',
        guidelinesVersion: '1.2',
        previousTermsVersion: '1.0',
        previousGuidelinesVersion: null,
        source: PolicyAcceptanceSource.Reacceptance,
        createdAt: '2026-07-01T00:00:00.000Z',
      },
    ]);
  });
});
