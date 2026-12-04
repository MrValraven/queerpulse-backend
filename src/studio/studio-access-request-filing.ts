import { EntityManager } from 'typeorm';
import { fileFeatureAccessRequestForInvite } from '../feature-access-grants/feature-access-invite-filing';
import { STUDIO_ACCESS } from './studio-access.feature';

/**
 * Files the Studio access request of a member who asked to join from the
 * Studio page (contract 13). One row per member: `wants_to_release` reads
 * true when any join request redeemed by this invite came from the artist
 * call, and `is_from_invite` marks the row as filed for the member. A request
 * the member already filed stays as it is.
 */
export const FILE_STUDIO_ACCESS_REQUEST_SQL = STUDIO_ACCESS.sql.inviteFiling;

/**
 * Studio landing v2 (design 7.7): a member who asked to join from the Studio
 * page lands on the Waiting for Studio list the moment their account exists.
 * Called by `AuthService.createInvitedAccount` inside its signup transaction
 * (see `fileFeatureAccessRequestForInvite`), so the auth module imports no
 * Studio provider.
 */
export async function fileStudioAccessRequestForInvite(
  manager: EntityManager,
  inviteId: string,
  userId: string,
): Promise<void> {
  await fileFeatureAccessRequestForInvite(
    STUDIO_ACCESS,
    manager,
    inviteId,
    userId,
  );
}
