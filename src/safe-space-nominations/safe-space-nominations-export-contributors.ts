import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { SafeSpaceMemberVouch } from '../safe-space-vouches/entities/safe-space-vouch.entity';
import { SafeSpaceFlag } from './entities/safe-space-flag.entity';
import { SafeSpaceNomination } from './entities/safe-space-nomination.entity';

/**
 * `listings` -> `safeSpaces`: the places the member nominated as safe
 * spaces (with the decision reason `toSafeSpaceNominationResponse` already
 * shows the nominator), the flags they raised against a safe-space badge, and
 * the vouches they gave. The reviewers' identities, assignment notes and flag
 * resolution notes stay out.
 */
@ExportContributor({
  covers: [SafeSpaceNomination, SafeSpaceFlag, SafeSpaceMemberVouch],
})
export class SafeSpacesExportContributor implements DataExportContribution {
  readonly category = 'listings';
  readonly archiveKey = 'safeSpaces';

  constructor(
    @InjectRepository(SafeSpaceNomination)
    private readonly nominations: Repository<SafeSpaceNomination>,
    @InjectRepository(SafeSpaceFlag)
    private readonly flags: Repository<SafeSpaceFlag>,
    @InjectRepository(SafeSpaceMemberVouch)
    private readonly vouches: Repository<SafeSpaceMemberVouch>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [nominations, flags, vouches] = await Promise.all([
      this.nominations.find({
        where: { nominatorId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.flags.find({
        where: { flaggerId: userId },
        order: { createdAt: 'ASC' },
      }),
      this.vouches.find({
        where: { voucherId: userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...nominations.map((nomination) => ({
        type: 'nomination' as const,
        id: nomination.id,
        placeName: nomination.placeName,
        address: nomination.address,
        placeType: nomination.placeType,
        listingRef: nomination.listingRef,
        reason: nomination.reason,
        status: nomination.status,
        listingId: nomination.listingId,
        awardedTier: nomination.awardedTier,
        decisionReason: nomination.decisionReason,
        createdAt: nomination.createdAt.toISOString(),
        decidedAt: isoOrNull(nomination.decidedAt),
      })),
      ...flags.map((flag) => ({
        type: 'flag' as const,
        id: flag.id,
        listingId: flag.listingId,
        reasonCode: flag.reasonCode,
        detail: flag.detail,
        resolution: flag.resolution,
        withdrawnAt: isoOrNull(flag.withdrawnAt),
        resolvedAt: isoOrNull(flag.resolvedAt),
        createdAt: flag.createdAt.toISOString(),
      })),
      ...vouches.map((vouch) => ({
        type: 'vouch' as const,
        id: vouch.id,
        listingId: vouch.listingId,
        note: vouch.note,
        relationship: vouch.relationship,
        anonymous: vouch.anonymous,
        withdrawnAt: isoOrNull(vouch.withdrawnAt),
        createdAt: vouch.createdAt.toISOString(),
      })),
    ];
  }
}
