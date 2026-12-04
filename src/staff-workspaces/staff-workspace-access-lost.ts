import type { EntityManager } from 'typeorm';
import { dropCulturalTaskAssignmentsOfUser } from '../cultural-production/cultural-task-assignee-access';
import { dropLeadAssignmentsOfUser } from '../leads/lead-assignee-access';
import type { UserRole } from '../users/entities/user.entity';
import type { StaffRoleId } from '../users/staff-roles.registry';
import {
  grantOpensStaffWorkspace,
  STAFF_WORKSPACE_IDS,
  type StaffWorkspaceId,
  tierOpensStaffWorkspace,
} from './staff-workspaces';

/**
 * A change to what opens staff workspaces for one member: their account tier
 * moved, or one of their staff grants was revoked while they sit in
 * `holderTier`.
 */
export type StaffAccessChange =
  | { kind: 'tierChanged'; fromTier: UserRole; toTier: UserRole }
  | { kind: 'grantRevoked'; grant: StaffRoleId; holderTier: UserRole };

/**
 * What each workspace drops when a member loses access to it. The arrows read
 * the hook bindings at call time, so a test that mocks a hook module by path
 * reaches these calls too.
 */
const ACCESS_LOST_HOOKS: Record<
  StaffWorkspaceId,
  (manager: EntityManager, userId: string) => Promise<unknown>
> = {
  leads: (manager, userId) => dropLeadAssignmentsOfUser(manager, userId),
  culturalProduction: (manager, userId) =>
    dropCulturalTaskAssignmentsOfUser(manager, userId),
};

/**
 * Whether the change can end the member's access to the workspace. A tier
 * change ends it when the old tier opened the workspace and the new one does
 * not. A grant revoke ends it when the grant opened the workspace and the
 * holder's tier does not. A grant the member still holds can keep access
 * open; the hooks re-check that in SQL.
 */
export function isStaffWorkspaceAccessEndedBy(
  workspaceId: StaffWorkspaceId,
  change: StaffAccessChange,
): boolean {
  if (change.kind === 'tierChanged') {
    return (
      tierOpensStaffWorkspace(workspaceId, change.fromTier) &&
      !tierOpensStaffWorkspace(workspaceId, change.toTier)
    );
  }
  return (
    grantOpensStaffWorkspace(workspaceId, change.grant) &&
    !tierOpensStaffWorkspace(workspaceId, change.holderTier)
  );
}

/**
 * Runs the access-loss hook of every workspace the change ended, inside the
 * caller's transaction, one at a time in `STAFF_WORKSPACE_IDS` order. Each
 * hook re-checks access in its own SQL, so a member who keeps access through
 * another tier or grant keeps their assignments.
 */
export async function endLostStaffWorkspaceAccess(
  manager: EntityManager,
  userId: string,
  change: StaffAccessChange,
): Promise<void> {
  for (const workspaceId of STAFF_WORKSPACE_IDS) {
    if (isStaffWorkspaceAccessEndedBy(workspaceId, change)) {
      await ACCESS_LOST_HOOKS[workspaceId](manager, userId);
    }
  }
}
