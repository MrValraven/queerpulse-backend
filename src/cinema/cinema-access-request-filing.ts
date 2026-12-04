import { EntityManager } from 'typeorm';
import { fileFeatureAccessRequestForInvite } from '../feature-access-grants/feature-access-invite-filing';
import { CINEMA_ACCESS } from './cinema-access.feature';

/**
 * Files the Cinema access request of a member who asked to join from the
 * Cinema page. One row per member, marked `is_from_invite` so staff see it
 * came from the invite. A member who already holds a grant files nothing, and
 * a request the member already filed stays as it is.
 */
export const FILE_CINEMA_ACCESS_REQUEST_SQL = CINEMA_ACCESS.sql.inviteFiling;

/**
 * Invite-time Cinema filing: a member who asked to join from the Cinema page
 * lands on the Cinema Waiting list the moment their account exists. Called by
 * `AuthService.createInvitedAccount` inside its signup transaction, right
 * after the Studio filing (see `fileFeatureAccessRequestForInvite`), so the
 * auth module imports no Cinema provider.
 */
export async function fileCinemaAccessRequestForInvite(
  manager: EntityManager,
  inviteId: string,
  userId: string,
): Promise<void> {
  await fileFeatureAccessRequestForInvite(
    CINEMA_ACCESS,
    manager,
    inviteId,
    userId,
  );
}
