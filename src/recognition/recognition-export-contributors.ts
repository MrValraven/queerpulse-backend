import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { RecognitionAward } from './entities/recognition-award.entity';
import { RecognitionLedgerEntry } from './entities/recognition-ledger-entry.entity';
import { RecognitionPerkClaim } from './entities/recognition-perk-claim.entity';

/**
 * `activityLog` -> `recognition`: the badges the member earned (with whether
 * they hid each from their profile), the perks they claimed, and every entry
 * in their XP ledger.
 */
@ExportContributor({
  covers: [RecognitionAward, RecognitionPerkClaim, RecognitionLedgerEntry],
})
export class RecognitionExportContributor implements DataExportContribution {
  readonly category = 'activityLog';
  readonly archiveKey = 'recognition';

  constructor(
    @InjectRepository(RecognitionAward)
    private readonly awards: Repository<RecognitionAward>,
    @InjectRepository(RecognitionPerkClaim)
    private readonly perkClaims: Repository<RecognitionPerkClaim>,
    @InjectRepository(RecognitionLedgerEntry)
    private readonly ledgerEntries: Repository<RecognitionLedgerEntry>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [awards, perkClaims, ledgerEntries] = await Promise.all([
      this.awards.find({ where: { userId }, order: { awardedAt: 'ASC' } }),
      this.perkClaims.find({ where: { userId }, order: { claimedAt: 'ASC' } }),
      this.ledgerEntries.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
    ]);
    return [
      ...awards.map((award) => ({
        type: 'award' as const,
        id: award.id,
        badgeKey: award.badgeKey,
        context: award.context,
        hiddenFromProfile: award.hiddenFromProfile,
        awardedAt: award.awardedAt.toISOString(),
      })),
      ...perkClaims.map((claim) => ({
        type: 'perkClaim' as const,
        id: claim.id,
        perkKey: claim.perkKey,
        claimedAt: claim.claimedAt.toISOString(),
      })),
      ...ledgerEntries.map((entry) => ({
        type: 'ledgerEntry' as const,
        id: entry.id,
        description: entry.description,
        xp: entry.xp,
        reason: entry.reason,
        createdAt: entry.createdAt.toISOString(),
      })),
    ];
  }
}
