import type { EntityManager } from 'typeorm';
import { dropCulturalTaskAssignmentsOfUser } from '../cultural-production/cultural-task-assignee-access';
import { dropLeadAssignmentsOfUser } from '../leads/lead-assignee-access';
import { UserRole } from '../users/entities/user.entity';
import {
  STAFF_ROLE_IDS,
  type StaffRoleId,
} from '../users/staff-roles.registry';
import {
  endLostStaffWorkspaceAccess,
  isStaffWorkspaceAccessEndedBy,
  type StaffAccessChange,
} from './staff-workspace-access-lost';
import { STAFF_WORKSPACE_IDS, type StaffWorkspaceId } from './staff-workspaces';

// Each hook is pinned by its own spec; here only which hooks run, in which
// order and with which arguments matters, so both are mocks.
jest.mock('../leads/lead-assignee-access', () => ({
  dropLeadAssignmentsOfUser: jest.fn(),
}));
jest.mock('../cultural-production/cultural-task-assignee-access', () => ({
  dropCulturalTaskAssignmentsOfUser: jest.fn(),
}));

const dropLeadAssignmentsMock = jest.mocked(dropLeadAssignmentsOfUser);
const dropCulturalTaskAssignmentsMock = jest.mocked(
  dropCulturalTaskAssignmentsOfUser,
);

const USER_ID = '00000000-0000-4000-8000-000000000001';
/** The hooks are mocks, so the manager only has to arrive unchanged. */
const manager = {} as EntityManager;

const EVERY_TIER: UserRole[] = [
  UserRole.Member,
  UserRole.Moderator,
  UserRole.Admin,
];

/** One hook run: which workspace's hook, with the arguments it received. */
interface HookCall {
  workspaceId: StaffWorkspaceId;
  hookArguments: Parameters<typeof dropLeadAssignmentsOfUser>;
}

let hookCalls: HookCall[] = [];

/** The two pinned tier-change triggers, written out as admin-members had them. */
function pinnedHooksForTierChange(
  fromTier: UserRole,
  toTier: UserRole,
): StaffWorkspaceId[] {
  const expectedHooks: StaffWorkspaceId[] = [];
  if (fromTier === UserRole.Admin && toTier !== UserRole.Admin) {
    expectedHooks.push('leads');
  }
  if (fromTier !== UserRole.Member && toTier === UserRole.Member) {
    expectedHooks.push('culturalProduction');
  }
  return expectedHooks;
}

/** The two pinned grant-revoke triggers, written out as admin-members had them. */
function pinnedHooksForGrantRevoke(
  grant: StaffRoleId,
  holderTier: UserRole,
): StaffWorkspaceId[] {
  const expectedHooks: StaffWorkspaceId[] = [];
  if (grant === 'music_manager_producer' && holderTier !== UserRole.Admin) {
    expectedHooks.push('leads');
  }
  if (
    (grant === 'cultural_producer' || grant === 'music_manager_producer') &&
    holderTier === UserRole.Member
  ) {
    expectedHooks.push('culturalProduction');
  }
  return expectedHooks;
}

/** How many hook runs a case table expects in all. */
function hookRunCountOf(
  cases: { expectedHooks: readonly StaffWorkspaceId[] }[],
): number {
  return cases.reduce(
    (runCount, caseRow) => runCount + caseRow.expectedHooks.length,
    0,
  );
}

const tierChangeCases = EVERY_TIER.flatMap((fromTier) =>
  EVERY_TIER.map((toTier) => ({
    fromTier,
    toTier,
    expectedHooks: pinnedHooksForTierChange(fromTier, toTier),
  })),
);

const grantRevokeCases = STAFF_ROLE_IDS.flatMap((grant) =>
  EVERY_TIER.map((holderTier) => ({
    grant,
    holderTier,
    expectedHooks: pinnedHooksForGrantRevoke(grant, holderTier),
  })),
);

/** Runs the dispatcher and asserts the hooks that ran, in order. */
async function expectHooksRunFor(
  change: StaffAccessChange,
  expectedHooks: readonly StaffWorkspaceId[],
): Promise<void> {
  await endLostStaffWorkspaceAccess(manager, USER_ID, change);
  const hookOrder = hookCalls.map((hookCall) => hookCall.workspaceId);
  expect(hookOrder).toEqual(expectedHooks);
  for (const hookCall of hookCalls) {
    expect(hookCall.hookArguments).toHaveLength(2);
    expect(hookCall.hookArguments[0]).toBe(manager);
    expect(hookCall.hookArguments[1]).toBe(USER_ID);
  }
  for (const workspaceId of STAFF_WORKSPACE_IDS) {
    const isAccessEnded = isStaffWorkspaceAccessEndedBy(workspaceId, change);
    expect(isAccessEnded).toBe(expectedHooks.includes(workspaceId));
  }
}

beforeEach(() => {
  hookCalls = [];
  dropLeadAssignmentsMock.mockReset();
  dropCulturalTaskAssignmentsMock.mockReset();
  dropLeadAssignmentsMock.mockImplementation((...hookArguments) => {
    hookCalls.push({ workspaceId: 'leads', hookArguments });
    return Promise.resolve([]);
  });
  dropCulturalTaskAssignmentsMock.mockImplementation((...hookArguments) => {
    hookCalls.push({ workspaceId: 'culturalProduction', hookArguments });
    return Promise.resolve([]);
  });
});

describe('endLostStaffWorkspaceAccess', () => {
  it('covers every tier pair and every grant on every tier', () => {
    expect(Object.values(UserRole)).toHaveLength(EVERY_TIER.length);
    expect(tierChangeCases).toHaveLength(9);
    expect(grantRevokeCases).toHaveLength(STAFF_ROLE_IDS.length * 3);
    expect(hookRunCountOf(tierChangeCases)).toBe(4);
    expect(hookRunCountOf(grantRevokeCases)).toBe(4);
  });

  it.each(tierChangeCases)('tier $fromTier to $toTier', async (tierCase) => {
    const { fromTier, toTier, expectedHooks } = tierCase;
    const change: StaffAccessChange = {
      kind: 'tierChanged',
      fromTier,
      toTier,
    };
    await expectHooksRunFor(change, expectedHooks);
  });

  it.each(grantRevokeCases)('$grant on $holderTier', async (grantCase) => {
    const { grant, holderTier, expectedHooks } = grantCase;
    const change: StaffAccessChange = {
      kind: 'grantRevoked',
      grant,
      holderTier,
    };
    await expectHooksRunFor(change, expectedHooks);
  });

  it('awaits each hook before the next one starts', async () => {
    let finishLeadsHook: () => void = () => undefined;
    const leadsHookResult = new Promise<string[]>((resolve) => {
      finishLeadsHook = () => resolve([]);
    });
    dropLeadAssignmentsMock.mockReturnValue(leadsHookResult);
    const dispatch = endLostStaffWorkspaceAccess(manager, USER_ID, {
      kind: 'tierChanged',
      fromTier: UserRole.Admin,
      toTier: UserRole.Member,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(dropLeadAssignmentsMock).toHaveBeenCalledTimes(1);
    expect(dropCulturalTaskAssignmentsMock).not.toHaveBeenCalled();
    finishLeadsHook();
    await dispatch;
    expect(dropCulturalTaskAssignmentsMock).toHaveBeenCalledTimes(1);
  });
});
