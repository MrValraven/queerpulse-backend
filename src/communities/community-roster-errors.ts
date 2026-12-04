import { NotFoundException } from '@nestjs/common';

/**
 * Reason codes for a roster route that names a member who cannot be acted
 * on. The community routes answer both causes with one code, so a roster
 * member probing a slug never learns whether an account exists. The staff
 * routes under `/admin/communities` tell the two causes apart.
 */

/** The member named is not on this community's roster (or, on a community
 *  route, has no active account). */
export const COMMUNITY_MEMBER_NOT_ON_ROSTER_CODE =
  'COMMUNITY_MEMBER_NOT_ON_ROSTER';

/** Staff routes only: no active account answers to the slug named (closed,
 *  suspended, banned or waiting to be deleted). */
export const COMMUNITY_MEMBER_ACCOUNT_INACTIVE_CODE =
  'COMMUNITY_MEMBER_ACCOUNT_INACTIVE';

/** The 404 for a member who is not on this community's roster. The message
 *  keeps the old wording, so a client that reads the sentence still works. */
export function communityMemberNotOnRosterError(): NotFoundException {
  return new NotFoundException({
    message: 'Member not found',
    code: COMMUNITY_MEMBER_NOT_ON_ROSTER_CODE,
  });
}

/** The staff 404 for a slug with no active account behind it. */
export function communityMemberAccountInactiveError(): NotFoundException {
  return new NotFoundException({
    message: 'Member not found',
    code: COMMUNITY_MEMBER_ACCOUNT_INACTIVE_CODE,
  });
}
