import { Repository } from 'typeorm';
import { FlatmateLikeDecision } from './entities/flatmate-like.entity';
import {
  FlatmateProfile,
  FlatmateProfileType,
  IdentityVisibility,
} from './entities/flatmate-profile.entity';
import {
  FlatmateLikesExportContributor,
  FlatmateProfileExportContributor,
} from './flatmate-profiles-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('FlatmateProfileExportContributor', () => {
  it('returns null for a member with no flatmate profile', async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    const contributor = new FlatmateProfileExportContributor(
      repositoryWith({ findOne }),
    );

    await expect(contributor.buildContribution('user-1')).resolves.toBeNull();
    expect(findOne).toHaveBeenCalledWith({ where: { ownerId: 'user-1' } });
  });

  it('exports every field, the special-category ones included', async () => {
    const profile = {
      id: 'flatmate-1',
      ownerId: 'user-1',
      slug: 'anika-seeking',
      type: FlatmateProfileType.Seeking,
      pronouns: 'she/they',
      neighbourhood: 'Arroios',
      budgetEuros: 650,
      moveInFrom: '2026-11-01',
      flexibleTiming: true,
      about: 'Quiet, plants, cooks on Sundays.',
      lifestyleTags: ['plants', 'early-riser'],
      genderIdentity: 'non-binary woman',
      safeSpaceNeeds: ['trans-inclusive-household'],
      householdNorms: { pets: 'ok' },
      identityHousehold: { mailNamePrivacy: 'chosen name please' },
      identityVisibility: IdentityVisibility.Matches,
      specialCategoryConsentAt: new Date('2026-02-01T10:00:00.000Z'),
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-03-01T00:00:00.000Z'),
    } as FlatmateProfile;
    const contributor = new FlatmateProfileExportContributor(
      repositoryWith({ findOne: jest.fn().mockResolvedValue(profile) }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(result).toEqual({
      id: 'flatmate-1',
      slug: 'anika-seeking',
      type: FlatmateProfileType.Seeking,
      pronouns: 'she/they',
      neighbourhood: 'Arroios',
      budgetEuros: 650,
      moveInFrom: '2026-11-01',
      flexibleTiming: true,
      about: 'Quiet, plants, cooks on Sundays.',
      lifestyleTags: ['plants', 'early-riser'],
      genderIdentity: 'non-binary woman',
      safeSpaceNeeds: ['trans-inclusive-household'],
      householdNorms: { pets: 'ok' },
      identityHousehold: { mailNamePrivacy: 'chosen name please' },
      identityVisibility: IdentityVisibility.Matches,
      specialCategoryConsentAt: '2026-02-01T10:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-03-01T00:00:00.000Z',
    });
  });
});

describe('FlatmateLikesExportContributor', () => {
  it('reads only the decisions the member made', async () => {
    const find = jest.fn().mockResolvedValue([
      {
        id: 'like-1',
        fromUserId: 'user-1',
        toProfileId: 'profile-9',
        decision: FlatmateLikeDecision.Like,
        createdAt: new Date('2026-05-03T00:00:00.000Z'),
        updatedAt: new Date('2026-05-04T00:00:00.000Z'),
      },
    ]);
    const contributor = new FlatmateLikesExportContributor(
      repositoryWith({ find }),
    );

    const result = await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      where: { fromUserId: 'user-1' },
      order: { createdAt: 'ASC' },
    });
    expect(result).toEqual([
      {
        id: 'like-1',
        toProfileId: 'profile-9',
        decision: FlatmateLikeDecision.Like,
        createdAt: '2026-05-03T00:00:00.000Z',
        updatedAt: '2026-05-04T00:00:00.000Z',
      },
    ]);
  });
});
