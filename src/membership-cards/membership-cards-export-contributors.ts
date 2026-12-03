import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { MembershipCardScan } from './entities/membership-card-scan.entity';
import { MembershipCard } from './entities/membership-card.entity';
import { MyCardsService } from './my-cards.service';

/**
 * Membership cards (spec §K.3) are personal data: a card ties a member to a
 * community and carries a serial that proves that membership at a door.
 * Delegates to `MyCardsService.forUser` and queries no table of its own, so
 * the archive's shape (status resolution against the
 * programme/community, holder name from `Profile`) always matches exactly
 * what the member sees on `GET /me/cards`.
 */
@ExportContributor({ covers: [MembershipCard] })
export class MembershipCardsExportContributor implements DataExportContribution {
  readonly category = 'membershipCards';
  readonly archiveKey = 'membershipCards';

  constructor(private readonly myCards: MyCardsService) {}

  async buildContribution(userId: string): Promise<unknown> {
    return this.myCards.forUser(userId);
  }
}

/**
 * `membershipCards` -> `cardScans`: each time one of the member's cards was
 * checked at a door, with the event and the result. The host who scanned it
 * stays out.
 */
@ExportContributor({ covers: [MembershipCardScan, MembershipCard] })
export class CardScansExportContributor implements DataExportContribution {
  readonly category = 'membershipCards';
  readonly archiveKey = 'cardScans';

  constructor(
    @InjectRepository(MembershipCard)
    private readonly membershipCards: Repository<MembershipCard>,
    @InjectRepository(MembershipCardScan)
    private readonly cardScans: Repository<MembershipCardScan>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const cards = await this.membershipCards.find({
      select: { id: true },
      where: { userId },
    });
    const cardIds = cards.map((card) => card.id);
    if (!cardIds.length) return [];
    const rows = await this.cardScans.find({
      where: { cardId: In(cardIds) },
      order: { scannedAt: 'ASC' },
    });
    return rows.map((scan) => ({
      id: scan.id,
      cardId: scan.cardId,
      eventId: scan.eventId,
      result: scan.result,
      scannedAt: scan.scannedAt.toISOString(),
    }));
  }
}
