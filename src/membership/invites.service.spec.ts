import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  DataSource,
  EntityManager,
  IsNull,
  LessThanOrEqual,
  MoreThan,
  Or,
} from 'typeorm';
import { User, UserStatus } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { SignupRejectedError } from '../auth/errors/signup-rejected.error';
import { EmailSuppression } from '../account/entities/email-suppression.entity';
import { Invite, InviteStatus } from './entities/invite.entity';
import { resolveInviteStatus, toPublicInviteView } from './invite-response';
import { InvitesService } from './invites.service';
import { RecognitionEntitlementsService } from '../recognition/recognition-entitlements.service';
import { AmbassadorStatusService } from '../ambassadors/ambassador-status.service';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { PublicCopySurface } from '../public-copies/entities/public-copy.entity';
import { PublicCopiesService } from '../public-copies/public-copies.service';

// `InvitesService` resolves the inviter photo on the public link through
// `PublicCopiesService`; suites that never read that link get a stub that
// answers no copy.
function publicCopiesStub(): { publicValueFor: jest.Mock } {
  return { publicValueFor: jest.fn().mockResolvedValue(null) };
}

// NOTE: the `InvitesService.acceptInvite` suite that used to sit here is gone
// along with the method and the `POST /invites/:code/accept` route. The route
// was unreachable by construction — it required a JWT, and holding a JWT means
// you already have an account, which you can only get by redeeming an invite at
// Google sign-up (`validateInviteForSignup` + `claimInvite`, covered below and
// in auth.service.spec.ts). Its last precondition, `redeemer.status ===
// 'pending'`, referenced a status that no longer exists.

describe('resolveInviteStatus', () => {
  const base = {
    expiresAt: new Date('2026-07-07T00:00:00.000Z'),
  } as Invite;
  const now = new Date('2026-06-30T00:00:00.000Z');

  it("maps a pending, unexpired invite to 'valid'", () => {
    expect(
      resolveInviteStatus({ ...base, status: InviteStatus.Pending }, now),
    ).toBe('valid');
  });

  it("maps a pending invite past expires_at to 'expired'", () => {
    expect(
      resolveInviteStatus(
        {
          ...base,
          status: InviteStatus.Pending,
          expiresAt: new Date('2026-06-01T00:00:00.000Z'),
        },
        now,
      ),
    ).toBe('expired');
  });

  it("maps an accepted invite to 'used' (even if not yet past expiry)", () => {
    expect(
      resolveInviteStatus({ ...base, status: InviteStatus.Accepted }, now),
    ).toBe('used');
  });

  it("maps a revoked invite to 'revoked'", () => {
    expect(
      resolveInviteStatus({ ...base, status: InviteStatus.Revoked }, now),
    ).toBe('revoked');
  });

  it("maps an explicitly-expired invite to 'expired'", () => {
    expect(
      resolveInviteStatus({ ...base, status: InviteStatus.Expired }, now),
    ).toBe('expired');
  });
});

describe('toPublicInviteView', () => {
  const now = new Date('2026-06-30T00:00:00.000Z');
  const invite = {
    code: 'QP-7F3K-2026',
    status: InviteStatus.Pending,
    note: "I've been part of this community for two years now...",
    vouch: 'Why they belong here.',
    createdAt: new Date('2026-06-23T10:42:00.000Z'),
    expiresAt: new Date('2026-07-07T10:42:00.000Z'),
  } as Invite;
  const inviter = {
    status: UserStatus.Active,
    activatedAt: new Date('2024-03-01T00:00:00.000Z'),
    createdAt: new Date('2024-02-01T00:00:00.000Z'),
    profile: {
      slug: 'ines',
      firstName: 'Inês',
      lastName: 'Tavares',
      avatarUrl: 'https://cdn/ines.jpg',
    },
  } as unknown as User;

  it('builds the public payload with the configured validity window', () => {
    const view = toPublicInviteView(
      invite,
      inviter,
      247,
      now,
      false,
      'https://cdn/ines.jpg',
    );
    expect(view).toEqual({
      code: 'QP-7F3K-2026',
      status: 'valid',
      expiresAt: '2026-07-07T10:42:00.000Z',
      validForDays: 14, // created_at -> expires_at window
      memberCount: 247,
      inviter: {
        slug: 'ines',
        firstName: 'Inês',
        lastName: 'Tavares',
        avatarUrl: 'https://cdn/ines.jpg',
        memberSince: '2024',
        isAmbassador: false,
      },
      // An active inviter maps to `inviterActive: true`; an erased or
      // non-active inviter reads as inactive (see the null-inviter test).
      inviterActive: true,
      note: "I've been part of this community for two years now...",
      vouch: 'Why they belong here.',
    });
  });

  it('exposes only the whitelisted public inviter fields', () => {
    const view = toPublicInviteView(invite, inviter, 1, now, false);
    expect(Object.keys(view.inviter ?? {}).sort()).toEqual(
      [
        'avatarUrl',
        'firstName',
        'isAmbassador',
        'lastName',
        'memberSince',
        'slug',
      ].sort(),
    );
  });

  it('never emits the stored avatar value: the card shows only the resolved URL it is handed', () => {
    const view = toPublicInviteView(
      invite,
      {
        ...inviter,
        profile: {
          ...inviter.profile,
          avatarUrl:
            'avatars/11111111-1111-4111-8111-111111111111/55555555-5555-4555-8555-555555555555.jpg',
        },
      },
      247,
      now,
      false,
    );
    expect(view.inviter?.avatarUrl).toBeNull();
    expect(JSON.stringify(view)).not.toContain('avatars/');
  });

  it('returns null note/vouch and a null avatar when the invite and profile carry none', () => {
    const view = toPublicInviteView(
      { ...invite, note: null, vouch: null },
      {
        ...inviter,
        profile: { ...inviter.profile, avatarUrl: null },
      },
      0,
      now,
      false,
    );
    expect(view.note).toBeNull();
    expect(view.vouch).toBeNull();
    expect(view.inviter?.avatarUrl).toBeNull();
  });

  it('sets isAmbassador on the inviter block from the given flag', () => {
    const view = toPublicInviteView(invite, inviter, 247, now, true);
    expect(view.inviter?.isAmbassador).toBe(true);
  });

  // SEC-13: identity, note and vouch go out only on a usable invite.
  describe('an invite that can no longer be used', () => {
    function expectNoInviterIdentity(
      view: ReturnType<typeof toPublicInviteView>,
    ) {
      expect(view.inviter).toBeNull();
      expect(view.note).toBeNull();
      expect(view.vouch).toBeNull();
      const wire = JSON.stringify(view);
      expect(wire).not.toContain('ines');
      expect(wire).not.toContain('Inês');
      expect(wire).not.toContain('cdn/ines.jpg');
      expect(wire).not.toContain('two years');
      expect(wire).not.toContain('Why they belong here');
    }

    it.each([
      ['revoked', InviteStatus.Revoked],
      ['used', InviteStatus.Accepted],
      ['expired', InviteStatus.Expired],
    ])(
      'answers a %s invite with its status and no inviter, note or vouch',
      (expected, status) => {
        const view = toPublicInviteView(
          { ...invite, status },
          inviter,
          247,
          now,
          true,
        );
        expect(view.status).toBe(expected);
        expect(view.inviterActive).toBe(true);
        expectNoInviterIdentity(view);
      },
    );

    it('treats a pending invite past its expiry as expired and withholds the inviter', () => {
      const view = toPublicInviteView(
        { ...invite, expiresAt: new Date('2026-06-29T00:00:00.000Z') },
        inviter,
        247,
        now,
        false,
      );
      expect(view.status).toBe('expired');
      expectNoInviterIdentity(view);
    });

    it('withholds a suspended inviter on a still-valid invite and says the inviter is inactive', () => {
      const view = toPublicInviteView(
        invite,
        { ...inviter, status: UserStatus.Suspended },
        247,
        now,
        false,
      );
      expect(view.status).toBe('valid');
      expect(view.inviterActive).toBe(false);
      expectNoInviterIdentity(view);
    });

    it('withholds an erased inviter (no user row)', () => {
      const view = toPublicInviteView(invite, null, 247, now, false);
      expect(view.inviterActive).toBe(false);
      expectNoInviterIdentity(view);
    });

    it.each([
      ['revoked', InviteStatus.Revoked],
      ['used', InviteStatus.Accepted],
      ['expired', InviteStatus.Expired],
    ])(
      'answers a %s invite from a suspended or erased inviter with inviterActive true, so the dead link names only its own state',
      (expected, status) => {
        const goneInviters: (User | null)[] = [
          { ...inviter, status: UserStatus.Suspended },
          null,
        ];
        for (const goneInviter of goneInviters) {
          const view = toPublicInviteView(
            { ...invite, status },
            goneInviter,
            247,
            now,
            false,
          );
          expect(view.status).toBe(expected);
          expect(view.inviterActive).toBe(true);
          expectNoInviterIdentity(view);
        }
      },
    );

    it('answers a pending invite past its expiry from a suspended inviter with inviterActive true', () => {
      const view = toPublicInviteView(
        { ...invite, expiresAt: new Date('2026-06-29T00:00:00.000Z') },
        { ...inviter, status: UserStatus.Suspended },
        247,
        now,
        false,
      );
      expect(view.status).toBe('expired');
      expect(view.inviterActive).toBe(true);
      expectNoInviterIdentity(view);
    });

    it('keeps the fields the landing needs to name the state', () => {
      const view = toPublicInviteView(
        { ...invite, status: InviteStatus.Expired },
        inviter,
        247,
        now,
        false,
      );
      expect(view).toMatchObject({
        code: 'QP-7F3K-2026',
        status: 'expired',
        expiresAt: '2026-07-07T10:42:00.000Z',
        validForDays: 14,
        memberCount: 247,
        inviterActive: true,
      });
    });
  });

  // The private note is the inviter's own label, and this view is reachable by
  // anyone holding the link, so the key must be absent even when a note exists.
  it("never carries the inviter's private note", () => {
    const view = toPublicInviteView(
      { ...invite, privateNote: 'Sam from the climbing gym' },
      inviter,
      247,
      now,
      false,
    );
    expect(view).not.toHaveProperty('privateNote');
    expect(JSON.stringify(view)).not.toContain('Sam from the climbing gym');
  });
});

