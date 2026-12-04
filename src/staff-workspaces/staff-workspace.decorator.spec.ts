import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { STAFF_ROLES_KEY } from '../auth/decorators/staff-roles.decorator';
import { ActiveMemberGuard } from '../auth/guards/active-member.guard';
import { RolesOrStaffGuard } from '../auth/guards/roles-or-staff.guard';
import { UserRole } from '../users/entities/user.entity';
import { StaffWorkspaceGuard } from './staff-workspace.decorator';

@StaffWorkspaceGuard('leads')
class LeadsWorkspaceProbe {}

@StaffWorkspaceGuard('culturalProduction')
class CulturalProductionWorkspaceProbe {}

describe('StaffWorkspaceGuard', () => {
  it('puts the Leads policy on the class', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, LeadsWorkspaceProbe)).toEqual([
      ActiveMemberGuard,
      RolesOrStaffGuard,
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, LeadsWorkspaceProbe)).toEqual([
      UserRole.Admin,
    ]);
    expect(Reflect.getMetadata(STAFF_ROLES_KEY, LeadsWorkspaceProbe)).toEqual([
      'music_manager_producer',
    ]);
  });

  it('puts the Cultural Production policy on the class', () => {
    const probe = CulturalProductionWorkspaceProbe;
    expect(Reflect.getMetadata(GUARDS_METADATA, probe)).toEqual([
      ActiveMemberGuard,
      RolesOrStaffGuard,
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, probe)).toEqual([
      UserRole.Moderator,
      UserRole.Admin,
    ]);
    expect(Reflect.getMetadata(STAFF_ROLES_KEY, probe)).toEqual([
      'cultural_producer',
      'music_manager_producer',
    ]);
  });
});
