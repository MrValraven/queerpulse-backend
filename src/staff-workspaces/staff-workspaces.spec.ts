import { UserRole } from '../users/entities/user.entity';
import {
  STAFF_ROLE_IDS,
  type StaffRoleId,
} from '../users/staff-roles.registry';
import {
  grantOpensStaffWorkspace,
  STAFF_WORKSPACE_IDS,
  STAFF_WORKSPACES,
  staffWorkspaceAccessSql,
  staffWorkspaceForbiddenDescription,
  staffWorkspaceGrantLockSql,
  staffWorkspaceLacksClause,
  type StaffWorkspaceId,
  tierOpensStaffWorkspace,
} from './staff-workspaces';

/** The pinned tiers of each workspace, written out by hand. */
const PINNED_TIERS: Record<StaffWorkspaceId, readonly UserRole[]> = {
  leads: [UserRole.Admin],
  culturalProduction: [UserRole.Moderator, UserRole.Admin],
};

/** The pinned grants of each workspace, written out by hand. */
const PINNED_GRANTS: Record<StaffWorkspaceId, readonly StaffRoleId[]> = {
  leads: ['music_manager_producer'],
  culturalProduction: ['cultural_producer', 'music_manager_producer'],
};

const EVERY_TIER: UserRole[] = [
  UserRole.Member,
  UserRole.Moderator,
  UserRole.Admin,
];

describe('STAFF_WORKSPACES', () => {
  it('lists the workspaces in hook order', () => {
    expect([...STAFF_WORKSPACE_IDS]).toEqual(['leads', 'culturalProduction']);
  });

  it('declares the pinned policy of every workspace', () => {
    expect(STAFF_WORKSPACES).toEqual({
      leads: {
        tiers: ['admin'],
        grants: ['music_manager_producer'],
      },
      culturalProduction: {
        tiers: ['moderator', 'admin'],
        grants: ['cultural_producer', 'music_manager_producer'],
      },
    });
  });

  it.each([...STAFF_WORKSPACE_IDS])('%s ends with Admin', (workspaceId) => {
    const tiers: readonly UserRole[] = STAFF_WORKSPACES[workspaceId].tiers;
    expect(tiers.length).toBeGreaterThan(0);
    expect(tiers[tiers.length - 1]).toBe(UserRole.Admin);
    expect(tiers.indexOf(UserRole.Admin)).toBe(tiers.length - 1);
  });

  it('grants only known staff roles', () => {
    for (const workspaceId of STAFF_WORKSPACE_IDS) {
      for (const grant of STAFF_WORKSPACES[workspaceId].grants) {
        expect(STAFF_ROLE_IDS).toContain(grant);
      }
    }
  });
});

describe('staffWorkspaceAccessSql', () => {
  it('renders the Leads access SQL byte for byte', () => {
    expect(staffWorkspaceAccessSql('leads')).toBe(
      `("staff"."role" = 'admin' OR EXISTS (SELECT 1 FROM "user_staff_roles" "staff_grant" WHERE "staff_grant"."user_id" = "staff"."id" AND "staff_grant"."role" = 'music_manager_producer'))`,
    );
  });

  it('renders the Cultural Production access SQL byte for byte', () => {
    expect(staffWorkspaceAccessSql('culturalProduction')).toBe(
      `("staff"."role" IN ('moderator', 'admin') OR EXISTS (SELECT 1 FROM "user_staff_roles" "staff_grant" WHERE "staff_grant"."user_id" = "staff"."id" AND "staff_grant"."role" IN ('cultural_producer', 'music_manager_producer')))`,
    );
  });
});

describe('staffWorkspaceGrantLockSql', () => {
  it('renders the Leads grant SQL byte for byte', () => {
    expect(staffWorkspaceGrantLockSql('leads')).toBe(
      `SELECT 1 FROM "user_staff_roles" WHERE "user_id" = $1 AND "role" = 'music_manager_producer' FOR SHARE`,
    );
  });

  it('renders the Cultural Production grant SQL byte for byte', () => {
    expect(staffWorkspaceGrantLockSql('culturalProduction')).toBe(
      `SELECT 1 FROM "user_staff_roles" WHERE "user_id" = $1 AND "role" IN ('cultural_producer', 'music_manager_producer') FOR SHARE`,
    );
  });
});

