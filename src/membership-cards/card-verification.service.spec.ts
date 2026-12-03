import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { UserRole, UserStatus } from '../users/entities/user.entity';
import { CardVerificationService } from './card-verification.service';
import { MembershipCardStatus } from './entities/membership-card.entity';

// An external https avatar, which `toImageUrl` passes through untouched, so
// these specs need no image base URL wired up.
const HOLDER_AVATAR = 'https://images.test/rita.jpg';

// The scanner, when signed in. Only a caller who may load a member-only image
// (an active member, or platform staff) is handed the holder's photo URL.
const MEMBER_VIEWER: CurrentUserData = {
  userId: 'scanner-1',
  email: 'scanner@example.test',
  status: UserStatus.Active,
  role: UserRole.Member,
};

function makeService() {
  const tokens = {
    verify: jest.fn().mockReturnValue({ cardId: 'card-1', codeVersion: 1 }),
  };
  const cards = {
    cardById: jest.fn().mockResolvedValue({
      id: 'card-1',
      programId: 'prog-1',
      userId: 'user-1',
      serial: 'AQ-7K4M2',
      status: MembershipCardStatus.Active,
      issuedAt: new Date('2026-02-01T00:00:00Z'),
      expiresAt: null,
      revokedReason: 'Left under a safety report',
      codeVersion: 1,
      isPhotoHidden: false,
    }),
  };
  const programs = {
    findOne: jest.fn().mockResolvedValue({
      id: 'prog-1',
      issuerId: 'com-1',
      isEnabled: true,
      allowsMemberPhoto: false,
      photoStyle: 'color',
    }),
  };
  const communities = {
    findOne: jest.fn().mockResolvedValue({
      id: 'com-1',
      name: 'Azores Queer',
      frozenAt: null,
      archivedAt: null,
    }),
  };
  const members = {
    findOne: jest.fn().mockResolvedValue({ role: 'member' }),
  };
  const users = {
    findOne: jest.fn().mockResolvedValue({
      firstName: 'Rita',
      lastName: 'V',
      avatarUrl: HOLDER_AVATAR,
      photoVisible: true,
      user: { status: UserStatus.Active },
    }),
  };
  // Records a resolved verification. Stubbed as a plain spy because the real
  // one never awaits and never rejects: the service treats it as fire and
  // forget, so nothing here needs to resolve.
  const scanLog = { record: jest.fn() };
  const service = new CardVerificationService(
    tokens as never,
    cards as never,
    scanLog as never,
    programs as never,
    communities as never,
    members as never,
    users as never,
  );
  return {
    service,
    tokens,
    cards,
    scanLog,
    programs,
    communities,
    members,
    users,
  };
}

