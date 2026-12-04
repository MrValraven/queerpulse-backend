import { UserRole } from '../users/entities/user.entity';
import type { StaffRoleId } from '../users/staff-roles.registry';

/**
 * Staff workspaces: the admin pages a staff tier or an additive staff grant
 * opens (Leads, Cultural Production). Each workspace declares its access
 * policy once here, and two adapters read it:
 *   - the guard decorator (`StaffWorkspaceGuard` in
 *     `staff-workspace.decorator.ts`) puts the tiers on `@Roles(...)` and the
 *     grants on `@StaffRoles(...)` for `RolesOrStaffGuard`;
 *   - the assignee SQL (`staffWorkspaceAccessSql`,
 *     `staffWorkspaceGrantLockSql`) reads the same lists inside the staff
 *     picker, the assign route and the access-loss hooks.
 * `staff-workspace-access-lost.ts` decides which workspaces a tier change or
 * a grant revoke closes.
 *
 * This file is a leaf: it imports only the user tier enum and the staff role
 * type, so the eligibility files can import it with no require cycle.
 *
 * A third adapter renders the policy as Swagger text
 * (`staffWorkspaceForbiddenDescription`, `staffWorkspaceLacksClause`), so the
 * 403 descriptions on the workspace controllers follow a policy edit.
 *
 * Adding a workspace: add its id to `STAFF_WORKSPACE_IDS`, its policy to
 * `STAFF_WORKSPACES`, put `@StaffWorkspaceGuard(id)` on its controller and an
 * access-loss hook in `staff-workspace-access-lost.ts`. Its controller takes
 * its `@ApiForbiddenResponse` text from `staffWorkspaceForbiddenDescription(id)`.
 */

/** Every staff workspace, in the order the access-loss hooks run. */
export const STAFF_WORKSPACE_IDS = ['leads', 'culturalProduction'] as const;
/** One of the staff workspaces. */
export type StaffWorkspaceId = (typeof STAFF_WORKSPACE_IDS)[number];

/**
 * Who opens a workspace: the account tiers that open it, and the staff grants
 * that open it below those tiers. The tier list must end with Admin: the
 * guard treats Admin as holding every grant, and the SQL has no such rule, so
 * Admin on the list keeps the two in agreement.
 */
export interface StaffWorkspacePolicy {
  readonly tiers: readonly [
    ...Exclude<UserRole, UserRole.Admin>[],
    UserRole.Admin,
  ];
  readonly grants: readonly [StaffRoleId, ...StaffRoleId[]];
}

/** The access policy of every staff workspace. */
export const STAFF_WORKSPACES = {
  leads: {
    tiers: [UserRole.Admin],
    grants: ['music_manager_producer'],
  },
  culturalProduction: {
    tiers: [UserRole.Moderator, UserRole.Admin],
    grants: ['cultural_producer', 'music_manager_producer'],
  },
} as const satisfies Record<StaffWorkspaceId, StaffWorkspacePolicy>;

/** The policy of one workspace, widened to the shared interface. */
function policyOf(workspaceId: StaffWorkspaceId): StaffWorkspacePolicy {
  return STAFF_WORKSPACES[workspaceId];
}

/** Whether this account tier opens the workspace on its own. */
export function tierOpensStaffWorkspace(
  workspaceId: StaffWorkspaceId,
  tier: UserRole | string,
): boolean {
  const openingTiers: readonly string[] = policyOf(workspaceId).tiers;
  return openingTiers.includes(tier);
}

/** Whether this staff grant opens the workspace below its tiers. */
export function grantOpensStaffWorkspace(
  workspaceId: StaffWorkspaceId,
  grant: string,
): boolean {
  const openingGrants: readonly string[] = policyOf(workspaceId).grants;
  return openingGrants.includes(grant);
}

/**
 * The SQL match for a list of literals, in declared order: one value renders
 * `= 'value'`, several render `IN ('first', 'second')`.
 */
function sqlMatchOf(values: readonly string[]): string {
  const quotedValues = values.map((value) => `'${value}'`);
  return quotedValues.length === 1
    ? `= ${quotedValues.join('')}`
    : `IN (${quotedValues.join(', ')})`;
}

/**
 * Has access to the workspace: the `users` row aliased `"staff"` is in one of
 * its tiers or holds one of its grants.
 */
export function staffWorkspaceAccessSql(workspaceId: StaffWorkspaceId): string {
  const policy = policyOf(workspaceId);
  return `("staff"."role" ${sqlMatchOf(policy.tiers)} OR EXISTS (SELECT 1 FROM "user_staff_roles" "staff_grant" WHERE "staff_grant"."user_id" = "staff"."id" AND "staff_grant"."role" ${sqlMatchOf(policy.grants)}))`;
}

/**
 * `$1` the user id. One row per grant the person holds that opens the
 * workspace, each under a share lock, so a concurrent grant revoke waits for
 * the caller's transaction to commit.
 */
export function staffWorkspaceGrantLockSql(
  workspaceId: StaffWorkspaceId,
): string {
  return `SELECT 1 FROM "user_staff_roles" WHERE "user_id" = $1 AND "role" ${sqlMatchOf(policyOf(workspaceId).grants)} FOR SHARE`;
}

/**
 * A list of words in prose: `a`, `a or b`, `a, b or c`. An empty list renders
 * as an empty string, which no workspace policy produces.
 */
function orListOf(words: readonly string[]): string {
  const leadingWords = words.slice(0, -1);
  const [lastWord = ''] = words.slice(-1);
  return leadingWords.length === 0
    ? lastWord
    : `${leadingWords.join(', ')} or ${lastWord}`;
}

/** The tiers of a workspace in prose, lowercased: `the moderator or admin tier`. */
function tiersPhraseOf(workspaceId: StaffWorkspaceId): string {
  return `the ${orListOf(policyOf(workspaceId).tiers)} tier`;
}

/**
 * The Swagger 403 text of a workspace controller, read from its policy:
 * `Requires the admin tier or the x staff grant.` for one tier and one grant,
 * and a comma before the second half when either list has several entries
 * (`Requires the moderator or admin tier, or the x or y staff grant.`).
 */
export function staffWorkspaceForbiddenDescription(
  workspaceId: StaffWorkspaceId,
): string {
  const policy = policyOf(workspaceId);
  const hasSeveralEntries = policy.tiers.length > 1 || policy.grants.length > 1;
  const separator = hasSeveralEntries ? ', or ' : ' or ';
  return `Requires ${tiersPhraseOf(workspaceId)}${separator}the ${orListOf(policy.grants)} staff grant.`;
}

/**
 * The tail of a route's 403 text for a caller with no workspace access, read
 * from the policy: `the caller lacks the moderator or admin tier and both
 * staff grants.` Two grants read `both staff grants`, one reads `the x staff
 * grant` and more read `all N staff grants`.
 */
export function staffWorkspaceLacksClause(
  workspaceId: StaffWorkspaceId,
): string {
  const grants = policyOf(workspaceId).grants;
  let grantsPhrase = `the ${grants[0]} staff grant`;
  if (grants.length === 2) {
    grantsPhrase = 'both staff grants';
  } else if (grants.length > 2) {
    grantsPhrase = `all ${grants.length} staff grants`;
  }
  return `the caller lacks ${tiersPhraseOf(workspaceId)} and ${grantsPhrase}.`;
}
