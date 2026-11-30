import { Repository } from 'typeorm';
import { isAdminOrHoldsStaffRole } from '../auth/staff-grant-access';
import { UserRole } from '../users/entities/user.entity';
import { UserStaffRole } from '../users/entities/user-staff-role.entity';

/**
 * Whether the caller sits in the Moderator or Admin tier, read from the
 * account role alone (no query). Both tiers maintain Cinema and are never
 * held to a Cinema access grant.
 */
export function isCinemaModerator(caller: { role: string }): boolean {
  const role = caller.role as UserRole;
  return role === UserRole.Moderator || role === UserRole.Admin;
}

/**
 * Whether the caller may maintain Cinema: a Moderator or an Admin (answered
 * without a query) or a holder of the `editorial` staff grant (one indexed
 * lookup). Surfaces outside a guard, such as the caption presign inside the
 * shared upload route, ask this same question.
 */
export async function canMaintainCinema(
  staffRoles: Repository<UserStaffRole>,
  caller: { userId: string; role: string },
): Promise<boolean> {
  if (isCinemaModerator(caller)) return true;
  return isAdminOrHoldsStaffRole(staffRoles, caller, ['editorial']);
}
