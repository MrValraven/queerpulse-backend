import { ExecutionContext } from '@nestjs/common';
import { CinemaAccessGuard } from './cinema-access.guard';
import { CinemaAccessService } from './cinema-access.service';

const contextFor = (user: { userId: string; role?: string } | undefined) =>
  ({
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  }) as unknown as ExecutionContext;

describe('CinemaAccessGuard', () => {
  let access: { hasAccess: jest.Mock };
  let guard: CinemaAccessGuard;

  beforeEach(() => {
    access = { hasAccess: jest.fn().mockResolvedValue(true) };
    guard = new CinemaAccessGuard(access as unknown as CinemaAccessService);
  });

  it('passes a grant holder', async () => {
    await expect(
      guard.canActivate(contextFor({ userId: 'member-1' })),
    ).resolves.toBe(true);
    expect(access.hasAccess).toHaveBeenCalledWith('member-1');
  });

  it('refuses once the grant is revoked', async () => {
    access.hasAccess.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await guard.canActivate(contextFor({ userId: 'member-1' }));
    await expect(
      guard.canActivate(contextFor({ userId: 'member-1' })),
    ).rejects.toMatchObject({
      response: { code: 'cinema_access_required', statusCode: 403 },
    });
  });

  it('refuses a staff member with no grant: staff hold no implicit access', async () => {
    access.hasAccess.mockResolvedValue(false);
    await expect(
      guard.canActivate(contextFor({ userId: 'mod-1', role: 'moderator' })),
    ).rejects.toMatchObject({
      response: { code: 'cinema_access_required', statusCode: 403 },
    });
  });

  it('refuses a request with no signed-in member without reading a grant', async () => {
    await expect(
      guard.canActivate(contextFor(undefined)),
    ).rejects.toMatchObject({
      response: { code: 'cinema_access_required', statusCode: 403 },
    });
    expect(access.hasAccess).not.toHaveBeenCalled();
  });
});
