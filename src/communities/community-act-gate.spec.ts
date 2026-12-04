import { HttpException } from '@nestjs/common';
import {
  type CommunityAct,
  COMMUNITY_ACTS,
  decideCommunityAct,
  enforceCommunityAct,
  isCommunityOwnerOfRecord,
  isRoleInTier,
  ROSTER_TIER_ROLES,
} from './community-act-gate';
import { RosterRole } from './entities/community-member.entity';
import { AccessTier } from './entities/community.entity';

/**
 * Pins the gate's answers act by act. Every expectation is written out by
 * hand from the call sites the acts replaced, so a change to a row in
 * `COMMUNITY_ACTS` fails here until the pin moves with it.
 *
 * An outcome is `'allowed'` or `'<status> <code>'`.
 */

interface Situation {
  accessTier?: AccessTier;
  isArchived?: boolean;
  isFrozen?: boolean;
  isTakenDown?: boolean;
  role: RosterRole | null;
}

const ARCHIVED_AT = new Date('2026-01-01T00:00:00Z');
const FROZEN_AT = new Date('2026-01-02T00:00:00Z');

async function outcomeOf(
  act: CommunityAct,
  situation: Situation,
): Promise<string> {
  try {
    await enforceCommunityAct(act, {
      community: {
        accessTier: situation.accessTier ?? AccessTier.Request,
        archivedAt: situation.isArchived ? ARCHIVED_AT : null,
        frozenAt: situation.isFrozen ? FROZEN_AT : null,
      },
      role: situation.role,
      isTakenDown: () => Promise.resolve(situation.isTakenDown ?? false),
    });
    return 'allowed';
  } catch (error) {
    if (!(error instanceof HttpException)) throw error;
    const body = error.getResponse() as { code: string };
    return `${error.getStatus()} ${body.code}`;
  }
}

const ALLOWED = 'allowed';
const ROSTER_ONLY = '403 COMMUNITY_ROSTER_MEMBERSHIP_REQUIRED';
const STAFF_ROLE = '403 COMMUNITY_STAFF_ROLE_REQUIRED';
const NOT_FOUND = '404 COMMUNITY_NOT_FOUND';
const TAKEN_DOWN = '403 COMMUNITY_TAKEN_DOWN';
const ARCHIVED = '409 COMMUNITY_ARCHIVED';
const FROZEN = '403 COMMUNITY_UNDER_REVIEW_FROZEN';

const EVERY_ACT = Object.keys(COMMUNITY_ACTS) as CommunityAct[];

describe('ROSTER_TIER_ROLES', () => {
  it('holds the three roster tiers', () => {
    expect(ROSTER_TIER_ROLES).toEqual({
      member: [
        RosterRole.Owner,
        RosterRole.CoOwner,
        RosterRole.Mod,
        RosterRole.Member,
      ],
      staff: [RosterRole.Owner, RosterRole.CoOwner, RosterRole.Mod],
      ownerLevel: [RosterRole.Owner, RosterRole.CoOwner],
    });
  });

  it('puts no role in any tier', () => {
    expect(isRoleInTier(null, 'member')).toBe(false);
    expect(isRoleInTier(undefined, 'member')).toBe(false);
    expect(isRoleInTier(RosterRole.Mod, 'ownerLevel')).toBe(false);
    expect(isRoleInTier(RosterRole.CoOwner, 'ownerLevel')).toBe(true);
  });
});