describe('tierOpensStaffWorkspace', () => {
  const tierCases = STAFF_WORKSPACE_IDS.flatMap((workspaceId) =>
    EVERY_TIER.map((tier) => ({
      workspaceId,
      tier,
      isOpening: PINNED_TIERS[workspaceId].includes(tier),
    })),
  );

  it('covers every tier of every workspace', () => {
    expect(Object.values(UserRole)).toHaveLength(EVERY_TIER.length);
    expect(tierCases).toHaveLength(6);
  });

  it.each(tierCases)('$workspaceId, $tier', (tierCase) => {
    const { workspaceId, tier, isOpening } = tierCase;
    expect(tierOpensStaffWorkspace(workspaceId, tier)).toBe(isOpening);
  });

  it('opens nothing for an unknown tier string', () => {
    for (const workspaceId of STAFF_WORKSPACE_IDS) {
      expect(tierOpensStaffWorkspace(workspaceId, 'owner')).toBe(false);
    }
  });
});

describe('grantOpensStaffWorkspace', () => {
  const grantCases = STAFF_WORKSPACE_IDS.flatMap((workspaceId) =>
    STAFF_ROLE_IDS.map((grant) => ({
      workspaceId,
      grant,
      isOpening: PINNED_GRANTS[workspaceId].includes(grant),
    })),
  );

  it('covers every staff role of every workspace', () => {
    const openingCases = grantCases.filter((grantCase) => grantCase.isOpening);
    expect(grantCases).toHaveLength(STAFF_ROLE_IDS.length * 2);
    expect(openingCases).toHaveLength(3);
  });

  it.each(grantCases)('$workspaceId, $grant', (grantCase) => {
    const { workspaceId, grant, isOpening } = grantCase;
    expect(grantOpensStaffWorkspace(workspaceId, grant)).toBe(isOpening);
  });

  it('opens nothing for an unknown grant string', () => {
    for (const workspaceId of STAFF_WORKSPACE_IDS) {
      expect(grantOpensStaffWorkspace(workspaceId, 'admin')).toBe(false);
    }
  });
});

describe('staffWorkspaceForbiddenDescription', () => {
  it('renders the Leads 403 text byte for byte', () => {
    expect(staffWorkspaceForbiddenDescription('leads')).toBe(
      'Requires the admin tier or the music_manager_producer staff grant.',
    );
  });

  it('renders the Cultural Production 403 text byte for byte', () => {
    expect(staffWorkspaceForbiddenDescription('culturalProduction')).toBe(
      'Requires the moderator or admin tier, or the cultural_producer or music_manager_producer staff grant.',
    );
  });

  it.each([...STAFF_WORKSPACE_IDS])(
    '%s text names every tier and every grant of its policy',
    (workspaceId) => {
      const text = staffWorkspaceForbiddenDescription(workspaceId);
      for (const tier of STAFF_WORKSPACES[workspaceId].tiers) {
        expect(text).toContain(tier);
      }
      for (const grant of STAFF_WORKSPACES[workspaceId].grants) {
        expect(text).toContain(grant);
      }
    },
  );
});

describe('staffWorkspaceLacksClause', () => {
  it('renders the Leads tail with its single grant named', () => {
    expect(staffWorkspaceLacksClause('leads')).toBe(
      'the caller lacks the admin tier and the music_manager_producer staff grant.',
    );
  });

  it('renders the Cultural Production tail byte for byte', () => {
    expect(staffWorkspaceLacksClause('culturalProduction')).toBe(
      'the caller lacks the moderator or admin tier and both staff grants.',
    );
  });

  it.each([...STAFF_WORKSPACE_IDS])(
    '%s tail names every tier of its policy',
    (workspaceId) => {
      const text = staffWorkspaceLacksClause(workspaceId);
      for (const tier of STAFF_WORKSPACES[workspaceId].tiers) {
        expect(text).toContain(tier);
      }
    },
  );
});
