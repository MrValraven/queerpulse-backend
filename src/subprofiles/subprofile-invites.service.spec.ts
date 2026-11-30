import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { IdentityMailboxSyncService } from '../identities/identity-mailbox-sync.service';
import { IdentitiesService } from '../identities/identities.service';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile, ProfileVisibility } from '../users/entities/profile.entity';
import {
  Subprofile,
  SubprofileKind,
  SubprofileLinkVisibility,
  SubprofileStatus,
  SubprofileVisibility,
} from './entities/subprofile.entity';
import { SubprofileMember } from './entities/subprofile-member.entity';
import {
  SubprofileInvite,
  SubprofileInviteStatus,
} from './entities/subprofile-invite.entity';
import { SubprofileInvitesService } from './subprofile-invites.service';
import { SubprofilesService } from './subprofiles.service';
import { MAX_SUBPROFILE_CO_OWNERS } from './subprofile-validation';

// --- fixtures ---------------------------------------------------------------

function makeInvite(
  overrides: Partial<SubprofileInvite> = {},
): SubprofileInvite {
  return {
    id: 'inv-1',
    subprofileId: 'sp-1',
    invitedUserId: 'bob',
    invitedByUserId: 'creator',
    status: SubprofileInviteStatus.Pending,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    respondedAt: null,
    ...overrides,
  };
}

