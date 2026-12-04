import { applyDecorators, UseGuards } from '@nestjs/common';
import { Roles } from '../auth/decorators/roles.decorator';
import { StaffRoles } from '../auth/decorators/staff-roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesOrStaffGuard } from '../auth/guards/roles-or-staff.guard';
import {
  STAFF_WORKSPACES,
  type StaffWorkspaceId,
  type StaffWorkspacePolicy,
} from './staff-workspaces';

/**
 * The guard of a staff workspace controller, read from its policy in
 * `STAFF_WORKSPACES`: `ActiveMemberGuard` then `RolesOrStaffGuard`, the
 * policy's tiers on `@Roles(...)` and its grants on `@StaffRoles(...)`.
 *
 * Class only. A method that narrows access still carries its own explicit
 * `@Roles(...)` plus an empty `@StaffRoles()`, so the class grants stay off
 * that method (see `RolesOrStaffGuard`).
 */
export function StaffWorkspaceGuard(
  workspaceId: StaffWorkspaceId,
): ClassDecorator {
  const policy: StaffWorkspacePolicy = STAFF_WORKSPACES[workspaceId];
  return applyDecorators(
    UseGuards(ActiveMemberGuard, RolesOrStaffGuard),
    Roles(...policy.tiers),
    StaffRoles(...policy.grants),
  );
}