describe('enforceCommunityAct: who may act', () => {
  // [act, off the roster, member, mod, co-owner, owner]
  const ROLE_PINS: [CommunityAct, string, string, string, string, string][] = [
    ['readAsMember', ROSTER_ONLY, ALLOWED, ALLOWED, ALLOWED, ALLOWED],
    ['actAsMember', ROSTER_ONLY, ALLOWED, ALLOWED, ALLOWED, ALLOWED],
    ['manageAsStaff', STAFF_ROLE, STAFF_ROLE, ALLOWED, ALLOWED, ALLOWED],
    ['readAsStaff', STAFF_ROLE, STAFF_ROLE, ALLOWED, ALLOWED, ALLOWED],
    [
      'governAsOwnerLevel',
      ROSTER_ONLY,
      '403 COMMUNITY_OWNER_LEVEL_REQUIRED',
      '403 COMMUNITY_OWNER_LEVEL_REQUIRED',
      ALLOWED,
      ALLOWED,
    ],
    ['speakForCommunity', STAFF_ROLE, STAFF_ROLE, ALLOWED, ALLOWED, ALLOWED],
    ['moderateCommunity', STAFF_ROLE, STAFF_ROLE, ALLOWED, ALLOWED, ALLOWED],
    [
      'freezeCommunity',
      '403 COMMUNITY_FREEZE_STAFF_ONLY',
      '403 COMMUNITY_FREEZE_STAFF_ONLY',
      ALLOWED,
      ALLOWED,
      ALLOWED,
    ],
    [
      'unfreezeCommunity',
      '403 COMMUNITY_UNFREEZE_STAFF_ONLY',
      '403 COMMUNITY_UNFREEZE_STAFF_ONLY',
      ALLOWED,
      ALLOWED,
      ALLOWED,
    ],
    ['joinTheBoard', ROSTER_ONLY, ALLOWED, ALLOWED, ALLOWED, ALLOWED],
    ['contributeToBoard', ROSTER_ONLY, ALLOWED, ALLOWED, ALLOWED, ALLOWED],
    ['editOnBoard', ROSTER_ONLY, ALLOWED, ALLOWED, ALLOWED, ALLOWED],
    ['retractFromBoard', ROSTER_ONLY, ALLOWED, ALLOWED, ALLOWED, ALLOWED],
    [
      'readBoardReports',
      ROSTER_ONLY,
      '403 COMMUNITY_REPORTS_STAFF_ONLY',
      ALLOWED,
      ALLOWED,
      ALLOWED,
    ],
    ['contributeToForum', ROSTER_ONLY, ALLOWED, ALLOWED, ALLOWED, ALLOWED],
  ];

  it('pins every act', () => {
    expect(ROLE_PINS.map(([act]) => act).sort()).toEqual([...EVERY_ACT].sort());
  });

  it.each(ROLE_PINS)(
    '%s answers off roster %s, member %s, mod %s, co-owner %s, owner %s',
    async (act, offRoster, member, mod, coOwner, owner) => {
      expect(await outcomeOf(act, { role: null })).toBe(offRoster);
      expect(await outcomeOf(act, { role: RosterRole.Member })).toBe(member);
      expect(await outcomeOf(act, { role: RosterRole.Mod })).toBe(mod);
      expect(await outcomeOf(act, { role: RosterRole.CoOwner })).toBe(coOwner);
      expect(await outcomeOf(act, { role: RosterRole.Owner })).toBe(owner);
    },
  );

  it.each(EVERY_ACT)(
    '%s answers a private outsider with the unknown-slug 404',
    async (act) => {
      expect(
        await outcomeOf(act, { accessTier: AccessTier.Private, role: null }),
      ).toBe(NOT_FOUND);
    },
  );

  it.each(EVERY_ACT)(
    '%s answers a role of undefined as no role',
    async (act) => {
      const situation = { accessTier: AccessTier.Private, role: null };
      expect(
        await outcomeOf(act, {
          ...situation,
          role: undefined as unknown as null,
        }),
      ).toBe(await outcomeOf(act, situation));
    },
  );
});