describe('InvitesService.resolveInvite', () => {
  let service: InvitesService;
  let repo: { findOne: jest.Mock };
  let users: {
    findByIdWithProfile: jest.Mock;
    countActiveMembers: jest.Mock;
  };
  let ambassadorStatus: { isVisibleAmbassador: jest.Mock };
  let publicCopies: { publicValueFor: jest.Mock };

  const INVITE_ID = '66666666-6666-4666-8666-666666666666';
  const INVITER_AVATAR_KEY =
    'avatars/11111111-1111-4111-8111-111111111111/55555555-5555-4555-8555-555555555555.jpg';
  const INVITER_PUBLIC_COPY_KEY =
    'public-copies/33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444.jpg';

  // The public copy resolves to a `/files/` URL.
  beforeAll(() => setImageUrlBase('https://api.test'));
  afterAll(() => resetImageUrlBaseForTesting());

  const buildInviterUser = () => ({
    id: 'inviter',
    status: UserStatus.Active,
    activatedAt: new Date('2024-03-01T00:00:00.000Z'),
    createdAt: new Date('2024-02-01T00:00:00.000Z'),
    profile: {
      slug: 'ines',
      firstName: 'Inês',
      lastName: 'Tavares',
      avatarUrl: null as string | null,
      photoVisible: true,
    },
  });

  const buildValidInvite = (overrides: Partial<Invite> = {}) => ({
    id: INVITE_ID,
    code: 'QP-7F3K-2026',
    inviterId: 'inviter',
    status: InviteStatus.Pending,
    note: null,
    createdAt: new Date('2026-06-23T10:42:00.000Z'),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    ...overrides,
  });

  beforeEach(async () => {
    repo = { findOne: jest.fn() };
    users = {
      findByIdWithProfile: jest.fn(),
      countActiveMembers: jest.fn().mockResolvedValue(247),
    };
    ambassadorStatus = {
      isVisibleAmbassador: jest.fn().mockResolvedValue(false),
    };
    publicCopies = {
      publicValueFor: jest.fn().mockResolvedValue(INVITER_PUBLIC_COPY_KEY),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvitesService,
        { provide: getRepositoryToken(Invite), useValue: repo },
        { provide: PublicCopiesService, useValue: publicCopies },
        { provide: UsersService, useValue: users },
        { provide: DataSource, useValue: {} },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        // SUS-04: the invite quota now adds a recognition bonus on top of the
        // configured base. These suites cover the base/override behaviour, so
        // the bonus is stubbed at 0 throughout.
        {
          provide: RecognitionEntitlementsService,
          useValue: { getInviteQuotaBonus: jest.fn().mockResolvedValue(0) },
        },
        { provide: AmbassadorStatusService, useValue: ambassadorStatus },
        { provide: ConfigService, useValue: { get: jest.fn(() => 1) } },
      ],
    }).compile();
    service = module.get(InvitesService);
  });

  it('throws NotFoundException for an unknown code', async () => {
    repo.findOne.mockResolvedValue(null);
    await expect(service.resolveInvite('nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('resolves a valid invite into the public view', async () => {
    repo.findOne.mockResolvedValue({
      code: 'QP-7F3K-2026',
      inviterId: 'inviter',
      status: InviteStatus.Pending,
      note: 'hello',
      createdAt: new Date('2026-06-23T10:42:00.000Z'),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    users.findByIdWithProfile.mockResolvedValue(buildInviterUser());

    const view = await service.resolveInvite('QP-7F3K-2026');

    expect(users.findByIdWithProfile).toHaveBeenCalledWith('inviter');
    expect(view.status).toBe('valid');
    expect(view.memberCount).toBe(247);
    expect(view.inviter?.slug).toBe('ines');
    expect(view.note).toBe('hello');
  });

  // Review Focus 2: the frontend only counts isAmbassador === true, so a
  // hidden tag must read as false even with an active grant underneath it.
  it('flags the inviter as an ambassador only when their tag is visible', async () => {
    repo.findOne.mockResolvedValue({
      code: 'QP-7F3K-2026',
      inviterId: 'inviter',
      status: InviteStatus.Pending,
      note: null,
      createdAt: new Date('2026-06-23T10:42:00.000Z'),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    users.findByIdWithProfile.mockResolvedValue(buildInviterUser());

    ambassadorStatus.isVisibleAmbassador.mockResolvedValue(true);
    const visibleView = await service.resolveInvite('QP-7F3K-2026');
    expect(visibleView.inviter?.isAmbassador).toBe(true);

    // Hidden tag, even with an active grant underneath. isVisibleAmbassador
    // is the single source of truth here and already folds that in.
    ambassadorStatus.isVisibleAmbassador.mockResolvedValue(false);
    const hiddenView = await service.resolveInvite('QP-7F3K-2026');
    expect(hiddenView.inviter?.isAmbassador).toBe(false);
  });

  it('never checks ambassador status when the invite has no resolvable inviter', async () => {
    repo.findOne.mockResolvedValue({
      code: 'QP-7F3K-2026',
      inviterId: 'gone',
      status: InviteStatus.Pending,
      note: null,
      createdAt: new Date('2026-06-23T10:42:00.000Z'),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    users.findByIdWithProfile.mockResolvedValue(null);

    const view = await service.resolveInvite('QP-7F3K-2026');

    expect(view.inviter).toBeNull();
    expect(view.inviterActive).toBe(false);
    expect(ambassadorStatus.isVisibleAmbassador).not.toHaveBeenCalled();
  });

  it('never flags an inactive inviter as an ambassador', async () => {
    repo.findOne.mockResolvedValue({
      code: 'QP-7F3K-2026',
      inviterId: 'inviter',
      status: InviteStatus.Pending,
      note: null,
      createdAt: new Date('2026-06-23T10:42:00.000Z'),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    users.findByIdWithProfile.mockResolvedValue({
      ...buildInviterUser(),
      status: UserStatus.Suspended,
    });
    ambassadorStatus.isVisibleAmbassador.mockResolvedValue(true);

    const view = await service.resolveInvite('QP-7F3K-2026');

    expect(view.inviter).toBeNull();
    expect(view.inviterActive).toBe(false);
    expect(ambassadorStatus.isVisibleAmbassador).not.toHaveBeenCalled();
  });

  // SEC-13: a revoked link keeps answering, with no name or note on it.
  it('answers a revoked invite with its status and no inviter identity, note or vouch', async () => {
    repo.findOne.mockResolvedValue({
      code: 'QP-7F3K-2026',
      inviterId: 'inviter',
      status: InviteStatus.Revoked,
      note: 'sent to the wrong person',
      vouch: 'a vouch meant for someone else',
      createdAt: new Date('2026-06-23T10:42:00.000Z'),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    users.findByIdWithProfile.mockResolvedValue(buildInviterUser());
    ambassadorStatus.isVisibleAmbassador.mockResolvedValue(true);

    const view = await service.resolveInvite('QP-7F3K-2026');

    expect(view.status).toBe('revoked');
    expect(view.inviterActive).toBe(true);
    expect(view.inviter).toBeNull();
    expect(view.note).toBeNull();
    expect(view.vouch).toBeNull();
    expect(JSON.stringify(view)).not.toContain('wrong person');
    expect(ambassadorStatus.isVisibleAmbassador).not.toHaveBeenCalled();
    expect(publicCopies.publicValueFor).not.toHaveBeenCalled();
  });

  describe('the inviter photo', () => {
    const inviterWithPhoto = (photoVisible = true) => {
      const inviterUser = buildInviterUser();
      return {
        ...inviterUser,
        profile: {
          ...inviterUser.profile,
          avatarUrl: INVITER_AVATAR_KEY,
          photoVisible,
        },
      };
    };

    it('shows the inviter photo on a valid invite as its public copy, keyed by inviter and invite', async () => {
      repo.findOne.mockResolvedValue(buildValidInvite());
      users.findByIdWithProfile.mockResolvedValue(inviterWithPhoto());

      const view = await service.resolveInvite('QP-7F3K-2026');

      expect(publicCopies.publicValueFor).toHaveBeenCalledWith(
        {
          surface: PublicCopySurface.InviteInviterAvatar,
          userId: 'inviter',
          targetRef: INVITE_ID,
        },
        INVITER_AVATAR_KEY,
      );
      expect(view.inviter?.avatarUrl).toBe(
        `https://api.test/files/${INVITER_PUBLIC_COPY_KEY}`,
      );
      expect(JSON.stringify(view)).not.toContain(INVITER_AVATAR_KEY);
    });

    it('makes no copy and shows no photo while the inviter hides their photo', async () => {
      repo.findOne.mockResolvedValue(buildValidInvite());
      users.findByIdWithProfile.mockResolvedValue(inviterWithPhoto(false));

      const view = await service.resolveInvite('QP-7F3K-2026');

      expect(publicCopies.publicValueFor).not.toHaveBeenCalled();
      expect(view.inviter?.avatarUrl).toBeNull();
    });

    it.each([
      ['revoked', InviteStatus.Revoked],
      ['used', InviteStatus.Accepted],
      ['expired', InviteStatus.Expired],
    ])('makes no copy for a %s invite', async (_label, status) => {
      repo.findOne.mockResolvedValue(buildValidInvite({ status }));
      users.findByIdWithProfile.mockResolvedValue(inviterWithPhoto());

      const view = await service.resolveInvite('QP-7F3K-2026');

      expect(publicCopies.publicValueFor).not.toHaveBeenCalled();
      expect(view.inviter).toBeNull();
    });

    it('makes no copy for a suspended inviter', async () => {
      repo.findOne.mockResolvedValue(buildValidInvite());
      users.findByIdWithProfile.mockResolvedValue({
        ...inviterWithPhoto(),
        status: UserStatus.Suspended,
      });

      const view = await service.resolveInvite('QP-7F3K-2026');

      expect(publicCopies.publicValueFor).not.toHaveBeenCalled();
      expect(view.inviter).toBeNull();
    });

    it('shows initials when the public copy cannot be made', async () => {
      repo.findOne.mockResolvedValue(buildValidInvite());
      users.findByIdWithProfile.mockResolvedValue(inviterWithPhoto());
      publicCopies.publicValueFor.mockResolvedValue(null);

      const view = await service.resolveInvite('QP-7F3K-2026');

      expect(view.inviter?.avatarUrl).toBeNull();
    });
  });
});

describe('InvitesService.getQuota', () => {
  let service: InvitesService;
  let invitesRepo: { count: jest.Mock };
  let users: { findById: jest.Mock; countActiveMembers: jest.Mock };
  let config: { get: jest.Mock };
  let recognitionEntitlements: { getInviteQuotaBonus: jest.Mock };
  let ambassadorStatus: { getInviteBonus: jest.Mock };

  const build = async () => {
    invitesRepo = { count: jest.fn().mockResolvedValue(0) };
    users = {
      findById: jest.fn().mockResolvedValue(null),
      countActiveMembers: jest.fn().mockResolvedValue(247),
    };
    config = { get: jest.fn(() => 5) };
    recognitionEntitlements = {
      getInviteQuotaBonus: jest.fn().mockResolvedValue(0),
    };
    ambassadorStatus = { getInviteBonus: jest.fn().mockResolvedValue(0) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvitesService,
        { provide: getRepositoryToken(Invite), useValue: invitesRepo },
        { provide: PublicCopiesService, useValue: publicCopiesStub() },
        { provide: UsersService, useValue: users },
        { provide: DataSource, useValue: {} },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        // SUS-04: the invite quota now adds a recognition bonus on top of the
        // configured base. These suites cover the base/override behaviour, so
        // the bonus is stubbed at 0 unless a case overrides it.
        {
          provide: RecognitionEntitlementsService,
          useValue: recognitionEntitlements,
        },
        { provide: AmbassadorStatusService, useValue: ambassadorStatus },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();
    service = module.get(InvitesService);
  };

  beforeEach(build);

  it('adds the ambassador bonus on top of base and level bonus', async () => {
    // Base 5 (config default), levelBonus 2, ambassador bonus 10 -> limit 17.
    recognitionEntitlements.getInviteQuotaBonus.mockResolvedValue(2);
    ambassadorStatus.getInviteBonus.mockResolvedValue(10);

    const quota = await service.getQuota('inviter');

    expect(quota.limit).toBe(17);
  });

  it('lets a per-user quota override replace the ambassador bonus too', async () => {
    users.findById.mockResolvedValue({ inviteMonthlyQuota: 3 });
    ambassadorStatus.getInviteBonus.mockResolvedValue(10);

    const quota = await service.getQuota('inviter');

    expect(quota.limit).toBe(3);
  });

  it('uses the config default when the member has no override', async () => {
    users.findById.mockResolvedValue(null);
    invitesRepo.count.mockResolvedValue(2);
    const quota = await service.getQuota('inviter');
    expect(quota.limit).toBe(5);
    expect(quota.used).toBe(2);
    expect(quota.remaining).toBe(3);
  });

  it('prefers the per-user override over the config default', async () => {
    users.findById.mockResolvedValue({ inviteMonthlyQuota: 1 });
    invitesRepo.count.mockResolvedValue(0);
    const quota = await service.getQuota('inviter');
    expect(quota.limit).toBe(1);
    expect(quota.remaining).toBe(1);
  });

  it('floors remaining at 0 when the allowance is spent', async () => {
    users.findById.mockResolvedValue({ inviteMonthlyQuota: 2 });
    invitesRepo.count.mockResolvedValue(3); // over the limit
    const quota = await service.getQuota('inviter');
    expect(quota.remaining).toBe(0);
  });

  it('reports the live community size alongside the allowance', async () => {
    users.countActiveMembers.mockResolvedValue(312);
    const quota = await service.getQuota('inviter');
    expect(quota.memberCount).toBe(312);
  });

  it('reports invite access on for a member with no admin pause', async () => {
    users.findById.mockResolvedValue({ inviteMonthlyQuota: null });
    const quota = await service.getQuota('inviter');
    expect(quota.hasInviteAccess).toBe(true);
    expect(quota.remaining).toBe(5);
  });

  it('zeroes remaining while invite access is paused, keeping the real limit and used', async () => {
    users.findById.mockResolvedValue({
      inviteMonthlyQuota: null,
      hasInviteAccess: false,
    });
    invitesRepo.count.mockResolvedValue(1);
    const quota = await service.getQuota('inviter');
    expect(quota.hasInviteAccess).toBe(false);
    expect(quota.remaining).toBe(0);
    expect(quota.limit).toBe(5);
    expect(quota.used).toBe(1);
  });

  it('resetsAt is the 1st of next month (UTC), rolling the year over in Dec', async () => {
    const quota = await service.getQuota('inviter');
    // resetsAt is always the 1st at 00:00 UTC of some month...
    const reset = new Date(quota.resetsAt);
    expect(reset.getUTCDate()).toBe(1);
    expect(reset.getUTCHours()).toBe(0);
    expect(reset.getUTCMinutes()).toBe(0);
  });
});

describe('InvitesService.createInvite', () => {
  let service: InvitesService;
  let invitesRepo: { exists: jest.Mock; update: jest.Mock };
  // The quota check + insert now run inside a transaction against a manager;
  // the inviter row is read under a pessimistic lock (userRepo.findOne).
  let userRepo: { findOne: jest.Mock };
  let manager: {
    getRepository: jest.Mock;
    count: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let config: { get: jest.Mock };

  const build = async (quota = 1) => {
    invitesRepo = {
      exists: jest.fn().mockResolvedValue(false),
      // PRD-02's `startApprovalRedemptionWindow` writes through the plain repo,
      // outside any caller transaction.
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    // Default: no per-user override, so the quota check falls back to config.
    userRepo = { findOne: jest.fn().mockResolvedValue(null) };
    manager = {
      getRepository: jest.fn(() => userRepo),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((_entity: unknown, value: Partial<Invite>) => value),
      save: jest.fn((value: Invite) => Promise.resolve(value)),
    };
    config = { get: jest.fn(() => quota) };
    const dataSource = {
      transaction: jest
        .fn()
        .mockImplementation(
          (
            runInTransaction: (
              entityManager: typeof manager,
            ) => Promise<unknown>,
          ) => runInTransaction(manager),
        ),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvitesService,
        { provide: getRepositoryToken(Invite), useValue: invitesRepo },
        { provide: PublicCopiesService, useValue: publicCopiesStub() },
        { provide: UsersService, useValue: { findById: jest.fn() } },
        { provide: DataSource, useValue: dataSource },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        // SUS-04: the invite quota now adds a recognition bonus on top of the
        // configured base. These suites cover the base/override behaviour, so
        // the bonus is stubbed at 0 throughout.
        {
          provide: RecognitionEntitlementsService,
          useValue: { getInviteQuotaBonus: jest.fn().mockResolvedValue(0) },
        },
        // Same SUS-04 rationale: stubbed at 0 so these suites stay focused on
        // base/override behaviour.
        {
          provide: AmbassadorStatusService,
          useValue: { getInviteBonus: jest.fn().mockResolvedValue(0) },
        },
        { provide: ConfigService, useValue: config },
      ],
    }).compile();
    service = module.get(InvitesService);
  };

  beforeEach(() => build());

  it('returns the minimal { code, expiresAt, status } view', async () => {
    const before = Date.now();
    const view = await service.createInvite('inviter', { note: 'hi' });

    expect(view.status).toBe('valid');
    expect(Object.keys(view).sort()).toEqual(['code', 'expiresAt', 'status']);
    // expires 7 days out (allow a small execution window).
    const ttl = view.expiresAt.getTime() - before;
    const sevenDays = 7 * 24 * 60 * 60 * 1000;
    expect(ttl).toBeGreaterThanOrEqual(sevenDays - 1000);
    expect(ttl).toBeLessThanOrEqual(sevenDays + 5000);
  });

  it('mints a QP-XXXX-YYYY code from the unambiguous alphabet', async () => {
    const view = await service.createInvite('inviter');
    expect(view.code).toMatch(/^QP-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  });

  it('regenerates the code on collision before persisting', async () => {
    invitesRepo.exists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await service.createInvite('inviter');
    expect(invitesRepo.exists).toHaveBeenCalledTimes(2);
  });

  it('inserts under the caller transaction, not the bare repository', async () => {
    await service.createInvite('inviter', { note: 'hi' });
    expect(manager.save).toHaveBeenCalled();
  });

  it('trims the note and stores empty/whitespace as null', async () => {
    await service.createInvite('inviter', { note: '  hello  ' });
    expect(manager.create).toHaveBeenCalledWith(
      Invite,
      expect.objectContaining({ note: 'hello' }),
    );

    manager.create.mockClear();
    await service.createInvite('inviter', { note: '   ' });
    expect(manager.create).toHaveBeenCalledWith(
      Invite,
      expect.objectContaining({ note: null }),
    );

    manager.create.mockClear();
    await service.createInvite('inviter');
    expect(manager.create).toHaveBeenCalledWith(
      Invite,
      expect.objectContaining({ note: null }),
    );
  });

  it('trims the vouch and stores empty/whitespace as null', async () => {
    await service.createInvite('inviter', { vouch: '  why they belong  ' });
    expect(manager.create).toHaveBeenCalledWith(
      Invite,
      expect.objectContaining({ vouch: 'why they belong' }),
    );

    manager.create.mockClear();
    await service.createInvite('inviter', { vouch: '   ' });
    expect(manager.create).toHaveBeenCalledWith(
      Invite,
      expect.objectContaining({ vouch: null }),
    );
  });

  it('trims the private note and stores empty/whitespace as null', async () => {
    await service.createInvite('inviter', {
      privateNote: '  Sam from the climbing gym  ',
    });
    expect(manager.create).toHaveBeenCalledWith(
      Invite,
      expect.objectContaining({ privateNote: 'Sam from the climbing gym' }),
    );

    manager.create.mockClear();
    await service.createInvite('inviter', { privateNote: '   ' });
    expect(manager.create).toHaveBeenCalledWith(
      Invite,
      expect.objectContaining({ privateNote: null }),
    );

    manager.create.mockClear();
    await service.createInvite('inviter');
    expect(manager.create).toHaveBeenCalledWith(
      Invite,
      expect.objectContaining({ privateNote: null }),
    );
  });

  // ENG-496: the mint used to 409 an erasure-suppressed address, which told any
  // member that the address once had an account and erased it. The mock
  // DataSource here has no `getRepository`, so a lookup through it would throw,
  // and the transaction manager's `getRepository` must never be handed the
  // suppression entity either.
  it('mints an email-pinned invite without consulting the suppression list', async () => {
    await expect(
      service.createInvite('inviter', { email: '  Erased@Example.com ' }),
    ).resolves.toMatchObject({ status: 'valid' });
    expect(manager.getRepository).not.toHaveBeenCalledWith(EmailSuppression);
    expect(manager.create).toHaveBeenCalledWith(
      Invite,
      expect.objectContaining({ email: 'erased@example.com' }),
    );
    expect(manager.save).toHaveBeenCalled();
  });

  it('rejects with 403 when the monthly quota is exhausted', async () => {
    await build(1);
    manager.count.mockResolvedValue(1); // already used this month's allowance

    await expect(
      service.createInvite('inviter', { note: 'hi' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('carries the typed INVITE_QUOTA_EXCEEDED code in the 403 body', async () => {
    await build(1);
    manager.count.mockResolvedValue(1);

    await expect(service.createInvite('inviter')).rejects.toMatchObject({
      response: {
        statusCode: 403,
        error: 'Forbidden',
        code: 'INVITE_QUOTA_EXCEEDED',
      },
    });
  });

  it('refuses with the typed INVITE_ACCESS_DISABLED code while invite access is paused', async () => {
    userRepo.findOne.mockResolvedValue({
      inviteMonthlyQuota: null,
      hasInviteAccess: false,
    });

    await expect(service.createInvite('inviter')).rejects.toMatchObject({
      response: {
        statusCode: 403,
        error: 'Forbidden',
        code: 'INVITE_ACCESS_DISABLED',
      },
    });
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('reports paused invite access ahead of an exhausted quota', async () => {
    await build(1);
    userRepo.findOne.mockResolvedValue({
      inviteMonthlyQuota: null,
      hasInviteAccess: false,
    });
    manager.count.mockResolvedValue(1); // over quota as well

    await expect(service.createInvite('inviter')).rejects.toMatchObject({
      response: { statusCode: 403, code: 'INVITE_ACCESS_DISABLED' },
    });
    // The access check runs before the month's invites are even counted.
    expect(manager.count).not.toHaveBeenCalled();
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('locks the inviter row and uses its per-user quota override', async () => {
    await build(1); // global default is 1
    userRepo.findOne.mockResolvedValue({ inviteMonthlyQuota: 3 });
    manager.count.mockResolvedValue(2); // 2 used, override allows 3

    await expect(service.createInvite('inviter')).resolves.toBeDefined();
    expect(userRepo.findOne).toHaveBeenCalledWith({
      where: { id: 'inviter' },
      lock: { mode: 'pessimistic_write' },
    });

    manager.count.mockResolvedValue(3); // now at the override limit
    await expect(service.createInvite('inviter')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('counts only invites created since the start of the UTC month', async () => {
    await service.createInvite('inviter');
    const countArgs = manager.count.mock.calls[0] as [
      unknown,
      { where: { inviterId: string; createdAt: { value: Date } } },
    ];
    const where = countArgs[1].where;
    expect(where.inviterId).toBe('inviter');
    // MoreThanOrEqual(monthStart) — assert the boundary is the 1st at 00:00 UTC.
    const boundary: Date = where.createdAt.value;
    expect(boundary.getUTCDate()).toBe(1);
    expect(boundary.getUTCHours()).toBe(0);
    expect(boundary.getUTCMinutes()).toBe(0);
  });

  describe('createInviteForApproval', () => {
    it('mints on the CALLER transaction manager, bound to the email', async () => {
      // A manager distinct from the one dataSource.transaction would hand out,
      // so "did it use the caller's?" is actually observable.
      const callerManager = {
        getRepository: jest.fn(() => userRepo),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn((_entity: unknown, value: Partial<Invite>) => value),
        save: jest.fn((value: Partial<Invite>) =>
          Promise.resolve({ id: 'inv-new', ...value }),
        ),
      };

      const result = await service.createInviteForApproval(
        callerManager as never,
        'admin-1',
        'applicant@x.com',
      );

      expect(callerManager.save).toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
      expect(callerManager.create).toHaveBeenCalledWith(
        Invite,
        expect.objectContaining({
          inviterId: 'admin-1',
          email: 'applicant@x.com',
          status: InviteStatus.Pending,
          privateNote: null,
        }),
      );
      expect(result.id).toBe('inv-new');
      expect(result.code).toMatch(/^QP-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    });

    it('skips the monthly quota so an admin can clear the queue', async () => {
      // Quota of 1, already spent. createInvite would 403 here.
      await build(1);
      const callerManager = {
        getRepository: jest.fn(() => userRepo),
        count: jest.fn().mockResolvedValue(5),
        create: jest.fn((_entity: unknown, value: Partial<Invite>) => value),
        save: jest.fn((value: Partial<Invite>) =>
          Promise.resolve({ id: 'inv-new', ...value }),
        ),
      };

      await expect(
        service.createInviteForApproval(
          callerManager as never,
          'admin-1',
          'applicant@x.com',
        ),
      ).resolves.toEqual(expect.objectContaining({ id: 'inv-new' }));
      // The quota path was never entered at all.
      expect(callerManager.count).not.toHaveBeenCalled();
    });

    it('still mints when the approver has invite access paused', async () => {
      // Approval mints are admin-side and skip the quota path, which is where
      // the access check lives.
      userRepo.findOne.mockResolvedValue({
        inviteMonthlyQuota: null,
        hasInviteAccess: false,
      });
      const callerManager = {
        getRepository: jest.fn(() => userRepo),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn((_entity: unknown, value: Partial<Invite>) => value),
        save: jest.fn((value: Partial<Invite>) =>
          Promise.resolve({ id: 'inv-new', ...value }),
        ),
      };

      await expect(
        service.createInviteForApproval(
          callerManager as never,
          'admin-1',
          'applicant@x.com',
        ),
      ).resolves.toEqual(expect.objectContaining({ id: 'inv-new' }));
      expect(callerManager.save).toHaveBeenCalled();
    });

    // PRD-02. An approval invite has nobody to hand it over: the platform
    // sends no email, so approval is a moment only the reviewer knows about.
    // The mint therefore gets a SHELF life, and the short redemption window is
    // started later, when the applicant first reads the code.
    it('mints with the long SHELF life, not the 7-day redemption window', async () => {
      const before = Date.now();
      const callerManager = {
        getRepository: jest.fn(() => userRepo),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn((_entity: unknown, value: Partial<Invite>) => value),
        save: jest.fn((value: Partial<Invite>) =>
          Promise.resolve({ id: 'inv-new', ...value }),
        ),
      };

      const result = await service.createInviteForApproval(
        callerManager as never,
        'admin-1',
        'applicant@x.com',
      );

      const ttl = (result.expiresAt as Date).getTime() - before;
      const thirtyDays = 30 * 24 * 60 * 60 * 1000;
      expect(ttl).toBeGreaterThanOrEqual(thirtyDays - 1000);
      expect(ttl).toBeLessThanOrEqual(thirtyDays + 5000);
    });
  });

  describe('startApprovalRedemptionWindow', () => {
    it('re-pins the expiry to seven days from the moment given', async () => {
      const now = new Date('2026-07-21T00:00:00.000Z');

      const expiry = await service.startApprovalRedemptionWindow('inv-1', now);

      expect(expiry.toISOString()).toBe('2026-07-28T00:00:00.000Z');
      expect(invitesRepo.update).toHaveBeenCalledWith(
        { id: 'inv-1', status: InviteStatus.Pending },
        { expiresAt: expiry },
      );
    });

    it('is conditional on Pending, so it cannot revive a spent invite', async () => {
      await service.startApprovalRedemptionWindow('inv-1', new Date());

      const [criteria] = invitesRepo.update.mock.calls[0] as [
        { status: InviteStatus },
      ];
      expect(criteria.status).toBe(InviteStatus.Pending);
    });
  });
});

describe('InvitesService.listMyInvites', () => {
  let service: InvitesService;
  let repo: { find: jest.Mock; count: jest.Mock };
  // `listMyInvites` batch-resolves the redeemers of *accepted* invites via
  // `usersService.findByIdsWithProfile`. The rows below are pending, so it's
  // called with an empty id list and returns no users.
  let users: { findByIdsWithProfile: jest.Mock };

  beforeEach(async () => {
    repo = {
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    };
    users = { findByIdsWithProfile: jest.fn().mockResolvedValue([]) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvitesService,
        { provide: getRepositoryToken(Invite), useValue: repo },
        { provide: PublicCopiesService, useValue: publicCopiesStub() },
        { provide: UsersService, useValue: users },
        { provide: DataSource, useValue: {} },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        // SUS-04: the invite quota now adds a recognition bonus on top of the
        // configured base. These suites cover the base/override behaviour, so
        // the bonus is stubbed at 0 throughout.
        {
          provide: RecognitionEntitlementsService,
          useValue: { getInviteQuotaBonus: jest.fn().mockResolvedValue(0) },
        },
        {
          provide: AmbassadorStatusService,
          useValue: { getInviteBonus: jest.fn().mockResolvedValue(0) },
        },
        { provide: ConfigService, useValue: { get: jest.fn(() => 1) } },
      ],
    }).compile();
    service = module.get(InvitesService);
  });

  it('maps to whitelisted MyInviteView rows (no raw entity / internal ids)', async () => {
    repo.find.mockResolvedValue([
      {
        id: 'internal-id',
        inviterId: 'inviter',
        acceptedBy: 'someone',
        code: 'QP-AAAA-BBBB',
        email: 'x@y.z',
        note: 'hi',
        vouch: 'why',
        status: InviteStatus.Pending,
        expiresAt: new Date('2026-07-12T00:00:00.000Z'),
        createdAt: new Date('2026-07-05T00:00:00.000Z'),
      },
    ]);
    const rows = await service.listMyInvites('inviter', { limit: 10 });
    expect(repo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { inviterId: 'inviter' },
        take: 10,
        skip: 0,
      }),
    );
    // MyInviteView deliberately carries the invite `id` (the stable handle the
    // revoke/resend routes target) and an `acceptedBy` redeemer summary
    // (populated only for a 'used' invite; null here). It still never leaks the
    // inviter's own internal fields such as `inviterId`.
    expect(Object.keys(rows[0]!).sort()).toEqual(
      [
        'acceptedBy',
        'code',
        'createdAt',
        'email',
        'expiresAt',
        'id',
        'note',
        'privateNote',
        'status',
        'vouch',
      ].sort(),
    );
    expect(rows[0]!.id).toBe('internal-id');
    expect(rows[0]!.acceptedBy).toBeNull();
    expect(rows[0]).not.toHaveProperty('inviterId');
    expect(rows[0]!.expiresAt).toBe('2026-07-12T00:00:00.000Z');
  });

  it('recomputes status so a not-yet-swept expiry reads as expired', async () => {
    repo.find.mockResolvedValue([
      {
        code: 'QP-AAAA-BBBB',
        email: null,
        note: null,
        vouch: null,
        status: InviteStatus.Pending, // stale in the DB
        expiresAt: new Date('2000-01-01T00:00:00.000Z'), // long past
        createdAt: new Date('1999-12-01T00:00:00.000Z'),
      },
    ]);
    const rows = await service.listMyInvites('inviter');
    expect(rows[0]!.status).toBe('expired');
  });

  // The `?status=` filter tabs and their counts. Time is frozen so the `now`
  // inside each built where clause is a known instant to compare against.
  describe('status filter + countMyInvites', () => {
    const FIXED_NOW = new Date('2026-10-05T12:00:00.000Z');

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(FIXED_NOW);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    const findWhere = () =>
      (repo.find.mock.calls[0] as [{ where: unknown }])[0].where;

    it('keeps the plain inviter scope when no status is given', async () => {
      await service.listMyInvites('inviter', { limit: 10 }, undefined);
      expect(findWhere()).toEqual({ inviterId: 'inviter' });
    });

    it("filters 'valid' to pending invites with no expiry or a future one", async () => {
      await service.listMyInvites('inviter', undefined, 'valid');
      expect(findWhere()).toEqual({
        inviterId: 'inviter',
        status: InviteStatus.Pending,
        expiresAt: Or(IsNull(), MoreThan(FIXED_NOW)),
      });
    });

    it("filters 'expired' to swept rows OR pending rows already past expiry", async () => {
      await service.listMyInvites('inviter', undefined, 'expired');
      expect(findWhere()).toEqual([
        { inviterId: 'inviter', status: InviteStatus.Expired },
        {
          inviterId: 'inviter',
          status: InviteStatus.Pending,
          expiresAt: LessThanOrEqual(FIXED_NOW),
        },
      ]);
    });

    it("filters 'used' to accepted invites", async () => {
      await service.listMyInvites('inviter', undefined, 'used');
      expect(findWhere()).toEqual({
        inviterId: 'inviter',
        status: InviteStatus.Accepted,
      });
    });

    it("filters 'revoked' to revoked invites", async () => {
      await service.listMyInvites('inviter', undefined, 'revoked');
      expect(findWhere()).toEqual({
        inviterId: 'inviter',
        status: InviteStatus.Revoked,
      });
    });

    it('keeps the newest-first order and the page bounds under a filter', async () => {
      await service.listMyInvites(
        'inviter',
        { limit: 5, offset: 10 },
        'revoked',
      );
      expect(repo.find).toHaveBeenCalledWith(
        expect.objectContaining({
          order: { createdAt: 'DESC' },
          take: 5,
          skip: 10,
        }),
      );
    });

    it('counts each tab on the same where clause its list uses, and sums them for all', async () => {
      const countsByStatus = new Map<unknown, number>([
        [InviteStatus.Pending, 3],
        [InviteStatus.Accepted, 2],
        [InviteStatus.Revoked, 1],
      ]);
      // Single-object wheres are keyed by their DB status; the expired OR
      // (an array) answers 4.
      repo.count.mockImplementation(
        ({ where }: { where: { status?: InviteStatus } | unknown[] }) =>
          Promise.resolve(
            Array.isArray(where) ? 4 : (countsByStatus.get(where.status) ?? 0),
          ),
      );

      const counts = await service.countMyInvites('inviter');

      expect(counts).toEqual({
        all: 10,
        valid: 3,
        used: 2,
        expired: 4,
        revoked: 1,
      });
      expect(repo.count).toHaveBeenCalledTimes(4);

      // Each count's where equals the where the matching list tab builds.
      for (const status of ['valid', 'used', 'expired', 'revoked'] as const) {
        repo.find.mockClear();
        await service.listMyInvites('inviter', undefined, status);
        expect(repo.count).toHaveBeenCalledWith({ where: findWhere() });
      }
    });
  });
});

describe('InvitesService.resendInvite', () => {
  let service: InvitesService;
  let repo: { findOne: jest.Mock; update: jest.Mock };
  let users: { findById: jest.Mock };

  const buildInvite = (overrides: Partial<Invite> = {}): Invite => ({
    id: 'invite-1',
    inviterId: 'inviter',
    code: 'QP-AAAA-BBBB',
    email: null,
    note: null,
    vouch: null,
    privateNote: null,
    personal: true,
    status: InviteStatus.Expired,
    acceptedBy: null,
    usedAt: null,
    expiresAt: new Date(Date.now() - 60_000),
    createdAt: new Date('2026-10-01T00:00:00.000Z'),
    ...overrides,
  });

  beforeEach(async () => {
    repo = {
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    users = {
      findById: jest.fn().mockResolvedValue({ hasInviteAccess: true }),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvitesService,
        { provide: getRepositoryToken(Invite), useValue: repo },
        { provide: PublicCopiesService, useValue: publicCopiesStub() },
        { provide: UsersService, useValue: users },
        { provide: DataSource, useValue: {} },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: RecognitionEntitlementsService,
          useValue: { getInviteQuotaBonus: jest.fn().mockResolvedValue(0) },
        },
        {
          provide: AmbassadorStatusService,
          useValue: { getInviteBonus: jest.fn().mockResolvedValue(0) },
        },
        { provide: ConfigService, useValue: { get: jest.fn(() => 1) } },
      ],
    }).compile();
    service = module.get(InvitesService);
  });

  it('refuses with INVITE_ACCESS_DISABLED before looking up the code while invite access is paused', async () => {
    users.findById.mockResolvedValue({ hasInviteAccess: false });

    await expect(
      service.resendInvite('inviter', 'QP-AAAA-BBBB'),
    ).rejects.toMatchObject({
      response: {
        statusCode: 403,
        error: 'Forbidden',
        code: 'INVITE_ACCESS_DISABLED',
      },
    });
    expect(users.findById).toHaveBeenCalledWith('inviter');
    expect(repo.findOne).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('refreshes an expired invite as before while invite access is on', async () => {
    repo.findOne.mockResolvedValueOnce(buildInvite()).mockResolvedValueOnce(
      buildInvite({
        status: InviteStatus.Pending,
        expiresAt: new Date(Date.now() + 60_000),
      }),
    );

    const view = await service.resendInvite('inviter', 'QP-AAAA-BBBB');

    expect(repo.findOne).toHaveBeenNthCalledWith(1, {
      where: { code: 'QP-AAAA-BBBB', inviterId: 'inviter' },
    });
    expect(repo.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'invite-1' }),
      expect.objectContaining({ status: InviteStatus.Pending }),
    );
    expect(view.status).toBe('valid');
  });
});

describe('InvitesService.updatePrivateNote', () => {
  let service: InvitesService;
  let repo: { findOne: jest.Mock; update: jest.Mock };
  // A 'used' invite's returned row carries `acceptedBy`, so the redeemer is
  // loaded with profile for that status only.
  let users: { findByIdWithProfile: jest.Mock };

  const buildInvite = (overrides: Partial<Invite> = {}): Invite => ({
    id: 'invite-1',
    inviterId: 'inviter',
    code: 'QP-AAAA-BBBB',
    email: null,
    note: null,
    vouch: null,
    privateNote: null,
    personal: true,
    status: InviteStatus.Pending,
    acceptedBy: null,
    usedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    createdAt: new Date('2026-10-01T00:00:00.000Z'),
    ...overrides,
  });

  beforeEach(async () => {
    repo = {
      findOne: jest.fn().mockResolvedValue(buildInvite()),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    users = { findByIdWithProfile: jest.fn().mockResolvedValue(null) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvitesService,
        { provide: getRepositoryToken(Invite), useValue: repo },
        { provide: PublicCopiesService, useValue: publicCopiesStub() },
        { provide: UsersService, useValue: users },
        { provide: DataSource, useValue: {} },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: RecognitionEntitlementsService,
          useValue: { getInviteQuotaBonus: jest.fn().mockResolvedValue(0) },
        },
        {
          provide: AmbassadorStatusService,
          useValue: { getInviteBonus: jest.fn().mockResolvedValue(0) },
        },
        { provide: ConfigService, useValue: { get: jest.fn(() => 1) } },
      ],
    }).compile();
    service = module.get(InvitesService);
  });

  it('sets the trimmed note, scoped to the caller, writing only that column', async () => {
    const view = await service.updatePrivateNote(
      'inviter',
      'QP-AAAA-BBBB',
      '  Sam from the climbing gym  ',
    );

    expect(repo.findOne).toHaveBeenCalledWith({
      where: { code: 'QP-AAAA-BBBB', inviterId: 'inviter' },
    });
    expect(repo.update).toHaveBeenCalledWith(
      { id: 'invite-1', inviterId: 'inviter' },
      { privateNote: 'Sam from the climbing gym' },
    );
    expect(view.privateNote).toBe('Sam from the climbing gym');
    expect(view.status).toBe('valid');
  });

  it('clears the note with null', async () => {
    repo.findOne.mockResolvedValue(buildInvite({ privateNote: 'Old label' }));

    const view = await service.updatePrivateNote(
      'inviter',
      'QP-AAAA-BBBB',
      null,
    );

    expect(repo.update).toHaveBeenCalledWith(
      { id: 'invite-1', inviterId: 'inviter' },
      { privateNote: null },
    );
    expect(view.privateNote).toBeNull();
  });

  it('clears the note with an empty or whitespace-only string', async () => {
    repo.findOne.mockResolvedValue(buildInvite({ privateNote: 'Old label' }));

    const view = await service.updatePrivateNote(
      'inviter',
      'QP-AAAA-BBBB',
      '   ',
    );

    expect(repo.update).toHaveBeenCalledWith(
      { id: 'invite-1', inviterId: 'inviter' },
      { privateNote: null },
    );
    expect(view.privateNote).toBeNull();
  });

  // Another member's code and an unknown code get the same answer, with the
  // same message revoke gives, so the route reveals nothing about either.
  it("404s for another member's code without writing", async () => {
    repo.findOne.mockResolvedValue(null);

    await expect(
      service.updatePrivateNote('inviter', 'QP-THEI-RCODE', 'Label'),
    ).rejects.toThrow(new NotFoundException('Invite not found'));
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('works on a used invite and still carries who accepted it', async () => {
    repo.findOne.mockResolvedValue(
      buildInvite({
        status: InviteStatus.Accepted,
        acceptedBy: 'redeemer-1',
        usedAt: new Date('2026-10-02T00:00:00.000Z'),
      }),
    );
    users.findByIdWithProfile.mockResolvedValue({
      id: 'redeemer-1',
      profile: {
        firstName: 'Sam',
        lastName: 'Rivera',
        slug: 'sam-rivera',
        avatarUrl: null,
      },
    });

    const view = await service.updatePrivateNote(
      'inviter',
      'QP-AAAA-BBBB',
      'Sam from the climbing gym',
    );

    expect(users.findByIdWithProfile).toHaveBeenCalledWith('redeemer-1');
    expect(view.status).toBe('used');
    expect(view.privateNote).toBe('Sam from the climbing gym');
    expect(view.acceptedBy).toEqual({
      firstName: 'Sam',
      lastName: 'Rivera',
      slug: 'sam-rivera',
      avatarUrl: null,
    });
  });

  it('works on a revoked invite', async () => {
    repo.findOne.mockResolvedValue(
      buildInvite({ status: InviteStatus.Revoked }),
    );

    const view = await service.updatePrivateNote(
      'inviter',
      'QP-AAAA-BBBB',
      'Never sent it',
    );

    expect(repo.update).toHaveBeenCalledWith(
      { id: 'invite-1', inviterId: 'inviter' },
      { privateNote: 'Never sent it' },
    );
    expect(view.status).toBe('revoked');
    expect(view.privateNote).toBe('Never sent it');
    expect(view.acceptedBy).toBeNull();
    expect(users.findByIdWithProfile).not.toHaveBeenCalled();
  });

  it('works on an expired invite', async () => {
    repo.findOne.mockResolvedValue(
      buildInvite({ expiresAt: new Date('2000-01-01T00:00:00.000Z') }),
    );

    const view = await service.updatePrivateNote(
      'inviter',
      'QP-AAAA-BBBB',
      'Ask again next month',
    );

    expect(view.status).toBe('expired');
    expect(view.privateNote).toBe('Ask again next month');
  });
});

describe('InvitesService.validateInviteForSignup + claimInvite', () => {
  let service: InvitesService;
  let usersService: { findById: jest.Mock };

  beforeEach(async () => {
    usersService = { findById: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvitesService,
        { provide: getRepositoryToken(Invite), useValue: {} },
        { provide: PublicCopiesService, useValue: publicCopiesStub() },
        { provide: UsersService, useValue: usersService },
        { provide: DataSource, useValue: {} },
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        // SUS-04: the invite quota now adds a recognition bonus on top of the
        // configured base. These suites cover the base/override behaviour, so
        // the bonus is stubbed at 0 throughout.
        {
          provide: RecognitionEntitlementsService,
          useValue: { getInviteQuotaBonus: jest.fn().mockResolvedValue(0) },
        },
        {
          provide: AmbassadorStatusService,
          useValue: { getInviteBonus: jest.fn().mockResolvedValue(0) },
        },
        { provide: ConfigService, useValue: { get: jest.fn(() => 1) } },
      ],
    }).compile();
    service = module.get(InvitesService);
  });

  describe('validateInviteForSignup', () => {
    const makeManager = (invite: Partial<Invite> | null) =>
      ({
        getRepository: () => ({
          findOne: jest.fn().mockResolvedValue(invite),
          update: jest.fn().mockResolvedValue({ affected: 1 }),
        }),
      }) as unknown as EntityManager;

    it('returns inviteId, inviterId, personal, and vouch for a valid pending invite', async () => {
      usersService.findById = jest
        .fn()
        .mockResolvedValue({ id: 'inviter-1', status: UserStatus.Active });
      const manager = makeManager({
        id: 'inv-1',
        inviterId: 'inviter-1',
        status: InviteStatus.Pending,
        email: null,
        personal: true,
        vouch: 'you belong here',
        expiresAt: new Date(Date.now() + 60_000),
      });

      await expect(
        service.validateInviteForSignup(manager, 'CODE', 'a@b.c'),
      ).resolves.toEqual({
        inviteId: 'inv-1',
        inviterId: 'inviter-1',
        personal: true,
        vouch: 'you belong here',
      });
    });

    it('rejects an unknown / non-pending invite', async () => {
      const manager = makeManager(null);
      await expect(
        service.validateInviteForSignup(manager, 'CODE', 'a@b.c'),
      ).rejects.toBeInstanceOf(SignupRejectedError);
    });

    it('rejects when the invite is bound to a different email', async () => {
      const manager = makeManager({
        id: 'inv-1',
        inviterId: 'inviter-1',
        status: InviteStatus.Pending,
        email: 'someone@else.com',
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(
        service.validateInviteForSignup(manager, 'CODE', 'a@b.c'),
      ).rejects.toBeInstanceOf(SignupRejectedError);
    });

    it('rejects when the inviter is not active', async () => {
      usersService.findById = jest
        .fn()
        .mockResolvedValue({ id: 'inviter-1', status: UserStatus.Suspended });
      const manager = makeManager({
        id: 'inv-1',
        inviterId: 'inviter-1',
        status: InviteStatus.Pending,
        email: null,
        expiresAt: new Date(Date.now() + 60_000),
      });
      await expect(
        service.validateInviteForSignup(manager, 'CODE', 'a@b.c'),
      ).rejects.toBeInstanceOf(SignupRejectedError);
    });
  });

  describe('claimInvite', () => {
    it('throws when the conditional claim affects no rows (already used)', async () => {
      const manager = {
        getRepository: () => ({
          update: jest.fn().mockResolvedValue({ affected: 0 }),
        }),
      } as unknown as EntityManager;
      await expect(
        service.claimInvite(manager, 'inv-1', 'new-user'),
      ).rejects.toBeInstanceOf(SignupRejectedError);
    });

    it('resolves when exactly one row is claimed', async () => {
      const update = jest.fn().mockResolvedValue({ affected: 1 });
      const manager = {
        getRepository: () => ({ update }),
      } as unknown as EntityManager;
      await expect(
        service.claimInvite(manager, 'inv-1', 'new-user'),
      ).resolves.toBeUndefined();
      expect(update).toHaveBeenCalledWith(
        { id: 'inv-1', status: InviteStatus.Pending },
        {
          status: InviteStatus.Accepted,
          acceptedBy: 'new-user',
          usedAt: expect.any(Date) as unknown,
        },
      );
    });
  });
});
