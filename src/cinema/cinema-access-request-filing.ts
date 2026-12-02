import { EntityManager } from 'typeorm';
import { CINEMA_LANDING_JOIN_SOURCE } from './cinema.constants';

/**
 * Files the Cinema access request of a member who asked to join from the
 * Cinema page. One row per member, marked `is_from_invite` so staff see it
 * came from the invite. A member who already holds a grant files nothing, and
 * a request the member already filed stays as it is.
 */
export const FILE_CINEMA_ACCESS_REQUEST_SQL = `INSERT INTO "cinema_access_requests" ("user_id", "is_from_invite")
SELECT $2::uuid, true
  FROM "join_requests" "join_request"
 WHERE "join_request"."invite_id" = $1
   AND "join_request"."source" = '${CINEMA_LANDING_JOIN_SOURCE}'
   AND NOT EXISTS (SELECT 1 FROM "cinema_access_grants" "grant" WHERE "grant"."user_id" = $2::uuid)
HAVING count(*) > 0
ON CONFLICT ("user_id") DO NOTHING`;

/**
 * Invite-time Cinema filing: a member who asked to join from the Cinema page
 * lands on the Cinema Waiting list the moment their account exists.
 *
 * Called by `AuthService.createInvitedAccount` inside its signup transaction,
 * right after the Studio filing. Both sign-in paths (Google and email code)
 * pass through that method, and an approval invite keeps its id on reissue,
 * so `join_requests.invite_id` finds the join request that earned it. A
 * personal invite has no join request and files nothing. A plain function
 * over the caller's `EntityManager`, the shape of
 * `fileStudioAccessRequestForInvite`, so the auth module imports no Cinema
 * provider.
 */
export async function fileCinemaAccessRequestForInvite(
  manager: EntityManager,
  inviteId: string,
  userId: string,
): Promise<void> {
  await manager.query(FILE_CINEMA_ACCESS_REQUEST_SQL, [inviteId, userId]);
}
