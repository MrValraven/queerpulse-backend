import { Repository } from 'typeorm';
import {
  HousingViewing,
  HousingViewingMode,
  HousingViewingParty,
  HousingViewingStatus,
} from './entities/housing-viewing.entity';
import { HousingViewingsExportContributor } from './housing-viewings-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('HousingViewingsExportContributor', () => {
  const viewingRow = (overrides: Partial<HousingViewing>): HousingViewing => ({
    id: 'viewing-1',
    listingId: 'listing-1',
    requesterId: 'user-1',
    listerId: 'lister-1',
    mode: HousingViewingMode.Video,
    status: HousingViewingStatus.Requested,
    proposedBy: HousingViewingParty.Requester,
    proposedSlots: [new Date('2026-04-01T18:00:00.000Z')],
    acceptedSlot: null,
    note: 'Could we do an evening call?',
    responseNote: null,
    createdAt: new Date('2026-03-20T00:00:00.000Z'),
    updatedAt: new Date('2026-03-20T00:00:00.000Z'),
    ...overrides,
  });

  it('reads both sides of the member in one createdAt ASC query', async () => {
    const find = jest.fn().mockResolvedValue([]);
    const contributor = new HousingViewingsExportContributor(
      repositoryWith({ find }),
    );

    await contributor.buildContribution('user-1');

    expect(find).toHaveBeenCalledWith({
      where: [{ requesterId: 'user-1' }, { listerId: 'user-1' }],
      order: { createdAt: 'ASC' },
    });
  });

  it("gives a requester row the member's note and leaves out the lister's reply", async () => {
    const contributor = new HousingViewingsExportContributor(
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          // The lister declined the member's request.
          viewingRow({
            status: HousingViewingStatus.Declined,
            responseNote: 'Room just went, sorry',
          }),
          // The lister counter-proposed.
          viewingRow({
            id: 'viewing-2',
            proposedBy: HousingViewingParty.Lister,
            responseNote: 'Could Thursday work instead?',
          }),
        ]),
      }),
    );

    const rows = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    expect(rows[0]).toEqual(
      expect.objectContaining({
        role: 'requester',
        note: 'Could we do an evening call?',
        responseNote: null,
        proposedSlots: ['2026-04-01T18:00:00.000Z'],
        acceptedSlot: null,
      }),
    );
    expect(rows[0]).not.toHaveProperty('requesterId');
    expect(rows[1]).toEqual(expect.objectContaining({ responseNote: null }));
  });

  it("keeps the requester's own reply note on a requester row", async () => {
    const contributor = new HousingViewingsExportContributor(
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          // The member counter-proposed.
          viewingRow({
            proposedBy: HousingViewingParty.Requester,
            responseNote: 'Mornings are easier for me',
          }),
          // The member declined the lister's counter-proposal.
          viewingRow({
            id: 'viewing-2',
            status: HousingViewingStatus.Declined,
            proposedBy: HousingViewingParty.Lister,
            responseNote: 'Found somewhere else',
          }),
        ]),
      }),
    );

    const rows = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    expect(rows.map((row) => row.responseNote)).toEqual([
      'Mornings are easier for me',
      'Found somewhere else',
    ]);
  });

  it('names the requester by id alone on an owner row and leaves out their note', async () => {
    const contributor = new HousingViewingsExportContributor(
      repositoryWith({
        find: jest
          .fn()
          .mockResolvedValue([
            viewingRow({ requesterId: 'requester-9', listerId: 'user-1' }),
          ]),
      }),
    );

    const [row] = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    expect(row).toEqual(
      expect.objectContaining({ role: 'owner', requesterId: 'requester-9' }),
    );
    expect(row).not.toHaveProperty('note');
  });

  it("keeps the lister's own reply note on an owner row", async () => {
    const contributor = new HousingViewingsExportContributor(
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          viewingRow({
            requesterId: 'requester-9',
            listerId: 'user-1',
            status: HousingViewingStatus.Declined,
            proposedBy: HousingViewingParty.Requester,
            responseNote: 'Already let, good luck',
          }),
          viewingRow({
            id: 'viewing-2',
            requesterId: 'requester-9',
            listerId: 'user-1',
            proposedBy: HousingViewingParty.Lister,
            responseNote: 'Could Thursday work instead?',
          }),
        ]),
      }),
    );

    const rows = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    expect(rows.map((row) => row.responseNote)).toEqual([
      'Already let, good luck',
      'Could Thursday work instead?',
    ]);
  });

  it('leaves out a reply note the requester wrote on an owner row', async () => {
    const contributor = new HousingViewingsExportContributor(
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          // The requester declined the lister's counter-proposal.
          viewingRow({
            requesterId: 'requester-9',
            listerId: 'user-1',
            status: HousingViewingStatus.Declined,
            proposedBy: HousingViewingParty.Lister,
            responseNote: 'Found somewhere else',
          }),
          // The requester counter-proposed.
          viewingRow({
            id: 'viewing-2',
            requesterId: 'requester-9',
            listerId: 'user-1',
            proposedBy: HousingViewingParty.Requester,
            responseNote: 'Mornings are easier for me',
          }),
        ]),
      }),
    );

    const rows = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    expect(rows.map((row) => row.responseNote)).toEqual([null, null]);
  });
});
