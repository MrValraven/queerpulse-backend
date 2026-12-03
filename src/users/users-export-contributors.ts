import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { UserStaffRole } from './entities/user-staff-role.entity';
import { User } from './entities/user.entity';

/**
 * `consent` -> `policyStatus`: the policy stamps kept on the member's `users`
 * row, as one object (null when the row is gone).
 *
 * `policyAcceptances` holds the append-only history, but it starts at ENG-498
 * and signup's Terms acceptance writes no row there. These columns are the
 * record for everything else: the 18+ attestation and the Terms revision it
 * was made against (signup), the guidelines agreement and its revision
 * (onboarding), the affirming housing pledge, and the historical under-18
 * disclosure stamp, which only an account suspended through that former route
 * carries. Each stamp is null when nothing is on record.
 */
@ExportContributor({ covers: [User] })
export class PolicyStatusExportContributor implements DataExportContribution {
  readonly category = 'consent';
  readonly archiveKey = 'policyStatus';

  constructor(
    @InjectRepository(User)
    private readonly users: Repository<User>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const user = await this.users.findOne({
      select: {
        id: true,
        termsVersion: true,
        ageAttestedAt: true,
        guidelinesVersion: true,
        guidelinesAcceptedAt: true,
        affirmingPledgeAcceptedAt: true,
        underAgeDisclosedAt: true,
      },
      where: { id: userId },
    });
    if (!user) return null;
    return {
      termsVersion: user.termsVersion,
      ageAttestedAt: isoOrNull(user.ageAttestedAt),
      guidelinesVersion: user.guidelinesVersion,
      guidelinesAcceptedAt: isoOrNull(user.guidelinesAcceptedAt),
      affirmingPledgeAcceptedAt: isoOrNull(user.affirmingPledgeAcceptedAt),
      underAgeDisclosedAt: isoOrNull(user.underAgeDisclosedAt),
    };
  }
}

/**
 * `profile` -> `staffRoles`: the staff roles the member holds and when each
 * was granted. The person who granted a role stays out.
 */
@ExportContributor({ covers: [UserStaffRole] })
export class StaffRolesExportContributor implements DataExportContribution {
  readonly category = 'profile';
  readonly archiveKey = 'staffRoles';

  constructor(
    @InjectRepository(UserStaffRole)
    private readonly staffRoles: Repository<UserStaffRole>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.staffRoles.find({
      select: { id: true, role: true, grantedAt: true },
      where: { userId },
      order: { grantedAt: 'ASC' },
    });
    return rows.map((staffRole) => ({
      id: staffRole.id,
      role: staffRole.role,
      grantedAt: staffRole.grantedAt.toISOString(),
    }));
  }
}
