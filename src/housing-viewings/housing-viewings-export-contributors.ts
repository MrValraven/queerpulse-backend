import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import {
  HousingViewing,
  HousingViewingParty,
  HousingViewingStatus,
} from './entities/housing-viewing.entity';

/**
 * Who wrote a viewing's `responseNote`. Only a counter-proposal and a decline
 * write it (`HousingViewingsService.propose` / `decline`), and neither accept
 * nor cancel touches it. A proposal also moves `proposedBy` to its author,
 * while a decline leaves `proposedBy` on the party being turned down. So a
 * declined viewing's note belongs to the party opposite `proposedBy`, and any
 * other viewing's note belongs to `proposedBy`.
 */
function responseNoteAuthorOf(viewing: HousingViewing): HousingViewingParty {
  if (viewing.status !== HousingViewingStatus.Declined) {
    return viewing.proposedBy;
  }
  return viewing.proposedBy === HousingViewingParty.Requester
    ? HousingViewingParty.Lister
    : HousingViewingParty.Requester;
}

/**
 * `housing` -> `viewings`: the viewings the member asked for (`role:
 * 'requester'`) and the viewings requested on housing they list (`role:
 * 'owner'`), merged in one `createdAt` ASC list.
 *
 * Each row carries only the member's own words, as the `messages` export
 * does. A requester row keeps the member's opening note. An owner row names
 * the requester by id alone, and the requester's opening note stays in their
 * archive. On both, the reply note appears only when the member wrote it
 * (`responseNoteAuthorOf`); a note the other party wrote is null.
 */
@ExportContributor({ covers: [HousingViewing] })
export class HousingViewingsExportContributor implements DataExportContribution {
  readonly category = 'housing';
  readonly archiveKey = 'viewings';

  constructor(
    @InjectRepository(HousingViewing)
    private readonly housingViewings: Repository<HousingViewing>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.housingViewings.find({
      where: [{ requesterId: userId }, { listerId: userId }],
      order: { createdAt: 'ASC' },
    });
    return rows.map((viewing) => {
      const shared = {
        id: viewing.id,
        listingId: viewing.listingId,
        mode: viewing.mode,
        status: viewing.status,
        proposedBy: viewing.proposedBy,
        proposedSlots: viewing.proposedSlots.map((slot) =>
          new Date(slot).toISOString(),
        ),
        acceptedSlot: viewing.acceptedSlot
          ? new Date(viewing.acceptedSlot).toISOString()
          : null,
        createdAt: viewing.createdAt.toISOString(),
        updatedAt: viewing.updatedAt.toISOString(),
      };
      const isRequester = viewing.requesterId === userId;
      const isResponseNoteOwn =
        responseNoteAuthorOf(viewing) ===
        (isRequester
          ? HousingViewingParty.Requester
          : HousingViewingParty.Lister);
      if (isRequester) {
        return {
          ...shared,
          role: 'requester' as const,
          note: viewing.note,
          responseNote: isResponseNoteOwn ? viewing.responseNote : null,
        };
      }
      return {
        ...shared,
        role: 'owner' as const,
        requesterId: viewing.requesterId,
        responseNote: isResponseNoteOwn ? viewing.responseNote : null,
      };
    });
  }
}
