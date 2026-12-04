import { EntityManager } from 'typeorm';
import { FeatureAccess } from './feature-access';

/**
 * Files the access request of a member who asked to join from a feature's
 * page, the moment their account exists. One row per member, marked
 * `is_from_invite`; a request the member already filed stays as it is.
 *
 * Called by `AuthService.createInvitedAccount` inside its signup transaction,
 * right after the invite is claimed. Both sign-in paths (Google and email
 * code) pass through that method, and an approval invite keeps its id on
 * reissue, so `join_requests.invite_id` finds the join request that earned
 * it. A personal invite has no join request and files nothing. A plain
 * function over the caller's `EntityManager`, so the auth module imports no
 * feature provider.
 */
export async function fileFeatureAccessRequestForInvite(
  featureAccess: FeatureAccess,
  manager: Pick<EntityManager, 'query'>,
  inviteId: string,
  userId: string,
): Promise<void> {
  await manager.query(featureAccess.sql.inviteFiling, [inviteId, userId]);
}
