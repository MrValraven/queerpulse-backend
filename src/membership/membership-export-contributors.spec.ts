import { Repository } from 'typeorm';
import { InvitesSentExportContributor } from './membership-export-contributors';

/** A repository stub exposing only the given finder methods. */
function repositoryWith<Entity extends object>(
  methods: Partial<Record<'find' | 'findOne', jest.Mock>>,
): Repository<Entity> {
  return methods as unknown as Repository<Entity>;
}

describe('InvitesSentExportContributor', () => {
  it('leaves the invite code and the invitee email out of the archive', async () => {
    const contributor = new InvitesSentExportContributor(
      repositoryWith({
        find: jest.fn().mockResolvedValue([
          {
            id: 'invite-1',
            inviterId: 'user-1',
            code: 'SECRET-CODE',
            email: 'friend@example.com',
            note: 'See you there',
            vouch: 'Known them for years',
            privateNote: 'Sam from the climbing gym',
            personal: true,
            status: 'accepted',
            acceptedBy: 'member-9',
            usedAt: new Date('2026-05-02T00:00:00.000Z'),
            expiresAt: null,
            createdAt: new Date('2026-05-01T00:00:00.000Z'),
          },
        ]),
      }),
    );

    const [row] = (await contributor.buildContribution('user-1')) as Record<
      string,
      unknown
    >[];

    // The private note is the member's own label, so it travels with them.
    expect(row).toMatchObject({
      vouch: 'Known them for years',
      privateNote: 'Sam from the climbing gym',
      acceptedByUserId: 'member-9',
      usedAt: '2026-05-02T00:00:00.000Z',
      expiresAt: null,
    });
    expect(JSON.stringify(row)).not.toContain('SECRET-CODE');
    expect(JSON.stringify(row)).not.toContain('friend@example.com');
  });
});