describe('enforceCommunityAct: archive, freeze and takedown', () => {
  // [act, a role that passes, archived, frozen, taken down]
  // Every column is answered to the role named in the row: a plain member on
  // the member acts, staff on the staff acts (see the exemptions below).
  const STATE_PINS: [CommunityAct, RosterRole, string, string, string][] = [
    ['readAsMember', RosterRole.Member, ALLOWED, ALLOWED, ALLOWED],
    ['actAsMember', RosterRole.Member, ALLOWED, ALLOWED, ALLOWED],
    ['manageAsStaff', RosterRole.Mod, ARCHIVED, ALLOWED, TAKEN_DOWN],
    ['readAsStaff', RosterRole.Mod, ALLOWED, ALLOWED, ALLOWED],
    ['governAsOwnerLevel', RosterRole.CoOwner, ARCHIVED, ALLOWED, TAKEN_DOWN],
    ['speakForCommunity', RosterRole.Mod, ARCHIVED, ALLOWED, TAKEN_DOWN],
    ['moderateCommunity', RosterRole.Mod, ARCHIVED, ALLOWED, TAKEN_DOWN],
    ['freezeCommunity', RosterRole.Mod, ALLOWED, ALLOWED, TAKEN_DOWN],
    ['unfreezeCommunity', RosterRole.Mod, ALLOWED, ALLOWED, TAKEN_DOWN],
    ['joinTheBoard', RosterRole.Member, ALLOWED, ALLOWED, ALLOWED],
    ['contributeToBoard', RosterRole.Member, ARCHIVED, FROZEN, NOT_FOUND],
    ['editOnBoard', RosterRole.Member, ARCHIVED, ALLOWED, NOT_FOUND],
    ['retractFromBoard', RosterRole.Member, ARCHIVED, ALLOWED, ALLOWED],
    ['readBoardReports', RosterRole.Mod, ALLOWED, ALLOWED, ALLOWED],
    ['contributeToForum', RosterRole.Member, ARCHIVED, FROZEN, NOT_FOUND],
  ];

  it('pins every act', () => {
    expect(STATE_PINS.map(([act]) => act).sort()).toEqual(
      [...EVERY_ACT].sort(),
    );
  });

  it.each(STATE_PINS)(
    '%s as %s answers archived %s, frozen %s, taken down %s',
    async (act, role, archived, frozen, takenDown) => {
      expect(await outcomeOf(act, { role, isArchived: true })).toBe(archived);
      expect(await outcomeOf(act, { role, isFrozen: true })).toBe(frozen);
      expect(await outcomeOf(act, { role, isTakenDown: true })).toBe(takenDown);
    },
  );

  it('lets staff contribute to a frozen or taken-down board', async () => {
    for (const role of ROSTER_TIER_ROLES.staff) {
      expect(
        await outcomeOf('contributeToBoard', { role, isFrozen: true }),
      ).toBe(ALLOWED);
      expect(
        await outcomeOf('contributeToBoard', { role, isTakenDown: true }),
      ).toBe(ALLOWED);
    }
  });

  it('refuses staff a write on an archived board', async () => {
    expect(
      await outcomeOf('contributeToBoard', {
        role: RosterRole.Owner,
        isArchived: true,
      }),
    ).toBe(ARCHIVED);
  });
});

const STAFF_ACTS_CLOSED_WHEN_TAKEN_DOWN: CommunityAct[] = [
  'manageAsStaff',
  'speakForCommunity',
  'moderateCommunity',
  'freezeCommunity',
  'unfreezeCommunity',
];

describe('enforceCommunityAct: R3-09, takedown is answered first', () => {
  const STAFF_TIER_ACTS: CommunityAct[] = [
    'manageAsStaff',
    'speakForCommunity',
    'moderateCommunity',
    'readAsStaff',
  ];

  it.each(STAFF_TIER_ACTS)(
    '%s answers a plain member of a taken-down community with the 404',
    async (act) => {
      expect(
        await outcomeOf(act, {
          accessTier: AccessTier.Public,
          isTakenDown: true,
          role: RosterRole.Member,
        }),
      ).toBe(NOT_FOUND);
    },
  );

  it.each(STAFF_TIER_ACTS)(
    '%s answers a caller off the roster of a taken-down community with the 404',
    async (act) => {
      expect(
        await outcomeOf(act, {
          accessTier: AccessTier.Public,
          isTakenDown: true,
          role: null,
        }),
      ).toBe(NOT_FOUND);
    },
  );
});

describe('enforceCommunityAct: D3, nobody speaks for a taken-down community', () => {
  it.each(STAFF_ACTS_CLOSED_WHEN_TAKEN_DOWN)(
    '%s answers every staff role with COMMUNITY_TAKEN_DOWN',
    async (act) => {
      for (const role of ROSTER_TIER_ROLES.staff) {
        expect(await outcomeOf(act, { isTakenDown: true, role })).toBe(
          TAKEN_DOWN,
        );
      }
    },
  );

  it('answers the owner-level roles of governAsOwnerLevel with COMMUNITY_TAKEN_DOWN', async () => {
    for (const role of ROSTER_TIER_ROLES.ownerLevel) {
      expect(
        await outcomeOf('governAsOwnerLevel', { isTakenDown: true, role }),
      ).toBe(TAKEN_DOWN);
    }
  });

  it.each(['readAsStaff', 'contributeToBoard'] as CommunityAct[])(
    '%s still lets every staff role through',
    async (act) => {
      for (const role of ROSTER_TIER_ROLES.staff) {
        expect(await outcomeOf(act, { isTakenDown: true, role })).toBe(ALLOWED);
      }
    },
  );
});

