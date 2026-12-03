import {
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { AuthController, signedOutPushEndpoint } from './auth.controller';
import { AuthService } from './auth.service';
import { UsersService } from '../users/users.service';
import { SignupRejectedError } from './errors/signup-rejected.error';
import { encodeOAuthState } from './oauth-state';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import { MediaCropService } from '../media-crops/media-crops.service';
import { FeatureAccessService } from '../early-access/feature-access.service';
import { JoinRequestsService } from '../membership/join-requests.service';
import { PushService } from '../push/push.service';
import {
  CURRENT_GUIDELINES_VERSION,
  CURRENT_TERMS_VERSION,
} from '../consent/policy-versions';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { IS_PUBLIC_KEY } from './decorators/public.decorator';
import { SocketTicketService } from './socket-ticket.service';
import { SocketTicketThrottlerGuard } from './socket-ticket-throttler.guard';

const FRONTEND = 'https://app.example.com';

interface AuthServiceMock {
  validateOrCreateGoogleUser: jest.Mock;
  issueTokens: jest.Mock;
  revokeSessionForToken: jest.Mock;
  rotateRefreshToken: jest.Mock;
  revokeRefreshToken: jest.Mock;
  findPresentedSession: jest.Mock;
  revokeNamedSessionOfUser: jest.Mock;
  revokeAllForUser: jest.Mock;
  suspensionInfoFor: jest.Mock;
  staffRolesFor: jest.Mock;
  verifyAccessToken: jest.Mock;
  mintReauthToken: jest.Mock;
}

function makeRes() {
  return {
    cookie: jest.fn(),
    clearCookie: jest.fn(),
    redirect: jest.fn<void, [string]>(),
  };
}

function makeReq(partial: Record<string, unknown> = {}): Request {
  return {
    cookies: {},
    headers: {},
    query: {},
    ...partial,
  } as unknown as Request;
}

function makeConfig(nodeEnv = 'test', domain?: string) {
  return {
    get: jest.fn((key: string) => {
      if (key === 'app.nodeEnv') return nodeEnv;
      if (key === 'auth.cookieDomain') return domain;
      return undefined;
    }),
    getOrThrow: jest.fn((key: string) => {
      if (key === 'app.frontendUrl') return FRONTEND;
      // Cookie max-ages are derived from the configured JWT TTLs.
      if (key === 'auth.jwtAccessTtlMs') return 15 * 60 * 1000;
      if (key === 'auth.jwtRefreshTtlMs') return 30 * 24 * 60 * 60 * 1000;
      return 'x';
    }),
  };
}

function build(configNodeEnv = 'test', domain?: string) {
  const authService: AuthServiceMock = {
    validateOrCreateGoogleUser: jest.fn(),
    issueTokens: jest.fn(),
    revokeSessionForToken: jest.fn().mockResolvedValue(undefined),
    rotateRefreshToken: jest.fn(),
    revokeRefreshToken: jest.fn().mockResolvedValue(undefined),
    findPresentedSession: jest.fn().mockResolvedValue(null),
    revokeNamedSessionOfUser: jest.fn().mockResolvedValue(false),
    revokeAllForUser: jest.fn().mockResolvedValue(undefined),
    suspensionInfoFor: jest
      .fn()
      .mockResolvedValue({ suspendedUntil: null, suspension: null }),
    staffRolesFor: jest.fn().mockResolvedValue([]),
    verifyAccessToken: jest.fn(),
    mintReauthToken: jest.fn(),
  };
  const usersService = {
    findByIdWithProfile: jest.fn(),
    findByGoogleId: jest.fn(),
    hasGoogleIdentity: jest.fn().mockResolvedValue(false),
  };
  const config = makeConfig(configNodeEnv, domain);
  const mediaCropService = { getMany: jest.fn().mockResolvedValue(new Map()) };
  // PRD-14. Defaults to "this address never applied", so every existing case
  // keeps falling through to the unchanged `signInErrorUrl` redirect.
  const joinRequestsService = {
    recoverStatusTokenForVerifiedEmail: jest.fn().mockResolvedValue(null),
  };
  const pushService = {
    removeSubscription: jest.fn().mockResolvedValue(undefined),
  };
  const socketTickets = {
    mint: jest.fn().mockReturnValue({ ticket: 'st_test', ttlMs: 30_000 }),
  };
  // Defaults to "no early-access grants", so every existing `me` case sees an
  // empty `earlyAccessFeatures`.
  const featureAccess = {
    earlyAccessFeaturesFor: jest.fn().mockResolvedValue([]),
  };
  const controller = new AuthController(
    authService as unknown as AuthService,
    usersService as unknown as UsersService,
    config as unknown as ConfigService,
    mediaCropService as unknown as MediaCropService,
    joinRequestsService as unknown as JoinRequestsService,
    pushService as unknown as PushService,
    socketTickets as unknown as SocketTicketService,
    featureAccess as unknown as FeatureAccessService,
  );
  return {
    controller,
    joinRequestsService,
    pushService,
    authService,
    usersService,
    config,
    mediaCropService,
    socketTickets,
    featureAccess,
  };
}

describe('AuthController.googleCallback', () => {
  it('rejects a mismatched state nonce: redirects to invalid_state and clears the state cookie', async () => {
    const { controller, authService } = build();
    const req = makeReq({
      query: { state: encodeOAuthState({ nonce: 'server-nonce' }) },
      cookies: { oauth_state: 'attacker-nonce' },
      user: { googleId: 'g', email: 'a@b.c' },
    });
    const res = makeRes();

    await controller.googleCallback(req, res as unknown as Response);

    expect(res.clearCookie).toHaveBeenCalledWith(
      'oauth_state',
      expect.anything(),
    );
    expect(res.redirect).toHaveBeenCalledWith(
      `${FRONTEND}/auth/sign-in?error=invalid_state`,
    );
    expect(authService.validateOrCreateGoogleUser).not.toHaveBeenCalled();
  });

  it('rejects when the state carries no nonce (legacy/absent)', async () => {
    const { controller } = build();
    const req = makeReq({
      query: { state: encodeOAuthState({ redirect: '/feed' }) },
      cookies: { oauth_state: 'anything' },
    });
    const res = makeRes();

    await controller.googleCallback(req, res as unknown as Response);

    expect(res.redirect).toHaveBeenCalledWith(
      `${FRONTEND}/auth/sign-in?error=invalid_state`,
    );
  });

  it('happy path: matching nonce issues tokens with httpOnly/secure cookies and redirects to the safe path', async () => {
    const { controller, authService } = build('production');
    authService.validateOrCreateGoogleUser.mockResolvedValue({ id: 'u1' });
    authService.issueTokens.mockResolvedValue({
      accessToken: 'at',
      refreshToken: 'rt',
    });
    const req = makeReq({
      query: {
        state: encodeOAuthState({ nonce: 'match', redirect: '/feed' }),
      },
      cookies: { oauth_state: 'match' },
      user: { googleId: 'g', email: 'a@b.c' },
      headers: { 'user-agent': 'jest' },
    });
    const res = makeRes();

    await controller.googleCallback(req, res as unknown as Response);

    expect(res.clearCookie).toHaveBeenCalledWith(
      'oauth_state',
      expect.anything(),
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'access_token',
      'at',
      expect.objectContaining({
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
      }),
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'rt',
      expect.objectContaining({ httpOnly: true, secure: true }),
    );
    expect(res.redirect).toHaveBeenCalledWith(`${FRONTEND}/feed`);
  });

  it('replaces the session this browser was already holding instead of stacking a second one', async () => {
    // Signing in overwrites the refresh cookie, so the previous session becomes
    // unreachable from here. Left live it sat in the member's device list for
    // the full 30-day refresh lifetime, and every re-login added another.
    const { controller, authService } = build();
    authService.validateOrCreateGoogleUser.mockResolvedValue({ id: 'u1' });
    authService.issueTokens.mockResolvedValue({
      accessToken: 'at',
      refreshToken: 'rt',
    });
    const req = makeReq({
      query: { state: encodeOAuthState({ nonce: 'match' }) },
      cookies: { oauth_state: 'match', refresh_token: 'previous-rt' },
      user: { googleId: 'g', email: 'a@b.c' },
    });
    const res = makeRes();

    await controller.googleCallback(req, res as unknown as Response);

    expect(authService.revokeSessionForToken).toHaveBeenCalledWith(
      'previous-rt',
    );
  });

  it('signs in cleanly when the browser holds no previous session', async () => {
    const { controller, authService } = build();
    authService.validateOrCreateGoogleUser.mockResolvedValue({ id: 'u1' });
    authService.issueTokens.mockResolvedValue({
      accessToken: 'at',
      refreshToken: 'rt',
    });
    const req = makeReq({
      query: { state: encodeOAuthState({ nonce: 'match' }) },
      cookies: { oauth_state: 'match' },
      user: { googleId: 'g', email: 'a@b.c' },
    });
    const res = makeRes();

    await controller.googleCallback(req, res as unknown as Response);

    expect(authService.revokeSessionForToken).toHaveBeenCalledWith(undefined);
    expect(res.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'rt',
      expect.anything(),
    );
  });

  it('maps SignupRejectedError to a frontend ?error redirect', async () => {
    const { controller, authService } = build();
    authService.validateOrCreateGoogleUser.mockRejectedValue(
      new SignupRejectedError('invite_required'),
    );
    const req = makeReq({
      query: { state: encodeOAuthState({ nonce: 'match' }) },
      cookies: { oauth_state: 'match' },
      user: { googleId: 'g', email: 'a@b.c' },
    });
    const res = makeRes();

    await controller.googleCallback(req, res as unknown as Response);

    expect(res.redirect).toHaveBeenCalledWith(
      `${FRONTEND}/auth/sign-in?error=invite_required`,
    );
  });
});

describe('AuthController.googleCallback (step-up reauth)', () => {
  it('mints a reauth token and redirects with it in the URL fragment when the returning Google account matches the current session', async () => {
    const { controller, authService, usersService } = build();
    authService.verifyAccessToken.mockResolvedValue({
      sub: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
    });
    usersService.findByGoogleId.mockResolvedValue({ id: 'u1' });
    authService.mintReauthToken.mockResolvedValue({
      reauthToken: 'fresh-token',
      expiresAt: '2026-01-01T00:05:00.000Z',
    });
    const req = makeReq({
      query: {
        state: encodeOAuthState({
          nonce: 'match',
          redirect: '/settings',
          reauth: true,
        }),
      },
      cookies: { oauth_state: 'match', access_token: 'live-access-token' },
      user: { googleId: 'g', email: 'a@b.c' },
    });
    const res = makeRes();

    await controller.googleCallback(req, res as unknown as Response);

    expect(authService.verifyAccessToken).toHaveBeenCalledWith(
      'live-access-token',
    );
    expect(usersService.findByGoogleId).toHaveBeenCalledWith('g');
    expect(authService.mintReauthToken).toHaveBeenCalledWith('u1');
    // Never touches ordinary sign-in: no account created/updated, no session
    // cookies set.
    expect(authService.validateOrCreateGoogleUser).not.toHaveBeenCalled();
    expect(res.cookie).not.toHaveBeenCalled();
    const redirectedTo = new URL(res.redirect.mock.calls[0]![0]);
    expect(redirectedTo.origin + redirectedTo.pathname).toBe(
      `${FRONTEND}/settings`,
    );
    const hashParams = new URLSearchParams(redirectedTo.hash.slice(1));
    expect(hashParams.get('reauthToken')).toBe('fresh-token');
    expect(hashParams.get('reauthExpiresAt')).toBe('2026-01-01T00:05:00.000Z');
  });

  it('fails closed when there is no live session to step up (missing/expired access token)', async () => {
    const { controller, authService, usersService } = build();
    authService.verifyAccessToken.mockResolvedValue(null);
    const req = makeReq({
      query: {
        state: encodeOAuthState({
          nonce: 'match',
          redirect: '/settings',
          reauth: true,
        }),
      },
      cookies: { oauth_state: 'match' }, // no access_token cookie
      user: { googleId: 'g', email: 'a@b.c' },
    });
    const res = makeRes();

    await controller.googleCallback(req, res as unknown as Response);

    expect(usersService.findByGoogleId).not.toHaveBeenCalled();
    expect(authService.mintReauthToken).not.toHaveBeenCalled();
    const redirectedTo = new URL(res.redirect.mock.calls[0]![0]);
    expect(redirectedTo.origin + redirectedTo.pathname).toBe(
      `${FRONTEND}/settings`,
    );
    expect(
      new URLSearchParams(redirectedTo.hash.slice(1)).get('reauthError'),
    ).toBe('reauth_session_expired');
  });

  it('fails closed when the Google account that logged back in belongs to a DIFFERENT member than the current session', async () => {
    const { controller, authService, usersService } = build();
    authService.verifyAccessToken.mockResolvedValue({
      sub: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
    });
    // The Google account that just re-authenticated belongs to someone else.
    usersService.findByGoogleId.mockResolvedValue({ id: 'u2' });
    const req = makeReq({
      query: {
        state: encodeOAuthState({
          nonce: 'match',
          redirect: '/settings',
          reauth: true,
        }),
      },
      cookies: { oauth_state: 'match', access_token: 'live-access-token' },
      user: { googleId: 'someone-elses-google-id', email: 'other@b.c' },
    });
    const res = makeRes();

    await controller.googleCallback(req, res as unknown as Response);

    expect(authService.mintReauthToken).not.toHaveBeenCalled();
    const redirectedTo = new URL(res.redirect.mock.calls[0]![0]);
    expect(
      new URLSearchParams(redirectedTo.hash.slice(1)).get('reauthError'),
    ).toBe('reauth_account_mismatch');
  });

  it('sends a reauth attempt with a mismatched nonce back to its start page with invalid_state (PRD-502)', async () => {
    const { controller, authService } = build();
    const req = makeReq({
      query: {
        state: encodeOAuthState({
          nonce: 'state-nonce',
          redirect: '/settings/account/delete',
          reauth: true,
        }),
      },
      cookies: { oauth_state: 'other-nonce', access_token: 'live' },
      user: { googleId: 'g', email: 'a@b.c' },
    });
    const res = makeRes();

    await controller.googleCallback(req, res as unknown as Response);

    expect(authService.mintReauthToken).not.toHaveBeenCalled();
    const redirectedTo = new URL(res.redirect.mock.calls[0]![0]);
    expect(redirectedTo.origin + redirectedTo.pathname).toBe(
      `${FRONTEND}/settings/account/delete`,
    );
    expect(
      new URLSearchParams(redirectedTo.hash.slice(1)).get('reauthError'),
    ).toBe('invalid_state');
  });
});

describe('AuthController.refresh', () => {
  it('missing refresh cookie: clears cookies and throws 401', async () => {
    const { controller } = build();
    const res = makeRes();
    await expect(
      controller.refresh(makeReq(), res as unknown as Response),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(res.clearCookie).toHaveBeenCalledWith(
      'access_token',
      expect.anything(),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      'refresh_token',
      expect.anything(),
    );
  });

  it('rotation failure: clears cookies and rethrows so the client stops looping', async () => {
    const { controller, authService } = build();
    authService.rotateRefreshToken.mockRejectedValue(
      new UnauthorizedException('reuse'),
    );
    const res = makeRes();
    await expect(
      controller.refresh(
        makeReq({ cookies: { refresh_token: 'raw' } }),
        res as unknown as Response,
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(res.clearCookie).toHaveBeenCalledWith(
      'refresh_token',
      expect.anything(),
    );
  });

  it('success: sets rotated cookies and returns { ok: true }', async () => {
    const { controller, authService } = build();
    authService.rotateRefreshToken.mockResolvedValue({
      accessToken: 'at2',
      refreshToken: 'rt2',
    });
    const res = makeRes();
    const out = await controller.refresh(
      makeReq({ cookies: { refresh_token: 'raw' } }),
      res as unknown as Response,
    );
    expect(out).toEqual({ ok: true });
    expect(res.cookie).toHaveBeenCalledWith(
      'access_token',
      'at2',
      expect.objectContaining({ httpOnly: true }),
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'refresh_token',
      'rt2',
      expect.anything(),
    );
  });

  it('non-production cookies are not marked secure', async () => {
    const { controller, authService } = build('test');
    authService.rotateRefreshToken.mockResolvedValue({
      accessToken: 'at',
      refreshToken: 'rt',
    });
    const res = makeRes();
    await controller.refresh(
      makeReq({ cookies: { refresh_token: 'raw' } }),
      res as unknown as Response,
    );
    expect(res.cookie).toHaveBeenCalledWith(
      'access_token',
      'at',
      expect.objectContaining({ secure: false }),
    );
  });
});

describe('AuthController.logout', () => {
  it('revokes the refresh row and clears the access and csrf cookies, keeping the refresh cookie (ENG-741)', async () => {
    const { controller, authService } = build();
    const res = makeRes();
    const out = await controller.logout(
      makeReq({ cookies: { refresh_token: 'raw' } }),
      res as unknown as Response,
      {},
    );
    expect(authService.revokeRefreshToken).toHaveBeenCalledWith('raw');
    expect(res.clearCookie).toHaveBeenCalledWith(
      'access_token',
      expect.anything(),
    );
    // A late response must never delete a newer session's refresh cookie.
    expect(res.clearCookie).not.toHaveBeenCalledWith(
      'refresh_token',
      expect.anything(),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      'csrf_token',
      expect.objectContaining({ path: '/' }),
    );
    expect(out).toEqual({ ok: true });
  });

  it('still logs out (clears cookies, ok) when no refresh cookie is present', async () => {
    const { controller, authService } = build();
    const res = makeRes();
    const out = await controller.logout(
      makeReq(),
      res as unknown as Response,
      {},
    );
    expect(authService.revokeRefreshToken).not.toHaveBeenCalled();
    expect(res.clearCookie).toHaveBeenCalledWith(
      'csrf_token',
      expect.objectContaining({ path: '/' }),
    );
    expect(out).toEqual({ ok: true });
  });

  it('answers 503 LOGOUT_NOT_CONFIRMED when the revoke throws, still clearing the access cookie (ENG-741)', async () => {
    const { controller, authService } = build();
    const loggerError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    authService.revokeRefreshToken.mockRejectedValue(new Error('db down'));
    const res = makeRes();
    const refusal: unknown = await controller
      .logout(
        makeReq({ cookies: { refresh_token: 'raw' } }),
        res as unknown as Response,
        {},
      )
      .catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ServiceUnavailableException);
    expect((refusal as ServiceUnavailableException).getResponse()).toEqual(
      expect.objectContaining({ code: 'LOGOUT_NOT_CONFIRMED' }),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      'access_token',
      expect.anything(),
    );
    expect(res.clearCookie).not.toHaveBeenCalledWith(
      'refresh_token',
      expect.anything(),
    );
    expect(loggerError).toHaveBeenCalled();
    loggerError.mockRestore();
  });

  describe('bound to a session (ENG-741)', () => {
    const OLD_SESSION = '11111111-1111-4111-8111-111111111111';
    const NEWER_SESSION = '22222222-2222-4222-8222-222222222222';

    it('ends the presented session when it is the one the body names', async () => {
      const { controller, authService, pushService } = build();
      authService.findPresentedSession.mockResolvedValue({
        userId: 'u1',
        familyId: OLD_SESSION,
      });
      authService.revokeRefreshToken.mockResolvedValue('u1');
      const res = makeRes();
      const out = await controller.logout(
        makeReq({ cookies: { refresh_token: 'raw' } }),
        res as unknown as Response,
        {
          sessionId: OLD_SESSION,
          pushEndpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        },
      );
      expect(authService.findPresentedSession).toHaveBeenCalledWith('raw');
      expect(authService.revokeRefreshToken).toHaveBeenCalledWith('raw');
      expect(authService.revokeNamedSessionOfUser).not.toHaveBeenCalled();
      expect(pushService.removeSubscription).toHaveBeenCalledWith(
        'u1',
        'https://fcm.googleapis.com/fcm/send/abc',
      );
      expect(res.clearCookie).toHaveBeenCalledWith(
        'access_token',
        expect.anything(),
      );
      expect(res.clearCookie).not.toHaveBeenCalledWith(
        'refresh_token',
        expect.anything(),
      );
      expect(out).toEqual({ ok: true });
    });

    it('keeps a newer session of the same member: revokes only the named one and clears no cookie', async () => {
      const { controller, authService, pushService } = build();
      authService.findPresentedSession.mockResolvedValue({
        userId: 'u1',
        familyId: NEWER_SESSION,
      });
      authService.revokeNamedSessionOfUser.mockResolvedValue(true);
      const res = makeRes();
      const out = await controller.logout(
        makeReq({ cookies: { refresh_token: 'raw' } }),
        res as unknown as Response,
        {
          sessionId: OLD_SESSION,
          pushEndpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        },
      );
      expect(authService.revokeNamedSessionOfUser).toHaveBeenCalledWith(
        'u1',
        OLD_SESSION,
      );
      expect(authService.revokeRefreshToken).not.toHaveBeenCalled();
      expect(pushService.removeSubscription).not.toHaveBeenCalled();
      expect(res.clearCookie).not.toHaveBeenCalled();
      expect(out).toEqual({ ok: true });
    });

    it("keeps another member's newer session: the revoke is scoped to the presented member, so nothing of theirs ends", async () => {
      const { controller, authService } = build();
      // The browser now holds u2's session; the named session was u1's.
      authService.findPresentedSession.mockResolvedValue({
        userId: 'u2',
        familyId: NEWER_SESSION,
      });
      authService.revokeNamedSessionOfUser.mockResolvedValue(false);
      const res = makeRes();
      const out = await controller.logout(
        makeReq({ cookies: { refresh_token: 'raw' } }),
        res as unknown as Response,
        { sessionId: OLD_SESSION },
      );
      // Only a session of the presented member can match, so u1's named
      // session is left alone and u2's own session is untouched.
      expect(authService.revokeNamedSessionOfUser).toHaveBeenCalledWith(
        'u2',
        OLD_SESSION,
      );
      expect(authService.revokeRefreshToken).not.toHaveBeenCalled();
      expect(res.clearCookie).not.toHaveBeenCalled();
      expect(out).toEqual({ ok: true });
    });

    it('revokes nothing and clears the access cookie when no refresh cookie is presented', async () => {
      const { controller, authService } = build();
      const res = makeRes();
      const out = await controller.logout(
        makeReq(),
        res as unknown as Response,
        { sessionId: OLD_SESSION },
      );
      expect(authService.findPresentedSession).not.toHaveBeenCalled();
      expect(authService.revokeRefreshToken).not.toHaveBeenCalled();
      expect(authService.revokeNamedSessionOfUser).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledWith(
        'access_token',
        expect.anything(),
      );
      expect(res.clearCookie).not.toHaveBeenCalledWith(
        'refresh_token',
        expect.anything(),
      );
      expect(out).toEqual({ ok: true });
    });

    it('revokes nothing and clears the access cookie for an unknown token', async () => {
      const { controller, authService } = build();
      authService.findPresentedSession.mockResolvedValue(null);
      const res = makeRes();
      const out = await controller.logout(
        makeReq({ cookies: { refresh_token: 'raw' } }),
        res as unknown as Response,
        { sessionId: OLD_SESSION },
      );
      expect(authService.revokeRefreshToken).not.toHaveBeenCalled();
      expect(authService.revokeNamedSessionOfUser).not.toHaveBeenCalled();
      expect(res.clearCookie).toHaveBeenCalledWith(
        'access_token',
        expect.anything(),
      );
      expect(out).toEqual({ ok: true });
    });

    it('answers 503 and clears no cookie when revoking the named session throws', async () => {
      const { controller, authService } = build();
      const loggerError = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      authService.findPresentedSession.mockResolvedValue({
        userId: 'u1',
        familyId: NEWER_SESSION,
      });
      authService.revokeNamedSessionOfUser.mockRejectedValue(
        new Error('db down'),
      );
      const res = makeRes();
      const refusal: unknown = await controller
        .logout(
          makeReq({ cookies: { refresh_token: 'raw' } }),
          res as unknown as Response,
          { sessionId: OLD_SESSION },
        )
        .catch((error: unknown) => error);
      expect((refusal as ServiceUnavailableException).getResponse()).toEqual(
        expect.objectContaining({ code: 'LOGOUT_NOT_CONFIRMED' }),
      );
      expect(res.clearCookie).not.toHaveBeenCalled();
      loggerError.mockRestore();
    });

    it('treats a malformed sessionId as an unbound logout', async () => {
      const { controller, authService } = build();
      const res = makeRes();
      await controller.logout(
        makeReq({ cookies: { refresh_token: 'raw' } }),
        res as unknown as Response,
        { sessionId: 'not-a-uuid' },
      );
      expect(authService.findPresentedSession).not.toHaveBeenCalled();
      expect(authService.revokeRefreshToken).toHaveBeenCalledWith('raw');
    });
  });

  it("removes the named push endpoint for the revoked session's owner", async () => {
    const { controller, authService, pushService } = build();
    authService.revokeRefreshToken.mockResolvedValue('u1');
    const res = makeRes();
    const out = await controller.logout(
      makeReq({ cookies: { refresh_token: 'raw' } }),
      res as unknown as Response,
      { pushEndpoint: 'https://fcm.googleapis.com/fcm/send/abc' },
    );
    expect(pushService.removeSubscription).toHaveBeenCalledWith(
      'u1',
      'https://fcm.googleapis.com/fcm/send/abc',
    );
    expect(out).toEqual({ ok: true });
  });

  it('removes no push row when the refresh token owned no live session', async () => {
    const { controller, authService, pushService } = build();
    authService.revokeRefreshToken.mockResolvedValue(null);
    const out = await controller.logout(
      makeReq({ cookies: { refresh_token: 'raw' } }),
      makeRes() as unknown as Response,
      { pushEndpoint: 'https://fcm.googleapis.com/fcm/send/abc' },
    );
    expect(pushService.removeSubscription).not.toHaveBeenCalled();
    expect(out).toEqual({ ok: true });
  });

  it('removes no push row without a refresh cookie, whatever the body names', async () => {
    const { controller, pushService } = build();
    await controller.logout(makeReq(), makeRes() as unknown as Response, {
      pushEndpoint: 'https://fcm.googleapis.com/fcm/send/abc',
    });
    expect(pushService.removeSubscription).not.toHaveBeenCalled();
  });

  it('ignores an invalid push endpoint and still logs out', async () => {
    const { controller, authService, pushService } = build();
    authService.revokeRefreshToken.mockResolvedValue('u1');
    const res = makeRes();
    const out = await controller.logout(
      makeReq({ cookies: { refresh_token: 'raw' } }),
      res as unknown as Response,
      { pushEndpoint: 'http://push.example/insecure' },
    );
    expect(pushService.removeSubscription).not.toHaveBeenCalled();
    expect(res.clearCookie).toHaveBeenCalledWith(
      'access_token',
      expect.anything(),
    );
    expect(out).toEqual({ ok: true });
  });

  it('swallows a push cleanup error and still clears cookies and returns ok', async () => {
    const { controller, authService, pushService } = build();
    authService.revokeRefreshToken.mockResolvedValue('u1');
    pushService.removeSubscription.mockRejectedValue(new Error('db down'));
    const res = makeRes();
    const out = await controller.logout(
      makeReq({ cookies: { refresh_token: 'raw' } }),
      res as unknown as Response,
      { pushEndpoint: 'https://fcm.googleapis.com/fcm/send/abc' },
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      'access_token',
      expect.anything(),
    );
    expect(out).toEqual({ ok: true });
  });
});

// SEC-11: signing out stops the browser vouching for an email-code address.
describe('AuthController sign-out clears the trusted email-code cookie', () => {
  const trustedClear = {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/auth/email-code',
    domain: 'queerpulse.example',
  };

  it('logout clears email_code_trusted with the path and domain it was set with', async () => {
    const { controller } = build('production', 'queerpulse.example');
    const res = makeRes();

    await controller.logout(makeReq(), res as unknown as Response, {});

    expect(res.clearCookie).toHaveBeenCalledWith(
      'email_code_trusted',
      trustedClear,
    );
  });

  it('logout-all clears email_code_trusted when the revoke succeeds', async () => {
    const { controller } = build('production', 'queerpulse.example');
    const res = makeRes();

    await controller.logoutAll(
      { userId: 'u1', email: 'a@b.c', status: 'active', role: 'member' },
      res as unknown as Response,
    );

    expect(res.clearCookie).toHaveBeenCalledWith(
      'email_code_trusted',
      trustedClear,
    );
  });
});

describe('signedOutPushEndpoint', () => {
  it('accepts an https endpoint', () => {
    expect(
      signedOutPushEndpoint({
        pushEndpoint: 'https://updates.push.services.mozilla.com/wpush/v2/abc',
      }),
    ).toBe('https://updates.push.services.mozilla.com/wpush/v2/abc');
  });

  it('ignores a missing body, a missing field, a non-string and an empty string', () => {
    expect(signedOutPushEndpoint(undefined)).toBeNull();
    expect(signedOutPushEndpoint(null)).toBeNull();
    expect(signedOutPushEndpoint({})).toBeNull();
    expect(signedOutPushEndpoint({ pushEndpoint: 42 })).toBeNull();
    expect(signedOutPushEndpoint({ pushEndpoint: '' })).toBeNull();
  });

  it('ignores a non-https scheme, a non-URL and an over-long value', () => {
    expect(
      signedOutPushEndpoint({ pushEndpoint: 'http://push.example/abc' }),
    ).toBeNull();
    expect(signedOutPushEndpoint({ pushEndpoint: 'not a url' })).toBeNull();
    expect(
      signedOutPushEndpoint({
        pushEndpoint: `https://push.example/${'a'.repeat(1100)}`,
      }),
    ).toBeNull();
  });
});

describe('AuthController.logoutAll', () => {
  it("revokes every session for the caller and clears this device's cookies", async () => {
    const { controller, authService } = build();
    const res = makeRes();
    const out = await controller.logoutAll(
      { userId: 'u1', email: 'a@b.c', status: 'active', role: 'member' },
      res as unknown as Response,
    );
    expect(authService.revokeAllForUser).toHaveBeenCalledWith('u1');
    expect(res.clearCookie).toHaveBeenCalledWith(
      'access_token',
      expect.anything(),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      'refresh_token',
      expect.anything(),
    );
    expect(res.clearCookie).toHaveBeenCalledWith(
      'csrf_token',
      expect.objectContaining({ path: '/' }),
    );
    expect(out).toEqual({ ok: true });
  });

  it('answers 503 SESSIONS_NOT_REVOKED and clears no cookie when the revoke fails (SEC-155)', async () => {
    const { controller, authService } = build();
    authService.revokeAllForUser.mockRejectedValue(new Error('db down'));
    const loggerError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const res = makeRes();

    const outcome = controller.logoutAll(
      { userId: 'u1', email: 'a@b.c', status: 'active', role: 'member' },
      res as unknown as Response,
    );

    await expect(outcome).rejects.toBeInstanceOf(ServiceUnavailableException);
    await outcome.catch((error: ServiceUnavailableException) => {
      expect(error.getStatus()).toBe(503);
      expect(error.getResponse()).toEqual(
        expect.objectContaining({ code: 'SESSIONS_NOT_REVOKED' }),
      );
    });
    // The member stays signed in on this device so they can retry.
    expect(res.clearCookie).not.toHaveBeenCalled();
    expect(loggerError).toHaveBeenCalled();
    loggerError.mockRestore();
  });
});

describe('AuthController.me', () => {
  beforeEach(() => {
    resetImageUrlBaseForTesting();
    setImageUrlBase('https://api.test');
  });
  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  it('returns the current user with profile', async () => {
    const { controller, usersService } = build();
    usersService.findByIdWithProfile.mockResolvedValue({
      id: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
      // Both nullable on the entity, so a stored row always carries the keys.
      // NULL is the account that predates the re-acceptance columns, which is
      // what this fixture stands for.
      termsVersion: null,
      guidelinesVersion: null,
      profile: {
        slug: 'ada',
        firstName: 'Ada',
        lastName: 'Lovelace',
        pronouns: 'she/her',
        avatarUrl: null,
        // Internal columns the hand-mapped shape must NOT echo back.
        verifiedBy: 'admin-1',
        vouchCount: 3,
      },
    });
    const out = await controller.me({
      userId: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
    });
    expect(out).toEqual({
      id: 'u1',
      email: 'a@b.c',
      // No `sid` on this fixture's token, so no session to name (ENG-741).
      sessionId: null,
      status: 'active',
      role: 'member',
      // NULL for accounts created before the 18+ gate shipped (this fixture has
      // no ageAttestedAt), surfaced as a nullable ISO string.
      ageAttestedAt: null,
      // Likewise null for a fixture with no onboardedAt.
      onboardedAt: null,
      // Hand-mapped allowlist, not a spread of the entity: `verifiedBy` and
      // `vouchCount` above are deliberately absent.
      profile: {
        slug: 'ada',
        firstName: 'Ada',
        lastName: 'Lovelace',
        pronouns: 'she/her',
        avatarUrl: null,
        avatarCrop: undefined,
        photoFraming: null,
      },
      // Mocked `staffRolesFor` — no staff-role grants for this fixture.
      staffRoles: [],
      // Mocked `hasGoogleIdentity` defaults to false.
      hasGoogle: false,
      // Mocked `earlyAccessFeaturesFor`, no early-access grants either.
      earlyAccessFeatures: [],
      // The re-acceptance signal (ID-14): what the member has on file paired
      // with what is currently in effect. Both `accepted*` are null here, which
      // the frontend reads as "behind", so the re-acceptance sheet opens.
      policyVersions: {
        currentTerms: CURRENT_TERMS_VERSION,
        currentGuidelines: CURRENT_GUIDELINES_VERSION,
        acceptedTerms: null,
        acceptedGuidelines: null,
      },
      // Suspension detail — null for an active member (mocked `suspensionInfoFor`).
      suspendedUntil: null,
      suspension: null,
    });
  });

  it('me names the session the access token belongs to (ENG-741)', async () => {
    const { controller, usersService } = build();
    usersService.findByIdWithProfile.mockResolvedValue({
      id: 'u1',
      status: 'active',
      role: 'member',
      termsVersion: null,
      guidelinesVersion: null,
      profile: null,
    });
    const out = await controller.me({
      userId: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
      sessionId: 'fam-1',
    });
    expect(out.sessionId).toBe('fam-1');
  });

  it("me reports hasGoogle from the account's Google identity", async () => {
    for (const hasGoogle of [true, false]) {
      const { controller, usersService } = build();
      usersService.findByIdWithProfile.mockResolvedValue({
        id: 'u1',
        status: 'active',
        role: 'member',
        profile: null,
      });
      usersService.hasGoogleIdentity.mockResolvedValue(hasGoogle);
      const out = await controller.me({
        userId: 'u1',
        email: 'a@b.c',
        status: 'active',
        role: 'member',
      });
      expect(out.hasGoogle).toBe(hasGoogle);
      expect(usersService.hasGoogleIdentity).toHaveBeenCalledTimes(1);
      expect(usersService.hasGoogleIdentity).toHaveBeenCalledWith('u1');
    }
  });

  it('resolves an uploaded avatar STORAGE KEY into a fetchable /files URL', async () => {
    const { controller, usersService } = build();
    const key =
      'avatars/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.jpg';
    usersService.findByIdWithProfile.mockResolvedValue({
      id: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
      profile: {
        slug: 'ada',
        firstName: 'Ada',
        lastName: 'Lovelace',
        pronouns: null,
        avatarUrl: key,
      },
    });
    const out = await controller.me({
      userId: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
    });
    // The bare key would render as a broken relative image on the frontend; it
    // must come back as an absolute URL to the authorizing /files route.
    expect(out.profile).toEqual({
      slug: 'ada',
      firstName: 'Ada',
      lastName: 'Lovelace',
      pronouns: null,
      avatarUrl: `https://api.test/files/${key}`,
      avatarCrop: undefined,
      photoFraming: null,
    });
  });

  it("returns the stored framing beside the member's own photo", async () => {
    const { controller, usersService } = build();
    const key =
      'avatars/11111111-2222-3333-4444-555555555555/66666666-7777-8888-9999-000000000000.jpg';
    usersService.findByIdWithProfile.mockResolvedValue({
      id: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
      profile: {
        slug: 'ada',
        firstName: 'Ada',
        lastName: 'Lovelace',
        pronouns: null,
        avatarUrl: key,
        photoFraming: { focusX: 0.4, focusY: 0.25, zoom: 1.8 },
      },
    });
    const out = await controller.me({
      userId: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
    });
    expect((out.profile as { photoFraming: unknown }).photoFraming).toEqual({
      focusX: 0.4,
      focusY: 0.25,
      zoom: 1.8,
    });
  });

  it('answers null framing when the stored avatar does not render', async () => {
    const { controller, usersService } = build();
    usersService.findByIdWithProfile.mockResolvedValue({
      id: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
      profile: {
        slug: 'ada',
        firstName: 'Ada',
        lastName: 'Lovelace',
        pronouns: null,
        avatarUrl: 'http://insecure.example/a.png',
        photoFraming: { focusX: 0.4, focusY: 0.25, zoom: 1.8 },
      },
    });
    const out = await controller.me({
      userId: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
    });
    expect((out.profile as { photoFraming: unknown }).photoFraming).toBeNull();
  });

  it('passes an absolute Google avatar URL through untouched', async () => {
    const { controller, usersService } = build();
    const googleUrl = 'https://lh3.googleusercontent.com/a/abc=s96-c';
    usersService.findByIdWithProfile.mockResolvedValue({
      id: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
      profile: {
        slug: 'ada',
        firstName: 'Ada',
        lastName: 'Lovelace',
        pronouns: null,
        avatarUrl: googleUrl,
      },
    });
    const out = await controller.me({
      userId: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
    });
    expect((out.profile as { avatarUrl: string | null }).avatarUrl).toBe(
      googleUrl,
    );
  });

  it('surfaces the early-access feature keys the member holds', async () => {
    const { controller, usersService, featureAccess } = build();
    usersService.findByIdWithProfile.mockResolvedValue({
      id: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
      profile: null,
    });
    featureAccess.earlyAccessFeaturesFor.mockResolvedValue(['quizshow']);
    const out = await controller.me({
      userId: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
    });
    // Resolved for the loaded user, and passed through as the service
    // returns it (the registry filter lives in `earlyAccessFeaturesFor`).
    expect(featureAccess.earlyAccessFeaturesFor).toHaveBeenCalledWith('u1');
    expect(out.earlyAccessFeatures).toEqual(['quizshow']);
  });

  it('throws 401 when the backing user no longer exists', async () => {
    const { controller, usersService } = build();
    usersService.findByIdWithProfile.mockResolvedValue(null);
    await expect(
      controller.me({
        userId: 'gone',
        email: 'a@b.c',
        status: 'active',
        role: 'member',
      }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('AuthController.mintSocketTicket', () => {
  const reflector = new Reflector();

  it('is not @Public(): only reachable behind the global JwtAuthGuard', () => {
    // Read as a metadata target only, never invoked, so the unbound `this`
    // ESLint otherwise warns about cannot arise here.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const handler = AuthController.prototype.mintSocketTicket;
    expect(reflector.get(IS_PUBLIC_KEY, handler)).toBeUndefined();
  });

  it('is rate limited by SocketTicketThrottlerGuard', () => {
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const handler = AuthController.prototype.mintSocketTicket;
    const guards = Reflect.getMetadata(GUARDS_METADATA, handler) as
      unknown[] | undefined;
    expect(guards).toContain(SocketTicketThrottlerGuard);
  });

  it('mints from the current, DB-fresh session claims and the configured access TTL', () => {
    const { controller, socketTickets } = build();

    const result = controller.mintSocketTicket({
      userId: 'u1',
      email: 'a@b.c',
      status: 'active',
      role: 'member',
      sessionId: 'family-1',
    });

    expect(socketTickets.mint).toHaveBeenCalledWith(
      'u1',
      'family-1',
      'active',
      15 * 60 * 1000,
    );
    expect(result).toEqual({ ticket: 'st_test', ttlMs: 30_000 });
  });
});