function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    userId: 'bob',
    user: undefined as never,
    slug: 'bob',
    firstName: 'Bob',
    lastName: 'Diaz',
    pronouns: null,
    pronunciation: null,
    tagline: null,
    bio: null,
    bioPt: null,
    location: null,
    avatarUrl: null,
    photoFraming: null,
    visibility: ProfileVisibility.Open,
    openTo: [],
    notHereFor: null,
    identities: [],
    discoverableIdentities: [],
    lookingFor: [],
    lookingForPublic: false,
    tags: [],
    discipline: [],
    profession: [],
    languages: [],
    vouchCount: 0,
    verified: false,
    verifiedAt: null,
    verifiedBy: null,
    privateNetwork: false,
    featuredConsent: false,
    photoVisible: true,
    hoodVisible: true,
    vouchersVisible: true,
    isAmbassadorTagVisible: true,
    now: null,
    nowUpdatedAt: null,
    hiddenUntil: null,
    joinedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function makeSubprofile(overrides: Partial<Subprofile> = {}): Subprofile {
  return {
    id: 'sp-1',
    userId: 'creator',
    user: undefined as never,
    kind: SubprofileKind.Developer,
    slug: 'nightform',
    handle: null,
    displayName: 'Nightform',
    avatarUrl: null,
    tagline: null,
    bio: null,
    coverUrl: null,
    accent: null,
    availability: null,
    availabilityUpdatedAt: null,
    ctaLabel: null,
    ctaUrl: null,
    linkVisibility: SubprofileLinkVisibility.Unlinked,
    visibility: SubprofileVisibility.Open,
    status: SubprofileStatus.Draft,
    position: 0,
    skinData: null,
    removedAt: null,
    editVersion: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

// A duplicate-key error shaped like the one TypeORM/pg raise on a unique
// violation — matches `isUniqueViolation`'s `error.code` shape.
function makeUniqueViolation(): Error & { code: string } {
  return Object.assign(
    new Error('duplicate key value violates unique constraint'),
    { code: '23505' },
  );
}

const NO_MAILBOX_CHANGES = {
  endedSeats: [],
  releasedClaims: [],
  staffingChanges: [],
};

describe('SubprofileInvitesService', () => {
  let service: SubprofileInvitesService;
  let invitesRepo: jest.Mocked<
    Pick<
      Repository<SubprofileInvite>,
      'findOne' | 'find' | 'create' | 'save' | 'count'
    >
  >;
  let membersRepo: jest.Mocked<
    Pick<
      Repository<SubprofileMember>,
      'findOne' | 'find' | 'count' | 'create' | 'save'
    >
  >;
  let subprofilesRepo: jest.Mocked<Pick<Repository<Subprofile>, 'find'>>;
  let profilesRepo: jest.Mocked<Pick<Repository<Profile>, 'findOne' | 'find'>>;
  let blockFilter: {
    isBlockedEitherWay: jest.Mock;
    blockedAgainstAnyOf: jest.Mock;
  };
  let subprofilesService: { assertMember: jest.Mock };
  let events: { emit: jest.Mock };
  let identities: { ensureIdentityFor: jest.Mock };
  let identityMailboxSync: {
    onStaffAdded: jest.Mock;
    emitSeatChanges: jest.Mock;
  };
  // The transactional manager `dataSource.transaction(cb)` hands to `cb` in
  // `invite()`/`accept()`. Dispatches on the entity CLASS passed as the first
  // arg (mirrors how `manager.findOne(Entity, ...)`/`manager.count(Entity, ...)`
  // are actually called), so one shared mock can stand in for lookups against
  // three different entities within the same transaction.
  let manager: {
    findOne: jest.Mock;
    find: jest.Mock;
    count: jest.Mock;
    save: jest.Mock;
    create: jest.Mock;
  };
  let dataSource: { transaction: jest.Mock };

  beforeEach(async () => {
    invitesRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      create: jest
        .fn()
        .mockImplementation((value: Partial<SubprofileInvite>) => ({
          ...makeInvite(),
          ...value,
        })),
      save: jest
        .fn()
        .mockImplementation((value: SubprofileInvite) =>
          Promise.resolve(value),
        ),
      count: jest.fn().mockResolvedValue(0),
    };
    membersRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      // ENG-450: `invite()`/`accept()` batch-load every current owner's
      // userId from this before the block re-check. Defaults to a lone
      // creator so existing tests that never set up a co-owner roster still
      // pass through the (now empty-guardian) block check as before.
      find: jest.fn().mockResolvedValue([{ userId: 'creator' }]),
      count: jest.fn().mockResolvedValue(1),
      create: jest
        .fn()
        .mockImplementation((value: Partial<SubprofileMember>) => ({
          ...value,
        })),
      save: jest
        .fn()
        .mockImplementation((value: SubprofileMember) =>
          Promise.resolve(value),
        ),
    };
    subprofilesRepo = { find: jest.fn().mockResolvedValue([]) };
    profilesRepo = {
      findOne: jest.fn().mockResolvedValue(makeProfile()),
      find: jest.fn().mockResolvedValue([]),
    };
    blockFilter = {
      isBlockedEitherWay: jest.fn().mockResolvedValue(false),
      blockedAgainstAnyOf: jest.fn().mockResolvedValue(new Set()),
    };
    subprofilesService = {
      assertMember: jest.fn().mockResolvedValue(makeSubprofile()),
    };
    events = { emit: jest.fn() };
    identities = {
      ensureIdentityFor: jest
        .fn()
        .mockResolvedValue({ id: 'subprofile-identity-1' }),
    };
    identityMailboxSync = {
      onStaffAdded: jest.fn().mockResolvedValue(NO_MAILBOX_CHANGES),
      emitSeatChanges: jest.fn(),
    };

    // Sane defaults for the locked-transaction path: the persona-row lock
    // resolves to something truthy, no pre-existing member/pending-invite row,
    // member count under the cap. Individual tests override via
    // `manager.findOne.mockImplementation(...)` / `manager.count...` to
    // exercise the cap/conflict/race branches.
    manager = {
      findOne: jest.fn().mockImplementation((entity: unknown) => {
        if (entity === Subprofile) return Promise.resolve(makeSubprofile());
        return Promise.resolve(null); // no existing member row / pending invite
      }),
      // ENG-450 / M5: `accept()`'s in-transaction block re-check reads the
      // roster through this, inside the persona row lock. Defaults to a lone
      // creator so existing tests that never set up a co-owner roster still
      // pass through the (now empty-guardian) block check as before.
      find: jest.fn().mockResolvedValue([{ userId: 'creator' }]),
      count: jest.fn().mockImplementation((entity: unknown) => {
        if (entity === SubprofileMember) return Promise.resolve(1);
        if (entity === SubprofileInvite) return Promise.resolve(0);
        return Promise.resolve(0);
      }),
      save: jest
        .fn()
        .mockImplementation((value: unknown) => Promise.resolve(value)),
      create: jest.fn().mockImplementation((entity: unknown, value: object) =>
        // A real `manager.save(create(SubprofileInvite, …))` returns the
        // persisted row with its DB-generated `createdAt`/`id` populated —
        // `toInviteView` reads `createdAt`. Model that here so the invite
        // path gets a fully-shaped row, not just the columns it set.
        entity === SubprofileInvite ? makeInvite(value) : { ...value },
      ),
    };
    dataSource = {
      transaction: jest
        .fn()
        .mockImplementation(
          (
            runInTransaction: (
              transactionManager: typeof manager,
            ) => Promise<unknown>,
          ) => runInTransaction(manager),
        ),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SubprofileInvitesService,
        {
          provide: getRepositoryToken(SubprofileInvite),
          useValue: invitesRepo,
        },
        {
          provide: getRepositoryToken(SubprofileMember),
          useValue: membersRepo,
        },
        { provide: getRepositoryToken(Subprofile), useValue: subprofilesRepo },
        { provide: getRepositoryToken(Profile), useValue: profilesRepo },
        { provide: BlockFilterService, useValue: blockFilter },
        { provide: SubprofilesService, useValue: subprofilesService },
        { provide: EventEmitter2, useValue: events },
        { provide: DataSource, useValue: dataSource },
        { provide: IdentitiesService, useValue: identities },
        { provide: IdentityMailboxSyncService, useValue: identityMailboxSync },
      ],
    }).compile();

    service = module.get(SubprofileInvitesService);
  });

  // --- invite ----------------------------------------------------------------

  describe('invite', () => {
    it('creates a pending invite (inside the locked transaction) and emits subprofile.invited', async () => {
      const invitedProfile = makeProfile({ userId: 'bob', slug: 'bob-slug' });
      profilesRepo.findOne.mockResolvedValue(invitedProfile);
      membersRepo.findOne.mockResolvedValue(null); // not already a member

      const result = await service.invite('creator', 'sp1', 'bob-slug');

      // Resolves the invitee's SLUG to their profile first — the id fed to
      // every downstream check/write is the resolved `userId`, never the slug.
      expect(profilesRepo.findOne).toHaveBeenCalledWith({
        where: { slug: 'bob-slug' },
      });
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(manager.findOne).toHaveBeenCalledWith(
        Subprofile,
        expect.objectContaining({ lock: { mode: 'pessimistic_write' } }),
      );
      expect(manager.save).toHaveBeenCalledWith(
        expect.objectContaining({
          subprofileId: 'sp1',
          invitedUserId: 'bob',
          status: SubprofileInviteStatus.Pending,
        }),
      );
      expect(result.invitedUserId).toBe('bob');
      expect(events.emit).toHaveBeenCalledWith(
        'subprofile.invited',
        expect.objectContaining({
          subprofileId: 'sp1',
          invitedUserId: 'bob',
          invitedByUserId: 'creator',
        }),
      );
    });

    it('rejects inviting an existing co-owner with ConflictException (pre-transaction check)', async () => {
      subprofilesService.assertMember.mockResolvedValue(
        makeSubprofile({ id: 'sp1', userId: 'creator' }),
      );
      profilesRepo.findOne.mockResolvedValue(
        makeProfile({ userId: 'bob', slug: 'bob-slug' }),
      );
      membersRepo.findOne.mockResolvedValue({
        id: 'member-1',
        subprofileId: 'sp1',
        userId: 'bob',
      } as SubprofileMember); // already a member

      await expect(
        service.invite('creator', 'sp1', 'bob-slug'),
      ).rejects.toThrow(ConflictException);
      // Never even opens the transaction — this check runs before it.
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('rejects inviting past the co-owner cap with BadRequestException', async () => {
      profilesRepo.findOne.mockResolvedValue(
        makeProfile({ userId: 'bob', slug: 'bob-slug' }),
      );
      membersRepo.findOne.mockResolvedValue(null);
      // member + pending counts (read inside the transaction) sum to the cap.
      manager.count.mockImplementation((entity: unknown) => {
        if (entity === SubprofileMember) {
          return Promise.resolve(MAX_SUBPROFILE_CO_OWNERS - 1);
        }
        if (entity === SubprofileInvite) return Promise.resolve(1);
        return Promise.resolve(0);
      });

      await expect(
        service.invite('creator', 'sp1', 'bob-slug'),
      ).rejects.toThrow(BadRequestException);
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('rejects inviting yourself with BadRequestException', async () => {
      // The invitee's slug resolves to the SAME userId as the inviter (e.g.
      // inviting your own persona-linked handle) — the self-check compares
      // resolved userIds, not the slug against the raw inviterUserId.
      profilesRepo.findOne.mockResolvedValue(
        makeProfile({ userId: 'creator', slug: 'my-own-slug' }),
      );
      await expect(
        service.invite('creator', 'sp1', 'my-own-slug'),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects inviting the inviter’s own block with BadRequestException and the invite-blocked code', async () => {
      profilesRepo.findOne.mockResolvedValue(
        makeProfile({ userId: 'bob', slug: 'bob-slug' }),
      );
      // The inviter is always one of the current owners `membersRepo.find`
      // returns (default fixture: `[{ userId: 'creator' }]`), so a block
      // against just the inviter is caught by the same batched owner check.
      // There is no separate inviter-only case to test any more.
      blockFilter.blockedAgainstAnyOf.mockResolvedValue(new Set(['bob']));

      const caught: unknown = await service
        .invite('creator', 'sp1', 'bob-slug')
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      expect(caught).toBeInstanceOf(BadRequestException);
      expect((caught as BadRequestException).getResponse()).toMatchObject({
        code: 'SUBPROFILE_INVITE_BLOCKED',
      });
    });

    it('rejects inviting someone blocked by a co-owner other than the inviter', async () => {
      profilesRepo.findOne.mockResolvedValue(
        makeProfile({ userId: 'bob', slug: 'bob-slug' }),
      );
      membersRepo.find.mockResolvedValue([
        { userId: 'creator' } as SubprofileMember,
        { userId: 'co-owner-1' } as SubprofileMember,
      ]);
      blockFilter.blockedAgainstAnyOf.mockResolvedValue(new Set(['bob']));

      await expect(
        service.invite('creator', 'sp1', 'bob-slug'),
      ).rejects.toThrow(BadRequestException);
      // Every current owner is passed as a guardian.
      expect(blockFilter.blockedAgainstAnyOf).toHaveBeenCalledWith(
        ['bob'],
        ['creator', 'co-owner-1'],
      );
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('404s when no profile matches the given slug', async () => {
      profilesRepo.findOne.mockResolvedValue(null);
      await expect(
        service.invite('creator', 'sp1', 'ghost-slug'),
      ).rejects.toThrow(NotFoundException);
    });

    it('rejects a second invite while one is already pending (checked inside the transaction)', async () => {
      profilesRepo.findOne.mockResolvedValue(
        makeProfile({ userId: 'bob', slug: 'bob-slug' }),
      );
      membersRepo.findOne.mockResolvedValue(null);
      manager.findOne.mockImplementation((entity: unknown) => {
        if (entity === Subprofile) return Promise.resolve(makeSubprofile());
        if (entity === SubprofileInvite) return Promise.resolve(makeInvite());
        return Promise.resolve(null);
      });

      await expect(
        service.invite('creator', 'sp1', 'bob-slug'),
      ).rejects.toThrow(ConflictException);
      expect(manager.save).not.toHaveBeenCalled();
    });
  });

  // --- accept ------------------------------------------------------------------

  describe('accept', () => {
    // Task 25: the new co-owner hears `mailbox:staffing` only once the
    // acceptance has committed.
    const acceptedChanges = {
      ...NO_MAILBOX_CHANGES,
      staffingChanges: [
        { identityId: 'subprofile-identity-1', userId: 'bob', isStaff: true },
      ],
    };

    it('tells the new co-owner about their mailbox only after the transaction resolves', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'sp1', invitedUserId: 'bob' }),
      );
      identityMailboxSync.onStaffAdded.mockImplementation(async () => {
        expect(identityMailboxSync.emitSeatChanges).not.toHaveBeenCalled();
        return acceptedChanges;
      });

      await service.accept('bob', 'inv1');

      expect(identityMailboxSync.onStaffAdded).toHaveBeenCalledWith(
        'subprofile-identity-1',
        'bob',
        manager,
        { shouldDeferEmission: true },
      );
      expect(identityMailboxSync.emitSeatChanges).toHaveBeenCalledTimes(1);
      expect(identityMailboxSync.emitSeatChanges).toHaveBeenCalledWith(
        acceptedChanges,
      );
    });

    it('never tells anyone about a mailbox when the acceptance rolls back', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'sp1', invitedUserId: 'bob' }),
      );
      identityMailboxSync.onStaffAdded.mockResolvedValue(acceptedChanges);
      // The callback runs to the end, seat included, and the commit fails.
      dataSource.transaction.mockImplementationOnce(
        async (
          runInTransaction: (
            transactionManager: typeof manager,
          ) => Promise<unknown>,
        ) => {
          await runInTransaction(manager);
          throw new Error('commit failed');
        },
      );

      await expect(service.accept('bob', 'inv1')).rejects.toThrow(
        'commit failed',
      );

      expect(identityMailboxSync.onStaffAdded).toHaveBeenCalled();
      expect(identityMailboxSync.emitSeatChanges).not.toHaveBeenCalled();
    });

    it('adds a member row and marks the invite accepted (inside the locked transaction)', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'sp1', invitedUserId: 'bob' }),
      );

      await service.accept('bob', 'inv1');

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(manager.findOne).toHaveBeenCalledWith(
        Subprofile,
        expect.objectContaining({ lock: { mode: 'pessimistic_write' } }),
      );
      expect(manager.save).toHaveBeenCalledWith(
        expect.objectContaining({ subprofileId: 'sp1', userId: 'bob' }),
      );
      expect(manager.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: SubprofileInviteStatus.Accepted }),
      );
      expect(events.emit).toHaveBeenCalledWith(
        'subprofile.invite.accepted',
        expect.objectContaining({
          subprofileId: 'sp1',
          joinedUserId: 'bob',
          invitedByUserId: 'creator',
        }),
      );
    });

    it('does not create a duplicate member row when already a member', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'sp1', invitedUserId: 'bob' }),
      );
      manager.findOne.mockImplementation((entity: unknown) => {
        if (entity === Subprofile) return Promise.resolve(makeSubprofile());
        if (entity === SubprofileMember) {
          return Promise.resolve({
            id: 'member-1',
            subprofileId: 'sp1',
            userId: 'bob',
          });
        }
        return Promise.resolve(null);
      });

      await service.accept('bob', 'inv1');

      // Only the invite is saved — no member-row save was attempted.
      expect(manager.save).toHaveBeenCalledTimes(1);
      expect(manager.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: SubprofileInviteStatus.Accepted }),
      );
    });

    it('is idempotent when a concurrent accept wins the insert race first (unique violation)', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'sp1', invitedUserId: 'bob' }),
      );
      // Pre-check says "not a member yet" (raced), but the insert itself
      // hits the unique constraint because a concurrent accept won first.
      let saveCallCount = 0;
      manager.save.mockImplementation((value: unknown) => {
        saveCallCount += 1;
        if (saveCallCount === 1) {
          return Promise.reject(makeUniqueViolation());
        }
        return Promise.resolve(value);
      });

      await expect(service.accept('bob', 'inv1')).resolves.toBeUndefined();

      // The member-insert attempt (1) + the invite-status save (2) both ran;
      // the duplicate-key error on (1) was swallowed rather than propagated.
      expect(manager.save).toHaveBeenCalledTimes(2);
      expect(manager.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: SubprofileInviteStatus.Accepted }),
      );
      expect(events.emit).toHaveBeenCalledWith(
        'subprofile.invite.accepted',
        expect.anything(),
      );
    });

    it('re-throws a non-unique-violation error from the member insert', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'sp1', invitedUserId: 'bob' }),
      );
      manager.save.mockImplementation(() => Promise.reject(new Error('boom')));

      await expect(service.accept('bob', 'inv1')).rejects.toThrow('boom');
    });

    it('404s when no invite is addressed to this user', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ invitedUserId: 'someone-else' }),
      );
      await expect(service.accept('bob', 'inv1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('409s when the invite is no longer pending', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ status: SubprofileInviteStatus.Declined }),
      );
      await expect(service.accept('bob', 'inv1')).rejects.toThrow(
        ConflictException,
      );
    });

    it('400s when the persona is already at the co-owner cap', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'sp1', invitedUserId: 'bob' }),
      );
      manager.count.mockImplementation((entity: unknown) => {
        if (entity === SubprofileMember) {
          return Promise.resolve(MAX_SUBPROFILE_CO_OWNERS);
        }
        return Promise.resolve(0);
      });
      await expect(service.accept('bob', 'inv1')).rejects.toThrow(
        BadRequestException,
      );
      expect(manager.save).not.toHaveBeenCalled();
    });

    // ENG-450 / M5: a block formed any time between the invite being sent
    // and this accept must still stop the seat, so the re-check re-reads the
    // roster fresh through `manager.find`, INSIDE the locked transaction, so
    // a concurrently-accepting blocked pair cannot both pass a stale
    // pre-lock read.
    it('rejects and closes the invite when a block with a current owner was added after the invite was sent', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'sp1', invitedUserId: 'bob' }),
      );
      manager.find.mockResolvedValue([
        { userId: 'creator' } as SubprofileMember,
        { userId: 'co-owner-1' } as SubprofileMember,
      ]);
      blockFilter.blockedAgainstAnyOf.mockResolvedValue(new Set(['bob']));

      const caught: unknown = await service.accept('bob', 'inv1').then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(caught).toBeInstanceOf(BadRequestException);
      expect((caught as BadRequestException).getResponse()).toMatchObject({
        code: 'SUBPROFILE_INVITE_BLOCKED',
      });
      // The transaction ran (the lock was taken and the block re-checked
      // inside it) but never wrote anything: no member row, no Accepted save.
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(manager.save).not.toHaveBeenCalled();
      // The invite is closed OUTSIDE the transaction (mirrors `revoke`'s
      // shape), once the rollback is guaranteed, so it stops offering an
      // accept that would only fail again.
      expect(invitesRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'inv1',
          status: SubprofileInviteStatus.Revoked,
        }),
      );
      // Every current owner is a guardian.
      expect(blockFilter.blockedAgainstAnyOf).toHaveBeenCalledWith(
        ['bob'],
        expect.arrayContaining(['creator', 'co-owner-1']),
      );
    });

    it('rejects when the block is against the original inviter, even if they have since left the persona', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({
          id: 'inv1',
          subprofileId: 'sp1',
          invitedUserId: 'bob',
          invitedByUserId: 'creator',
        }),
      );
      // The inviter has left the roster, leaving only a successor co-owner.
      manager.find.mockResolvedValue([
        { userId: 'successor' } as SubprofileMember,
      ]);
      blockFilter.blockedAgainstAnyOf.mockResolvedValue(new Set(['bob']));

      await expect(service.accept('bob', 'inv1')).rejects.toThrow(
        BadRequestException,
      );
      expect(blockFilter.blockedAgainstAnyOf).toHaveBeenCalledWith(
        ['bob'],
        expect.arrayContaining(['successor', 'creator']),
      );
    });

    it('never blocks when no block exists (default fixture stays unblocked)', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'sp1', invitedUserId: 'bob' }),
      );

      await expect(service.accept('bob', 'inv1')).resolves.toBeUndefined();
      expect(invitesRepo.save).not.toHaveBeenCalled();
    });
  });

  // --- decline -----------------------------------------------------------------

  describe('decline', () => {
    it('sets the invite to declined', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ invitedUserId: 'bob' }),
      );
      await service.decline('bob', 'inv1');
      expect(invitesRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: SubprofileInviteStatus.Declined }),
      );
    });

    it('404s when no invite is addressed to this user', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ invitedUserId: 'someone-else' }),
      );
      await expect(service.decline('bob', 'inv1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('409s when the invite is no longer pending', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ status: SubprofileInviteStatus.Revoked }),
      );
      await expect(service.decline('bob', 'inv1')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  // --- revoke ------------------------------------------------------------------

  describe('revoke', () => {
    it('sets the invite to revoked', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'sp1' }),
      );
      await service.revoke('creator', 'sp1', 'inv1');
      expect(invitesRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ status: SubprofileInviteStatus.Revoked }),
      );
    });

    it('404s when the invite does not belong to the given subprofile', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({ id: 'inv1', subprofileId: 'other-sp' }),
      );
      await expect(service.revoke('creator', 'sp1', 'inv1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('409s when the invite is no longer pending', async () => {
      invitesRepo.findOne.mockResolvedValue(
        makeInvite({
          id: 'inv1',
          subprofileId: 'sp1',
          status: SubprofileInviteStatus.Accepted,
        }),
      );
      await expect(service.revoke('creator', 'sp1', 'inv1')).rejects.toThrow(
        ConflictException,
      );
    });
  });

  // --- listMine (dedicated MyInviteView, batched) -------------------------------

  describe('listMine', () => {
    it('returns [] with no repo calls to subprofiles/profiles when there are no pending invites', async () => {
      invitesRepo.find.mockResolvedValue([]);
      const result = await service.listMine('bob');
      expect(result).toEqual([]);
      expect(subprofilesRepo.find).not.toHaveBeenCalled();
      expect(profilesRepo.find).not.toHaveBeenCalled();
    });

    it('maps to MyInviteView with the PERSONA identity + inviter name, batched in one subprofiles + one profiles query', async () => {
      invitesRepo.find.mockResolvedValue([
        makeInvite({
          id: 'inv1',
          subprofileId: 'sp1',
          invitedUserId: 'bob',
          invitedByUserId: 'creator',
        }),
      ]);
      subprofilesRepo.find.mockResolvedValue([
        makeSubprofile({ id: 'sp1', displayName: 'Nightform' }),
      ]);
      profilesRepo.find.mockResolvedValue([
        makeProfile({ userId: 'creator', firstName: 'Ada', lastName: 'Lo' }),
      ]);

      const result = await service.listMine('bob');

      expect(subprofilesRepo.find).toHaveBeenCalledTimes(1);
      expect(profilesRepo.find).toHaveBeenCalledTimes(1);
      expect(result).toEqual([
        expect.objectContaining({
          id: 'inv1',
          subprofileId: 'sp1',
          personaName: 'Nightform',
          invitedByName: 'Ada Lo',
        }),
      ]);
    });

    it('drops a row whose persona cannot be resolved', async () => {
      invitesRepo.find.mockResolvedValue([
        makeInvite({
          id: 'inv1',
          subprofileId: 'sp1',
          invitedByUserId: 'creator',
        }),
      ]);
      subprofilesRepo.find.mockResolvedValue([]); // persona missing
      profilesRepo.find.mockResolvedValue([makeProfile({ userId: 'creator' })]);

      const result = await service.listMine('bob');
      expect(result).toEqual([]);
    });

    it('drops a row whose inviter profile cannot be resolved', async () => {
      invitesRepo.find.mockResolvedValue([
        makeInvite({
          id: 'inv1',
          subprofileId: 'sp1',
          invitedByUserId: 'creator',
        }),
      ]);
      subprofilesRepo.find.mockResolvedValue([makeSubprofile({ id: 'sp1' })]);
      profilesRepo.find.mockResolvedValue([]); // inviter profile missing

      const result = await service.listMine('bob');
      expect(result).toEqual([]);
    });
  });

  // --- listInvites (persona-scoped) ---------------------------------------------

  describe('listInvites', () => {
    it('returns invites for the persona, resolved against a batched profile lookup', async () => {
      invitesRepo.find.mockResolvedValue([
        makeInvite({ id: 'inv1', subprofileId: 'sp1', invitedUserId: 'bob' }),
      ]);
      profilesRepo.find.mockResolvedValue([makeProfile({ userId: 'bob' })]);

      const result = await service.listInvites('creator', 'sp1');

      expect(subprofilesService.assertMember).toHaveBeenCalledWith(
        'creator',
        'sp1',
      );
      expect(result).toHaveLength(1);
      expect(result[0]?.invitedUserId).toBe('bob');
    });
  });
});
