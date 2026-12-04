import { RosterRole } from '../communities/entities/community-member.entity';
import { roleLabelFor } from './admin-trust-network-response';

describe('roleLabelFor', () => {
  it.each([
    [RosterRole.Owner, 'owner'],
    [RosterRole.CoOwner, 'co-owner'],
    [RosterRole.Mod, 'mod'],
    [RosterRole.Member, 'member'],
  ])('labels %s as %s', (role, label) => {
    expect(roleLabelFor(role)).toBe(label);
  });

  it('gives no label to a member in no community', () => {
    expect(roleLabelFor(null)).toBeNull();
  });
});