describe('CardVerificationService.verify', () => {
  it('returns the thin payload for a valid card', async () => {
    const { service } = makeService();
    const result = await service.verify('good.token');
    expect(result).toEqual({
      status: 'active',
      issuerName: 'Azores Queer',
      holderName: 'Rita V',
      role: 'member',
      serial: 'AQ-7K4M2',
      memberSince: '2026-02-01T00:00:00.000Z',
      hasPhoto: false,
      holderPronouns: null,
      holderPhotoUrl: null,
      photoStyle: 'color',
    });
  });

  it('returns null for a token that does not verify', async () => {
    const { service, tokens } = makeService();
    tokens.verify.mockReturnValue(null);
    expect(await service.verify('bad.token')).toBeNull();
  });

  it('returns null when the token verifies but the card is gone', async () => {
    const { service, cards } = makeService();
    cards.cardById.mockResolvedValue(null);
    expect(await service.verify('good.token')).toBeNull();
  });

  it('records one verification once the token resolves to a card', async () => {
    const { service, scanLog } = makeService();
    await service.verify('good.token');
    expect(scanLog.record).toHaveBeenCalledTimes(1);
    expect(scanLog.record).toHaveBeenCalledWith('card-1', 'active');
  });

  it('records the outcome, so a revoked presentation is distinguishable', async () => {
    const { service, scanLog, communities } = makeService();
    communities.findOne.mockResolvedValue({
      id: 'com-1',
      name: 'Azores Queer',
      frozenAt: null,
      archivedAt: new Date('2026-08-20T00:00:00Z'),
    });
    await service.verify('good.token');
    expect(scanLog.record).toHaveBeenCalledWith('card-1', 'revoked');
  });

  it('records nothing for a token that does not verify', async () => {
    const { service, scanLog, tokens } = makeService();
    tokens.verify.mockReturnValue(null);
    await service.verify('bad.token');
    expect(scanLog.record).not.toHaveBeenCalled();
  });

  it('records nothing when the token resolves to no card', async () => {
    const { service, scanLog, cards } = makeService();
    cards.cardById.mockResolvedValue(null);
    await service.verify('good.token');
    expect(scanLog.record).not.toHaveBeenCalled();
  });

  // Spec §L.2
  it('reports suspended while the issuing community is frozen', async () => {
    const { service, communities } = makeService();
    communities.findOne.mockResolvedValue({
      id: 'com-1',
      name: 'Azores Queer',
      frozenAt: new Date('2026-08-20T00:00:00Z'),
      archivedAt: null,
    });
    expect((await service.verify('good.token'))?.status).toBe('suspended');
  });

  it('reports revoked when the issuing community is archived', async () => {
    const { service, communities } = makeService();
    communities.findOne.mockResolvedValue({
      id: 'com-1',
      name: 'Azores Queer',
      frozenAt: null,
      archivedAt: new Date('2026-08-20T00:00:00Z'),
    });
    expect((await service.verify('good.token'))?.status).toBe('revoked');
  });

  it('never discloses the revocation reason', async () => {
    const { service, cards } = makeService();
    cards.cardById.mockResolvedValue({
      id: 'card-1',
      programId: 'prog-1',
      userId: 'user-1',
      serial: 'AQ-7K4M2',
      status: MembershipCardStatus.Revoked,
      issuedAt: new Date('2026-02-01T00:00:00Z'),
      expiresAt: null,
      revokedReason: 'Left under a safety report',
      codeVersion: 1,
      isPhotoHidden: false,
    });
    const result = await service.verify('good.token');
    expect(JSON.stringify(result)).not.toContain('safety report');
    expect(result?.status).toBe('revoked');
  });

  // The fallback is the verifier's page to print, in the verifier's language.
  it('sends a null name when the holder has no profile row', async () => {
    const { service, users } = makeService();
    users.findOne.mockResolvedValue(null);
    expect((await service.verify('good.token'))?.holderName).toBeNull();
  });

  it('sends a null name when the profile carries no name', async () => {
    const { service, users } = makeService();
    users.findOne.mockResolvedValue({
      firstName: '',
      lastName: '',
      avatarUrl: null,
      photoVisible: true,
      user: { status: UserStatus.Active },
    });
    expect((await service.verify('good.token'))?.holderName).toBeNull();
  });

  it('joins the holder account when reading the profile', async () => {
    const { service, users } = makeService();
    await service.verify('good.token');
    expect(users.findOne).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      relations: { user: true },
    });
  });

  it.each([UserStatus.Suspended, UserStatus.Deactivated])(
    'reports suspended when the holder account is %s',
    async (holderStatus) => {
      const { service, users, scanLog } = makeService();
      users.findOne.mockResolvedValue({
        firstName: 'Rita',
        lastName: 'V',
        avatarUrl: HOLDER_AVATAR,
        photoVisible: true,
        user: { status: holderStatus },
      });
      const result = await service.verify('good.token');
      expect(result?.status).toBe('suspended');
      expect(scanLog.record).toHaveBeenCalledWith('card-1', 'suspended');
    },
  );

  // SEC-22
  it('names no holder or community for a holder whose account is paused', async () => {
    const { service, users } = makeService();
    users.findOne.mockResolvedValue({
      firstName: 'Rita',
      lastName: 'V',
      pronouns: 'she/her',
      avatarUrl: HOLDER_AVATAR,
      photoVisible: true,
      user: { status: UserStatus.Deactivated },
    });
    const result = await service.verify('good.token');
    expect(result?.status).toBe('suspended');
    expect(result?.holderName).toBeNull();
    expect(result?.issuerName).toBe('');
    expect(result?.role).toBe('');
    expect(result?.holderPronouns).toBeNull();
  });

  it('hands a door no face for a holder whose account is suspended', async () => {
    const { service, programs, users } = makeService();
    programs.findOne.mockResolvedValue({
      id: 'prog-1',
      issuerId: 'com-1',
      isEnabled: true,
      allowsMemberPhoto: true,
      photoStyle: 'color',
    });
    users.findOne.mockResolvedValue({
      firstName: 'Rita',
      lastName: 'V',
      avatarUrl: HOLDER_AVATAR,
      photoVisible: true,
      user: { status: UserStatus.Suspended },
    });
    expect(
      (await service.verify('good.token', MEMBER_VIEWER))?.holderPhotoUrl,
    ).toBeNull();
  });

  // The generation check behind "replace a lost card". The row is untouched;
  // only the code the paper carries has moved on.
  it('returns null when the scanned code is a superseded generation', async () => {
    const { service, cards } = makeService();
    cards.cardById.mockResolvedValue({
      id: 'card-1',
      programId: 'prog-1',
      userId: 'user-1',
      serial: 'AQ-7K4M2',
      status: MembershipCardStatus.Active,
      issuedAt: new Date('2026-02-01T00:00:00Z'),
      expiresAt: null,
      revokedReason: null,
      codeVersion: 2,
      isPhotoHidden: false,
    });
    expect(await service.verify('printed.token')).toBeNull();
  });

  it('reports hasPhoto true when the programme prints photos and the holder has one', async () => {
    const { service, programs } = makeService();
    programs.findOne.mockResolvedValue({
      id: 'prog-1',
      issuerId: 'com-1',
      isEnabled: true,
      allowsMemberPhoto: true,
    });
    expect((await service.verify('good.token'))?.hasPhoto).toBe(true);
  });

  it('reports hasPhoto false when the holder vetoed their own photo', async () => {
    const { service, programs, cards } = makeService();
    programs.findOne.mockResolvedValue({
      id: 'prog-1',
      issuerId: 'com-1',
      isEnabled: true,
      allowsMemberPhoto: true,
    });
    cards.cardById.mockResolvedValue({
      id: 'card-1',
      programId: 'prog-1',
      userId: 'user-1',
      serial: 'AQ-7K4M2',
      status: MembershipCardStatus.Active,
      issuedAt: new Date('2026-02-01T00:00:00Z'),
      expiresAt: null,
      revokedReason: null,
      codeVersion: 1,
      isPhotoHidden: true,
    });
    expect((await service.verify('good.token'))?.hasPhoto).toBe(false);
  });

  it('sends the visible face on an active card that prints photos', async () => {
    const { service, programs } = makeService();
    programs.findOne.mockResolvedValue({
      id: 'prog-1',
      issuerId: 'com-1',
      isEnabled: true,
      allowsMemberPhoto: true,
      photoStyle: 'color',
    });
    const result = await service.verify('good.token', MEMBER_VIEWER);
    expect(result?.hasPhoto).toBe(true);
    expect(result?.holderPhotoUrl).toBe(HOLDER_AVATAR);
  });

  describe('who receives the holder photo', () => {
    function makePhotoCardService() {
      const built = makeService();
      built.programs.findOne.mockResolvedValue({
        id: 'prog-1',
        issuerId: 'com-1',
        isEnabled: true,
        allowsMemberPhoto: true,
        photoStyle: 'color',
      });
      return built;
    }

    it('sends a signed-out scanner the name and validity with no photo URL', async () => {
      const { service } = makePhotoCardService();
      const result = await service.verify('good.token', null);
      expect(result?.status).toBe('active');
      expect(result?.holderName).toBe('Rita V');
      // The card still says it carries a face, so the door compares the
      // person against the printed one.
      expect(result?.hasPhoto).toBe(true);
      expect(result?.holderPhotoUrl).toBeNull();
    });

    it('defaults to the signed-out answer when no viewer is passed', async () => {
      const { service } = makePhotoCardService();
      expect((await service.verify('good.token'))?.holderPhotoUrl).toBeNull();
    });

    it('sends no photo URL to a signed-in scanner whose account is suspended', async () => {
      const { service } = makePhotoCardService();
      const result = await service.verify('good.token', {
        ...MEMBER_VIEWER,
        status: UserStatus.Suspended,
      });
      expect(result?.holderName).toBe('Rita V');
      expect(result?.holderPhotoUrl).toBeNull();
    });

    it('sends the photo URL to platform staff whatever their account state', async () => {
      const { service } = makePhotoCardService();
      const result = await service.verify('good.token', {
        ...MEMBER_VIEWER,
        status: UserStatus.Suspended,
        role: UserRole.Moderator,
      });
      expect(result?.holderPhotoUrl).toBe(HOLDER_AVATAR);
    });

    it('answers mayViewerSeeHolderPhoto for each kind of caller', () => {
      expect(CardVerificationService.mayViewerSeeHolderPhoto(null)).toBe(false);
      expect(
        CardVerificationService.mayViewerSeeHolderPhoto(MEMBER_VIEWER),
      ).toBe(true);
      expect(
        CardVerificationService.mayViewerSeeHolderPhoto({
          ...MEMBER_VIEWER,
          status: UserStatus.Suspended,
        }),
      ).toBe(false);
      expect(
        CardVerificationService.mayViewerSeeHolderPhoto({
          ...MEMBER_VIEWER,
          status: UserStatus.Suspended,
          role: UserRole.Admin,
        }),
      ).toBe(true);
    });
  });

  // The profile-wide "Show your photo" switch, the same gate the issuer
  // roster applies through `toVisibleAvatarUrl`.
  it('hands a door no face when the holder turned their photo off', async () => {
    const { service, programs, users } = makeService();
    programs.findOne.mockResolvedValue({
      id: 'prog-1',
      issuerId: 'com-1',
      isEnabled: true,
      allowsMemberPhoto: true,
      photoStyle: 'color',
    });
    users.findOne.mockResolvedValue({
      firstName: 'Rita',
      lastName: 'V',
      avatarUrl: HOLDER_AVATAR,
      photoVisible: false,
      user: { status: UserStatus.Active },
    });
    const result = await service.verify('good.token', MEMBER_VIEWER);
    expect(result?.hasPhoto).toBe(false);
    expect(result?.holderPhotoUrl).toBeNull();
  });

  it('reports hasPhoto false when the holder has no avatar at all', async () => {
    const { service, programs, users } = makeService();
    programs.findOne.mockResolvedValue({
      id: 'prog-1',
      issuerId: 'com-1',
      isEnabled: true,
      allowsMemberPhoto: true,
    });
    users.findOne.mockResolvedValue({
      firstName: 'Rita',
      lastName: 'V',
      avatarUrl: null,
      photoVisible: true,
      user: { status: UserStatus.Active },
    });
    expect((await service.verify('good.token'))?.hasPhoto).toBe(false);
  });
});
