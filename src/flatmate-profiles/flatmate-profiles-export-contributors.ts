import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { FlatmateLike } from './entities/flatmate-like.entity';
import { FlatmateProfile } from './entities/flatmate-profile.entity';

/**
 * `housing` -> `flatmateLikes`: the like and pass decisions the member made
 * on other flatmate profiles. Read by the deciding member alone, so who liked
 * this member's profile stays in each of their own archives.
 */
@ExportContributor({ covers: [FlatmateLike] })
export class FlatmateLikesExportContributor implements DataExportContribution {
  readonly category = 'housing';
  readonly archiveKey = 'flatmateLikes';

  constructor(
    @InjectRepository(FlatmateLike)
    private readonly flatmateLikes: Repository<FlatmateLike>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.flatmateLikes.find({
      where: { fromUserId: userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((like) => ({
      id: like.id,
      toProfileId: like.toProfileId,
      decision: like.decision,
      createdAt: like.createdAt.toISOString(),
      updatedAt: like.updatedAt.toISOString(),
    }));
  }
}

/**
 * `housing` -> `flatmateProfile`: the member's own flatmate profile, or null.
 *
 * Every column travels, the GDPR Art. 9 special-category ones included
 * (pronouns, gender identity, safe-space needs, the identity-household
 * prompts): the member wrote them, so they are theirs to take. The consent
 * stamp and the visibility choice travel too, so the archive records who the
 * member let see those fields and since when.
 */
@ExportContributor({ covers: [FlatmateProfile] })
export class FlatmateProfileExportContributor implements DataExportContribution {
  readonly category = 'housing';
  readonly archiveKey = 'flatmateProfile';

  constructor(
    @InjectRepository(FlatmateProfile)
    private readonly flatmateProfiles: Repository<FlatmateProfile>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const profile = await this.flatmateProfiles.findOne({
      where: { ownerId: userId },
    });
    if (!profile) return null;
    return {
      id: profile.id,
      slug: profile.slug,
      type: profile.type,
      pronouns: profile.pronouns,
      neighbourhood: profile.neighbourhood,
      budgetEuros: profile.budgetEuros,
      moveInFrom: profile.moveInFrom,
      flexibleTiming: profile.flexibleTiming,
      about: profile.about,
      lifestyleTags: profile.lifestyleTags,
      genderIdentity: profile.genderIdentity,
      safeSpaceNeeds: profile.safeSpaceNeeds,
      householdNorms: profile.householdNorms,
      identityHousehold: profile.identityHousehold,
      identityVisibility: profile.identityVisibility,
      specialCategoryConsentAt: isoOrNull(profile.specialCategoryConsentAt),
      createdAt: profile.createdAt.toISOString(),
      updatedAt: profile.updatedAt.toISOString(),
    };
  }
}
