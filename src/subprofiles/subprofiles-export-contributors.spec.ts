import { Repository } from 'typeorm';
import { SubprofileAddressHistory } from './entities/subprofile-address-history.entity';
import { PersonaAddressHistoryExportContributor } from './subprofiles-export-contributors';

const MEMBER_ID = 'user-1';

describe('PersonaAddressHistoryExportContributor', () => {
  let find: jest.Mock;
  let contributor: PersonaAddressHistoryExportContributor;

  beforeEach(() => {
    find = jest.fn().mockResolvedValue([]);
    contributor = new PersonaAddressHistoryExportContributor({
      find,
    } as unknown as Repository<SubprofileAddressHistory>);
  });

  it('rides on the subprofiles category under its own archive key', () => {
    expect(contributor.category).toBe('subprofiles');
    expect(contributor.archiveKey).toBe('personaAddressHistory');
  });

  it('reads only the addresses the member released, oldest first', async () => {
    await expect(contributor.buildContribution(MEMBER_ID)).resolves.toEqual([]);

    expect(find).toHaveBeenCalledWith({
      where: { previousUserId: MEMBER_ID },
      order: { movedAt: 'ASC' },
    });
  });

  it('writes each released address with its slug and the persona it forwards to', async () => {
    find.mockResolvedValueOnce([
      {
        id: 'address-1',
        previousUserId: MEMBER_ID,
        slug: 'night-shift',
        subprofileId: 'persona-1',
        movedAt: new Date('2026-07-01T08:00:00.000Z'),
      },
    ]);

    await expect(contributor.buildContribution(MEMBER_ID)).resolves.toEqual([
      {
        id: 'address-1',
        subprofileId: 'persona-1',
        slug: 'night-shift',
        movedAt: '2026-07-01T08:00:00.000Z',
      },
    ]);
  });
});