describe('enforceCommunityAct: D4, one sentence off the staff tier', () => {
  it.each([
    'speakForCommunity',
    'manageAsStaff',
    'moderateCommunity',
  ] as CommunityAct[])(
    '%s answers a caller off the roster and a plain member alike',
    async (act) => {
      expect(
        await outcomeOf(act, { accessTier: AccessTier.Public, role: null }),
      ).toBe(STAFF_ROLE);
      expect(
        await outcomeOf(act, {
          accessTier: AccessTier.Public,
          role: RosterRole.Member,
        }),
      ).toBe(STAFF_ROLE);
    },
  );
});

describe('enforceCommunityAct: D1, an archived community is read-only', () => {
  it.each([
    'manageAsStaff',
    'speakForCommunity',
    'moderateCommunity',
    'contributeToForum',
  ] as CommunityAct[])('%s answers every staff role with 409', async (act) => {
    for (const role of ROSTER_TIER_ROLES.staff) {
      expect(await outcomeOf(act, { isArchived: true, role })).toBe(ARCHIVED);
    }
  });

  it('answers the owner-level roles of governAsOwnerLevel with 409', async () => {
    for (const role of ROSTER_TIER_ROLES.ownerLevel) {
      expect(
        await outcomeOf('governAsOwnerLevel', { isArchived: true, role }),
      ).toBe(ARCHIVED);
    }
  });

  it('lets staff read an archived community through readAsStaff', async () => {
    for (const role of ROSTER_TIER_ROLES.staff) {
      expect(await outcomeOf('readAsStaff', { isArchived: true, role })).toBe(
        ALLOWED,
      );
    }
  });
});

describe('enforceCommunityAct: contributeToForum', () => {
  it('refuses a plain member of a frozen community', async () => {
    expect(
      await outcomeOf('contributeToForum', {
        isFrozen: true,
        role: RosterRole.Member,
      }),
    ).toBe(FROZEN);
  });

  it('lets staff open a thread in a frozen community', async () => {
    for (const role of ROSTER_TIER_ROLES.staff) {
      expect(
        await outcomeOf('contributeToForum', { isFrozen: true, role }),
      ).toBe(ALLOWED);
    }
  });
});

describe('decideCommunityAct: check order', () => {
  const baseFacts = {
    accessTier: AccessTier.Request,
    isArchived: false,
    isFrozen: false,
    isTakenDown: false,
    role: RosterRole.Member as RosterRole | null,
  };

  it('answers takedown ahead of the private outsider', () => {
    expect(
      decideCommunityAct('contributeToBoard', {
        ...baseFacts,
        accessTier: AccessTier.Private,
        isTakenDown: true,
        role: null,
      }),
    ).toEqual({ isAllowed: false, reason: 'takenDown' });
  });

  it('answers no role ahead of archive and freeze', () => {
    expect(
      decideCommunityAct('contributeToBoard', {
        ...baseFacts,
        isArchived: true,
        isFrozen: true,
        role: null,
      }),
    ).toEqual({ isAllowed: false, reason: 'noRole' });
  });

  it('answers below tier ahead of archive', () => {
    expect(
      decideCommunityAct('readBoardReports', {
        ...baseFacts,
        isArchived: true,
      }),
    ).toEqual({ isAllowed: false, reason: 'belowTier' });
  });

  it('answers archive ahead of freeze', () => {
    expect(
      decideCommunityAct('contributeToBoard', {
        ...baseFacts,
        isArchived: true,
        isFrozen: true,
      }),
    ).toEqual({ isAllowed: false, reason: 'archived' });
  });

  it('answers takedown ahead of below tier (R3-09)', () => {
    expect(
      decideCommunityAct('manageAsStaff', {
        ...baseFacts,
        isTakenDown: true,
      }),
    ).toEqual({ isAllowed: false, reason: 'takenDown' });
  });

  it('answers takedown for staff ahead of archive on a closedToAll act', () => {
    expect(
      decideCommunityAct('speakForCommunity', {
        ...baseFacts,
        isArchived: true,
        isTakenDown: true,
        role: RosterRole.Owner,
      }),
    ).toEqual({ isAllowed: false, reason: 'takenDownForStaff' });
  });

  it('returns the role it allowed', () => {
    expect(
      decideCommunityAct('manageAsStaff', {
        ...baseFacts,
        role: RosterRole.CoOwner,
      }),
    ).toEqual({ isAllowed: true, role: RosterRole.CoOwner });
  });
});

describe('enforceCommunityAct: reads', () => {
  it('reads takedown only for a non-staff caller of an act that hides it', async () => {
    const isTakenDown = jest.fn(() => Promise.resolve(false));
    const community = { accessTier: AccessTier.Request, archivedAt: null };
    const openCommunity = { ...community, frozenAt: null };

    await enforceCommunityAct('contributeToBoard', {
      community: openCommunity,
      role: RosterRole.Mod,
      isTakenDown,
    });
    await enforceCommunityAct('retractFromBoard', {
      community,
      role: RosterRole.Member,
      isTakenDown,
    });
    expect(isTakenDown).not.toHaveBeenCalled();

    await enforceCommunityAct('editOnBoard', {
      community,
      role: RosterRole.Member,
      isTakenDown,
    });
    expect(isTakenDown).toHaveBeenCalledTimes(1);
  });

  it('reads takedown for staff on a closedToAll act only', async () => {
    const isTakenDown = jest.fn(() => Promise.resolve(false));
    const community = {
      accessTier: AccessTier.Request,
      archivedAt: null,
      frozenAt: null,
    };

    await enforceCommunityAct('readAsStaff', {
      community,
      role: RosterRole.Owner,
      isTakenDown,
    });
    await enforceCommunityAct('contributeToBoard', {
      community,
      role: RosterRole.Mod,
      isTakenDown,
    });
    expect(isTakenDown).not.toHaveBeenCalled();

    await enforceCommunityAct('manageAsStaff', {
      community,
      role: RosterRole.Owner,
      isTakenDown,
    });
    expect(isTakenDown).toHaveBeenCalledTimes(1);
  });

  it('refuses to run an act without a field its row checks', async () => {
    await expect(
      enforceCommunityAct('editOnBoard', {
        community: { accessTier: AccessTier.Request, archivedAt: null },
        role: RosterRole.Member,
      }),
    ).rejects.toThrow('needs the takedown state');
    await expect(
      enforceCommunityAct('manageAsStaff', {
        community: { accessTier: AccessTier.Request, archivedAt: null },
        role: RosterRole.Owner,
      }),
    ).rejects.toThrow('needs the takedown state');
    await expect(
      enforceCommunityAct('retractFromBoard', {
        community: { accessTier: AccessTier.Request },
        role: RosterRole.Member,
      }),
    ).rejects.toThrow("needs the community's archivedAt");
    await expect(
      enforceCommunityAct('contributeToBoard', {
        community: { accessTier: AccessTier.Request, archivedAt: null },
        role: RosterRole.Member,
        isTakenDown: () => Promise.resolve(false),
      }),
    ).rejects.toThrow("needs the community's frozenAt");
  });

  it('runs an act that checks neither field on a narrow read', async () => {
    await expect(
      enforceCommunityAct('readBoardReports', {
        community: { accessTier: AccessTier.Request },
        role: RosterRole.Owner,
      }),
    ).resolves.toBe(RosterRole.Owner);
  });
});

// R3-11: the owner-only tier reads `Community.ownerId`, the owner of record.
describe('isCommunityOwnerOfRecord', () => {
  it('is true for the owner of record', () => {
    expect(isCommunityOwnerOfRecord({ ownerId: 'owner-1' }, 'owner-1')).toBe(
      true,
    );
  });

  it('is false for anyone else, a co-owner included', () => {
    expect(isCommunityOwnerOfRecord({ ownerId: 'owner-1' }, 'co-owner-1')).toBe(
      false,
    );
  });

  it('is false for everyone on an ownerless community', () => {
    expect(isCommunityOwnerOfRecord({ ownerId: null }, 'owner-1')).toBe(false);
  });

  it("admits the parent's owner only when the parent is passed", () => {
    const space = { ownerId: 'space-owner' };
    const parent = { ownerId: 'parent-owner' };

    expect(isCommunityOwnerOfRecord(space, 'parent-owner', parent)).toBe(true);
    expect(isCommunityOwnerOfRecord(space, 'parent-owner')).toBe(false);
    expect(isCommunityOwnerOfRecord(space, 'parent-owner', null)).toBe(false);
    expect(isCommunityOwnerOfRecord(space, 'space-owner', parent)).toBe(true);
  });
});
