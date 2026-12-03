import {
  Body,
  Controller,
  Get,
  Logger,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
  UseFilters,
  UseGuards,
  Version,
  VERSION_NEUTRAL,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { timingSafeEqual } from 'node:crypto';
import { isURL, isUUID } from 'class-validator';
import { Request, Response } from 'express';
import { PushService } from '../push/push.service';
import { User, UserStatus } from '../users/entities/user.entity';
import { UsersService } from '../users/users.service';
import { JoinRequestsService } from '../membership/join-requests.service';
import {
  setAuthCookies,
  clearAccessCookie,
  clearAuthCookies,
  clearCsrfCookie,
  clearOAuthStateCookie,
  SessionCookieOpts,
  sessionCookieOptsFromConfig,
} from './auth-cookies';
import { AuthService, GoogleUserInput } from './auth.service';
import { clearTrustedRequesterCookie } from './email-code/email-code-trusted-requester';
import {
  CurrentUser,
  CurrentUserData,
} from './decorators/current-user.decorator';
import { CompleteOnboardingDto } from './dto/complete-onboarding.dto';
import { SignupRejectedError } from './errors/signup-rejected.error';
import { OAuthCallbackFilter } from './filters/oauth-callback.filter';
import { Public } from './decorators/public.decorator';
import { ActiveMemberGuard } from './guards/active-member.guard';
import { GoogleAuthGuard } from './guards/google-auth.guard';
import { RefreshSessionThrottlerGuard } from './refresh-session-throttler.guard';
import { SocketTicketThrottlerGuard } from './socket-ticket-throttler.guard';
import {
  SocketTicketMintResult,
  SocketTicketService,
} from './socket-ticket.service';
import { decodeOAuthState } from './oauth-state';
import {
  oauthFailureUrl,
  reauthFailureUrl,
  resolvePostLoginRedirect,
  resolveReauthCompletionUrl,
  signInErrorUrl,
} from './safe-redirect';
import { LockdownExempt } from '../common/lockdown-exempt.decorator';
import { codedErrorBody } from '../common/coded-error';
import { toImageUrl } from '../common/image-url';
import { photoFramingBeside } from '../profiles/member-photo-framing';
import {
  CURRENT_GUIDELINES_VERSION,
  CURRENT_TERMS_VERSION,
} from '../consent/policy-versions';
import { cropFor } from '../media-crops/crop-response';
import { MediaCropService } from '../media-crops/media-crops.service';
import { FeatureAccessService } from '../early-access/feature-access.service';

/**
 * SEC-155: `POST /auth/logout-all` answers 503 with this code when the
 * database revoke failed. The sessions page maps it to its own copy.
 */
export const SESSIONS_NOT_REVOKED_CODE = 'SESSIONS_NOT_REVOKED';

/**
 * ENG-741: `POST /auth/logout` answers 503 with this code when the session
 * could not be revoked (a database fault). The client keeps its pending-logout
 * marker and sends the logout again, since the refresh cookie logout leaves in
 * the jar would otherwise still name a live session.
 */
export const LOGOUT_NOT_CONFIRMED_CODE = 'LOGOUT_NOT_CONFIRMED';

/**
 * ENG-741: the optional `sessionId` a logout body carries (the session the
 * client means to end, as `GET /auth/me` reported it), or `null` when it is
 * absent or not a UUID. Never throws: logout ignores a malformed value and
 * behaves as an unbound logout.
 */
export function loggedOutSessionId(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const candidate = (body as Record<string, unknown>).sessionId;
  return typeof candidate === 'string' && isUUID(candidate) ? candidate : null;
}

/** Same ceiling `PushSubscribeDto.endpoint` stores, so no longer value can match a row. */
const PUSH_ENDPOINT_MAX_LENGTH = 1024;

/**
 * The optional `pushEndpoint` a logout body carries, or `null` when it is
 * absent or not an https URL `PushSubscribeDto` would have accepted. Never
 * throws: logout ignores anything invalid and carries on.
 */
export function signedOutPushEndpoint(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const candidate = (body as Record<string, unknown>).pushEndpoint;
  if (
    typeof candidate !== 'string' ||
    candidate.length === 0 ||
    candidate.length > PUSH_ENDPOINT_MAX_LENGTH
  ) {
    return null;
  }
  const isHttpsUrl = isURL(candidate, {
    require_protocol: true,
    protocols: ['https'],
    require_tld: true,
  });
  return isHttpsUrl ? candidate : null;
}

// This controller inherits the app-wide `defaultVersion: '1'`, so its routes
// answer at `/v1/auth/...` — which is where the SPA's versioned API client
// (src/shared/api/client.ts) sends `me`.
//
// The exceptions carry `@Version(VERSION_NEUTRAL)` per-method and keep their
// fixed, unversioned paths:
//   - the Google OAuth callback URL is registered in Google Cloud, and the SPA
//     hits `/auth/google` and `/auth/refresh` directly (unprefixed);
//   - `logout` and `logout-all` MUST answer at `/auth/logout` and
//     `/auth/logout-all`, not `/v1/auth/...`. The refresh
//     token cookie is scoped to `path=/auth` (see `auth-cookies.ts`), so a
//     browser only attaches it to request paths under `/auth`. A versioned
//     `/v1/auth/logout` never receives the cookie, so `revokeRefreshToken`
//     (which revokes the row AND force-disconnects the member's live sockets via
//     `USER_SESSION_REVOKED`) silently no-ops. Keeping logout neutral puts it
//     back inside the cookie scope, exactly like `refresh`.
@ApiTags('auth')
@LockdownExempt()
@Controller({ path: 'auth' })
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly authService: AuthService,
    private readonly usersService: UsersService,
    private readonly config: ConfigService,
    private readonly mediaCropService: MediaCropService,
    // PRD-14: lets an `invite_required` rejection hand a lost status
    // token back to the applicant Google has just verified.
    private readonly joinRequestsService: JoinRequestsService,
    // ENG-225: `logout` removes this device's push subscription in the same
    // request that revokes its session.
    private readonly pushService: PushService,
    // ENG-219 (frontend half): mints the single-use `session:reauth` ticket
    // `POST /auth/socket-ticket` hands back. This is the shared process-wide
    // singleton `ChatGateway` also redeems against. See
    // `SocketTicketService`'s own doc for why DI resolves it via a
    // `useValue` provider rather than a normal class construction.
    private readonly socketTickets: SocketTicketService,
    // Early access: resolves the early-access grants `me` surfaces as
    // `earlyAccessFeatures`.
    private readonly featureAccess: FeatureAccessService,
  ) {}

  /**
   * One object for every auth-cookie call in this controller.
   *
   * The two `maxAge`s are DERIVED from the configured JWT TTLs rather than
   * hardcoded, so `JWT_ACCESS_TTL` / `JWT_REFRESH_TTL` are the single knob:
   * before this, changing `JWT_REFRESH_TTL` moved the token's expiry without
   * moving the cookie's, leaving either a cookie the browser keeps long after
   * the JWT inside it 401s, or a cookie the browser drops while the server
   * still considers the session live. `clearAuthCookies` ignores the extra
   * fields (a `maxAge` is meaningless on a deletion).
   */
  private cookieOpts(): SessionCookieOpts {
    return sessionCookieOptsFromConfig(this.config);
  }

  /**
   * The raw `refresh_token` cookie this request arrived with, read in a typed
   * way (Express types `req.cookies` as `any`). Present on `/auth/*` routes
   * only — the cookie is path-scoped to `/auth` (see `auth-cookies.ts`).
   */
  private presentingRefreshToken(req: Request): string | undefined {
    const cookies = req.cookies as
      Record<string, string | undefined> | undefined;
    return cookies?.['refresh_token'];
  }

  // Constant-time nonce comparison (both are our own hex strings of equal
  // length; the length guard avoids timingSafeEqual throwing on a mismatch).
  private nonceMatches(a: string, b: string): boolean {
    const ab = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ab.length !== bb.length) {
      return false;
    }
    return timingSafeEqual(ab, bb);
  }

  @ApiOperation({ summary: 'Begin Google OAuth sign-in.' })
  @ApiFoundResponse({ description: "Redirect to Google's consent screen." })
  @Version(VERSION_NEUTRAL)
  @Public()
  @UseGuards(GoogleAuthGuard)
  @Get('google')
  googleAuth(): void {
    // GoogleAuthGuard redirects to Google's consent screen; this body never runs.
  }

  @ApiOperation({ summary: 'Handle the Google OAuth callback.' })
  @ApiFoundResponse({
    description:
      'Redirect back to the frontend — signed in (auth cookies set) on success, or to the sign-in error page otherwise.',
  })
  @Version(VERSION_NEUTRAL)
  @Public()
  @UseGuards(GoogleAuthGuard)
  @UseFilters(OAuthCallbackFilter)
  @Get('google/callback')
  async googleCallback(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    const state = decodeOAuthState(
      typeof req.query.state === 'string' ? req.query.state : undefined,
    );
    const cookieNonce = (
      req.cookies as Record<string, string | undefined> | undefined
    )?.['oauth_state'];
    // The nonce cookie is single-use: clear it now regardless of the outcome.
    clearOAuthStateCookie(res, this.cookieOpts());

    // CSRF / fixation gate: the nonce echoed in `state` must match the one we
    // stored in the httpOnly cookie when the flow began. Reject on missing or
    // mismatched nonce before trusting anything else in `state`. A reauth
    // attempt lands back on the page it started from (PRD-502); `state` only
    // picks that same-origin landing here and grants nothing.
    if (
      !state.nonce ||
      typeof cookieNonce !== 'string' ||
      !this.nonceMatches(state.nonce, cookieNonce)
    ) {
      res.redirect(
        oauthFailureUrl(
          state,
          this.config.getOrThrow<string>('app.frontendUrl'),
          'invalid_state',
        ),
      );
      return;
    }

    const profile = req.user as GoogleUserInput;
    const { invite, redirect, ageAttested, termsVersion, reauth } = state;
    const frontendUrl = this.config.getOrThrow<string>('app.frontendUrl');

    // Step-up re-auth round trip (see `OAuthState.reauth`'s doc comment).
    // Branches out BEFORE `validateOrCreateGoogleUser` — this never
    // creates/updates an account or touches session cookies, it only proves
    // the browser could complete a fresh Google login (forced via
    // `prompt=login` on the outbound leg) as the SAME member who is already
    // signed in, then mints a short-lived reauth token for them.
    if (reauth) {
      const rawAccessToken = (
        req.cookies as Record<string, string | undefined> | undefined
      )?.['access_token'];
      const currentSession = rawAccessToken
        ? await this.authService.verifyAccessToken(rawAccessToken)
        : null;
      // Resolve which account this Google login belongs to through
      // `findByGoogleId`, the same lookup the ordinary sign-in path uses.
      const linkedUser = currentSession
        ? await this.usersService.findByGoogleId(profile.googleId)
        : null;
      // Two named causes (PRD-502): no live session on this browser to step
      // up from, or a Google account that is not the one on this member's
      // account.
      if (!currentSession) {
        res.redirect(
          reauthFailureUrl(redirect, frontendUrl, 'reauth_session_expired'),
        );
        return;
      }
      if (!linkedUser || linkedUser.id !== currentSession.sub) {
        res.redirect(
          reauthFailureUrl(redirect, frontendUrl, 'reauth_account_mismatch'),
        );
        return;
      }
      const { reauthToken, expiresAt } = await this.authService.mintReauthToken(
        currentSession.sub,
      );
      res.redirect(
        resolveReauthCompletionUrl(
          redirect,
          frontendUrl,
          reauthToken,
          expiresAt,
        ),
      );
      return;
    }

    let user: User;
    try {
      user = await this.authService.validateOrCreateGoogleUser(
        profile,
        invite,
        {
          ageAttested,
          termsVersion,
        },
      );
    } catch (err) {
      if (err instanceof SignupRejectedError) {
        // PRD-14. An applicant who lost their status token has no other way
        // back: nothing is ever emailed, and they have no account to be
        // notified in. Google has just VERIFIED this address, which is the
        // only proof of ownership available anywhere in the product, so an
        // `invite_required` rejection is the right moment to hand them a fresh
        // token for their own request instead of a "you need an invite" notice.
        //
        // NOT AN ENUMERATION ORACLE: reaching here costs a full OAuth round
        // trip as the owner of the address, and an address that never applied
        // falls through to exactly the redirect it already got, so nothing
        // distinguishes "never applied" from "not a member".
        if (err.reason === 'invite_required') {
          const statusToken =
            await this.joinRequestsService.recoverStatusTokenForVerifiedEmail(
              profile.email,
            );
          if (statusToken) {
            const target = new URL('/auth/request-invite/status', frontendUrl);
            target.searchParams.set('token', statusToken);
            res.redirect(target.toString());
            return;
          }
        }
        res.redirect(
          signInErrorUrl(
            this.config.getOrThrow<string>('app.frontendUrl'),
            err.reason,
          ),
        );
        return;
      }
      throw err;
    }

    // End whatever session THIS browser was already holding before starting a
    // new one. `setAuthCookies` below overwrites the `refresh_token` cookie, so
    // the old session becomes unreachable from here the moment we respond —
    // but it stayed live in the database for the full 30-day refresh lifetime,
    // and the member's security page listed it as another signed-in device.
    // Every re-login after a cleared cookie, an incognito window, or a lapsed
    // session added one more. The cookie reaches us because it is scoped to
    // `/auth` (this route) and `SameSite=Lax` survives the top-level redirect
    // back from Google.
    await this.authService.revokeSessionForToken(
      this.presentingRefreshToken(req),
    );
    const tokens = await this.authService.issueTokens(
      user,
      req.headers['user-agent'],
    );
    setAuthCookies(res, tokens, this.cookieOpts());
    // Honor the validated post-login redirect; fall back to the default landing
    // page when it is absent or fails the open-redirect safety checks.
    res.redirect(resolvePostLoginRedirect(redirect, frontendUrl));
  }

  @ApiOperation({ summary: 'Rotate the refresh token and reset auth cookies.' })
  @ApiCreatedResponse({
    description: 'Tokens rotated; fresh auth cookies set.',
  })
  @ApiUnauthorizedResponse({
    description: 'Missing, invalid, expired, revoked, or reused refresh token.',
  })
  @ApiTooManyRequestsResponse({ description: 'Rate limit exceeded.' })
  @Version(VERSION_NEUTRAL)
  @Public()
  // Rate-limited per refresh CREDENTIAL, not per client IP. The old
  // `@Throttle({ limit: 10, ttl: seconds(60) })` here was IP-keyed, so behind one
  // venue's wifi or a carrier's CGNAT the eleventh renewal in a minute ACROSS
  // ALL the co-located members got a 429 on the one route a signed-in browser
  // cannot do without. `RefreshSessionThrottlerGuard` carries both the tracker
  // and its own limit; see the note on its `handleRequest` for why the limit
  // deliberately does not live in a decorator here.
  //
  // No route-level `@Throttle` remains on purpose: the global IP-keyed guard
  // therefore falls back to the app-wide default, which is what every other
  // route already lives with, instead of singling this one out as the tightest
  // IP bucket in the app.
  @UseGuards(RefreshSessionThrottlerGuard)
  @Post('refresh')
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true }> {
    const raw = this.presentingRefreshToken(req);
    if (!raw) {
      clearAuthCookies(res, this.cookieOpts());
      throw new UnauthorizedException('Missing refresh token');
    }
    let tokens;
    try {
      tokens = await this.authService.rotateRefreshToken(
        raw,
        req.headers['user-agent'],
      );
    } catch (err) {
      // Spec §3: on an invalid/expired/revoked/reused refresh token, 401 AND
      // clear the cookies so the client isn't stuck looping on a poisoned token.
      clearAuthCookies(res, this.cookieOpts());
      throw err;
    }
    setAuthCookies(res, tokens, this.cookieOpts());
    return { ok: true };
  }

  // @Public so an EXPIRED access token still logs the user out (JwtAuthGuard is
  // skipped) — but it stays a POST behind the global CsrfGuard, so it remains
  // CSRF-protected.
  //
  // ENG-741: a logout can never end a session created after it, by
  // construction:
  //   - It never clears the refresh cookie (`clearSignedOutCookies`). The
  //     refresh token is opaque and revoked server-side, so a response that
  //     lands after a newer sign-in can drop at most that session's access
  //     cookie, which the SPA's on-401 refresh restores.
  //   - A body naming `sessionId` binds the logout to that session. When the
  //     browser now holds a DIFFERENT session's refresh cookie (a newer
  //     sign-in replaced it), nothing of that session is touched and no
  //     cookie is cleared; the named session is revoked only when it belongs
  //     to the member whose cookie was presented.
  // A revoke that fails answers 503 `LOGOUT_NOT_CONFIRMED` so the client
  // keeps its marker and retries: with the refresh cookie kept, answering 200
  // would leave a live session in the jar.
  @ApiOperation({ summary: 'Log out this device and clear auth cookies.' })
  @ApiCreatedResponse({
    description:
      'Logged out; access, CSRF and trusted-requester cookies cleared, or nothing cleared when the browser holds a newer session.',
  })
  @ApiServiceUnavailableResponse({
    description:
      'The session could not be revoked (code LOGOUT_NOT_CONFIRMED). The client keeps its pending logout and retries.',
  })
  @Version(VERSION_NEUTRAL)
  @Public()
  @Post('logout')
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    // Typed `unknown` on purpose: the global ValidationPipe skips it, so a
    // malformed body is ignored here, never failing the logout with a 400
    // before the cookies are cleared. Read through `signedOutPushEndpoint`
    // and `loggedOutSessionId`.
    @Body() body: unknown,
  ): Promise<{ ok: true }> {
    const raw = this.presentingRefreshToken(req);
    try {
      const isNewerSessionKept = raw
        ? await this.endLoggedOutSession(raw, body)
        : false;
      if (isNewerSessionKept) return { ok: true };
    } catch (error) {
      // Already shaped by the newer-session branch, which clears no cookie.
      if (error instanceof ServiceUnavailableException) throw error;
      this.clearSignedOutCookies(res);
      throw this.logoutNotConfirmed(error);
    }
    this.clearSignedOutCookies(res);
    return { ok: true };
  }

  /**
   * Revoke the session a logout ends. Resolves true when the browser holds a
   * newer session than the one the body names, in which case the caller
   * clears no cookie. Throws when a revoke fails.
   */
  private async endLoggedOutSession(
    raw: string,
    body: unknown,
  ): Promise<boolean> {
    const namedSessionId = loggedOutSessionId(body);
    if (namedSessionId) {
      const presented = await this.authService.findPresentedSession(raw);
      // An unknown token: nothing to revoke, and the cookies still go.
      if (!presented) return false;
      if (presented.familyId !== namedSessionId) {
        try {
          await this.authService.revokeNamedSessionOfUser(
            presented.userId,
            namedSessionId,
          );
        } catch (error) {
          throw this.logoutNotConfirmed(error);
        }
        return true;
      }
    }
    const ownerId = await this.authService.revokeRefreshToken(raw);
    // ENG-225: the client names this device's push endpoint in the logout
    // request itself, so sign-out is one request dispatched at the click and
    // this device stops receiving the member's pushes even when the tab is
    // closed straight after. Removed only for the owner of the live session
    // just revoked, and only as the exact `{ userId, endpoint }` row.
    const pushEndpoint = signedOutPushEndpoint(body);
    if (ownerId && pushEndpoint) {
      try {
        await this.pushService.removeSubscription(ownerId, pushEndpoint);
      } catch {
        // Best-effort: a push cleanup failure must not block logout. The
        // browser drops the subscription too, so the next delivery attempt
        // gets a 404/410 and prunes the row.
      }
    }
    return false;
  }

  /**
   * The cookies single-device logout clears (ENG-741): the access cookie
   * (it carries the email), the CSRF cookie (self-heals through the
   * `CSRF_REJECTED` retry) and the trusted-requester cookie. The refresh
   * cookie stays, see `clearAccessCookie`.
   */
  private clearSignedOutCookies(res: Response): void {
    clearAccessCookie(res, this.cookieOpts());
    clearCsrfCookie(res);
    // SEC-11: a signed-out browser stops counting as a trusted email-code
    // requester, so a shared device keeps no trace of the address.
    clearTrustedRequesterCookie(res, this.cookieOpts());
  }

  /** Log a failed logout revoke and build its 503 (no token value logged). */
  private logoutNotConfirmed(error: unknown): ServiceUnavailableException {
    this.logger.error(
      'Logout failed to revoke the session',
      error instanceof Error ? error.stack : String(error),
    );
    return new ServiceUnavailableException(
      codedErrorBody(
        LOGOUT_NOT_CONFIRMED_CODE,
        'Your sign-out could not be confirmed. Try again.',
      ),
      { cause: error },
    );
  }

  // "Sign out everywhere, including this device."
  //
  // Restored 2026-09-06 (it was removed on 2026-08-26 for having no caller).
  // The caller now exists: the sessions page's one-shot control, which used to
  // be two separate acts a member had to know to combine.
  //
  // How it differs from `DELETE /account/sessions`: that route signs out the
  // member's OTHER devices and deliberately keeps this one, clearing no
  // cookies. This one ends EVERY session, this device included, so it also has
  // to clear this browser's auth and CSRF cookies on the way out.
  //
  // NOT `@Public()`, unlike `logout`. `revokeAllForUser` takes a user id, and
  // the only identity a public request could offer here is the presenting
  // refresh token — which would mean trusting an unauthenticated caller's
  // cookie to name whose sessions to end. `logout` can be public because it
  // revokes the session of the cookie it was handed (or one named session of
  // that same cookie's member) and clears the caller's own cookies;
  // ending a whole account's sessions is a different blast radius, so it goes
  // through JwtAuthGuard and reads the id off the verified access token. The
  // cost is that a member whose access token has already expired must let the
  // client refresh first, which the SPA does automatically on 401.
  //
  // Unversioned for the same reason as `logout`: the refresh cookie is scoped
  // to `path=/auth`, so a `/v1/auth/...` URL would never receive it and the
  // cookie-clearing half would be operating on a request that never carried
  // the cookie. Stays a POST behind the global CsrfGuard.
  //
  // `USER_SESSION_REVOKED` needs no emit here: `revokeAllForUser` delegates to
  // `revokeAllUserSessions`, which emits it once per call, exactly as
  // `AccountService.revokeOtherSessions` does for its narrower sweep.
  //
  // A failed revoke is an error the member must see (SEC-155). Someone ending
  // the sessions of a lost or stolen device needs to know whether it worked,
  // and clearing this browser's cookies while the other sessions stay live
  // would show "signed out everywhere" when nothing ended. So on failure this
  // route logs the cause, keeps every cookie (the member stays signed in here
  // and can retry from the same page) and answers 503 with
  // `SESSIONS_NOT_REVOKED`. Single-device `logout` answers a failed revoke
  // with its own 503 (`LOGOUT_NOT_CONFIRMED`) and still clears the cookies it
  // always clears, since it keeps the refresh cookie either way (ENG-741).
  @ApiOperation({
    summary: 'Sign out every session including this one, and clear cookies.',
  })
  @ApiCookieAuth('access_token')
  @ApiCreatedResponse({
    description: 'Every session revoked; auth cookies cleared.',
  })
  @ApiUnauthorizedResponse({ description: 'Not authenticated.' })
  @ApiServiceUnavailableResponse({
    description:
      'The sessions could not be revoked (code SESSIONS_NOT_REVOKED). No cookie was cleared, so this device stays signed in and can retry.',
  })
  @Version(VERSION_NEUTRAL)
  @Post('logout-all')
  async logoutAll(
    @CurrentUser() current: CurrentUserData,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ ok: true }> {
    try {
      await this.authService.revokeAllForUser(current.userId);
    } catch (error) {
      // No token value reaches this line: only the member id and the cause.
      this.logger.error(
        `Sign out everywhere failed to revoke sessions: userId=${current.userId}`,
        error instanceof Error ? error.stack : String(error),
      );
      throw new ServiceUnavailableException(
        codedErrorBody(
          SESSIONS_NOT_REVOKED_CODE,
          'Your other sessions could not be signed out. You are still signed in on this device. Try again.',
        ),
        { cause: error },
      );
    }
    clearAuthCookies(res, this.cookieOpts());
    clearCsrfCookie(res);
    // SEC-11: a signed-out browser stops counting as a trusted email-code
    // requester, so a shared device keeps no trace of the address.
    clearTrustedRequesterCookie(res, this.cookieOpts());
    return { ok: true };
  }

  @ApiOperation({ summary: 'Get the currently authenticated user.' })
  @ApiCookieAuth('access_token')
  @ApiOkResponse({ description: 'The current user with their profile.' })
  @ApiUnauthorizedResponse({ description: 'Not authenticated.' })
  @Get('me')
  async me(@CurrentUser() current: CurrentUserData) {
    const user = await this.usersService.findByIdWithProfile(current.userId);
    if (!user) {
      throw new UnauthorizedException();
    }
    // A suspended/banned member is locked out of every gated route, so the
    // account-suspended/banned page has no authed endpoint to call for the
    // reason — it rides on `me` (JWT-only) instead. Null for everyone else.
    const [
      suspensionInfo,
      staffRoles,
      avatarCrops,
      earlyAccessFeatures,
      hasGoogle,
    ] = await Promise.all([
      this.authService.suspensionInfoFor(user),
      // Additive functional grants (STAFF_ROLES) on top of `role`; the
      // frontend capability layer (useMyStaffRoles) reads this. Empty array
      // for a member holding none; admins are a superset resolved client-side.
      this.authService.staffRolesFor(user.id),
      // Single-key batched lookup (mirrors every other surface's
      // `MediaCropService.getMany` usage), a lone GET so `me` still fires one
      // extra query at most, never per-field.
      this.mediaCropService.getMany(
        user.profile?.avatarUrl ? [user.profile.avatarUrl] : [],
      ),
      // Feature keys the member holds an early-access grant for, kept to
      // registry entries flagged `earlyAccess: true` (launched or not). The
      // frontend launch checks read this to open an unlaunched feature for a
      // tester. Empty array for a member holding none.
      this.featureAccess.earlyAccessFeaturesFor(user.id),
      // Whether the account has a Google identity; the frontend offers Google
      // step-up only when it works.
      this.usersService.hasGoogleIdentity(user.id),
    ]);
    return {
      id: user.id,
      // From the JWT (re-read from the DB every request by JwtStrategy), not the
      // entity: `User.email` is `select: false`, and `findByIdWithProfile` is
      // also used by a public invite view that must not load it.
      email: current.email,
      // ENG-741: the session this access token belongs to (its refresh-token
      // family). The SPA binds its logout to it, so a logout that lands late
      // can never end a newer session. Null for a token without `sid`.
      sessionId: current.sessionId ?? null,
      status: user.status,
      role: user.role,
      // NULL for accounts created before the 18+ gate shipped — the frontend
      // contract (AuthUser.ageAttestedAt) already expects a nullable ISO string.
      ageAttestedAt: user.ageAttestedAt?.toISOString() ?? null,
      // NULL only while a brand-new member is still mid-onboarding. The frontend
      // gate reads this to keep an already-onboarded member out of the wizard.
      onboardedAt: user.onboardedAt?.toISOString() ?? null,
      // Resolve the avatar the SAME way every other endpoint does (`toImageUrl`):
      // an uploaded avatar is stored as a bare storage KEY (`avatars/<id>/<uuid>.jpg`),
      // which is not directly fetchable — it must become a `${API_URL}/files/<key>`
      // URL. Returning the raw entity here meant `/auth/me` handed the frontend the
      // bare key, and `<img src="avatars/...">` resolved it relative to the page
      // origin → a broken image for every uploaded photo. Google avatars are already
      // absolute `https://` URLs, so `toImageUrl` passes them through untouched.
      profile: user.profile
        ? {
            // EXPLICIT allowlist, never a spread of the entity. Spreading
            // `user.profile` shipped every column on `profiles` to the
            // member — including `verifiedBy` (the verifying admin's internal
            // user id), `hiddenUntil`, `privateNetwork`, `featuredConsent`,
            // `discoverableIdentities` — and silently added any column a
            // future migration introduces. These seven fields are the whole
            // `AuthUser['profile']` contract the SPA declares
            // (`features/auth/api/auth.api.ts`, and
            // `AuthUser['profile'].photoFraming` for the portrait framing);
            // richer profile data has its own endpoint
            // (`GET /profiles/:slug` -> `toFullProfile`).
            slug: user.profile.slug,
            firstName: user.profile.firstName,
            lastName: user.profile.lastName,
            pronouns: user.profile.pronouns,
            avatarUrl: toImageUrl(user.profile.avatarUrl),
            avatarCrop: cropFor(user.profile.avatarUrl, avatarCrops),
            // Framing rides only beside a photo that renders; the owner always
            // sees their own, and a stored value `toImageUrl` refuses answers null.
            photoFraming: photoFramingBeside(
              toImageUrl(user.profile.avatarUrl),
              user.profile.photoFraming,
            ),
          }
        : null,
      staffRoles,
      // True when the account can step up with Google.
      hasGoogle,
      // Early-access feature keys resolved above (`earlyAccessFeaturesFor`).
      earlyAccessFeatures,
      /**
       * The re-acceptance signal (ID-14). Hand-mapped like every other field
       * here, never a spread.
       *
       * `users.terms_version` / `guidelines_version` were written once at
       * signup and then never read again, so a member could be moderated under
       * a rule added after they joined with nothing on record showing they had
       * ever seen it. Pairing what the member has on file with what is
       * currently in effect is the whole signal the frontend gate needs: when
       * `accepted*` is behind `current*`, the re-acceptance sheet opens.
       *
       * Both `accepted*` are NULL for an account that predates the columns
       * (deliberately never backfilled — agreeing is a specific act, so a
       * manufactured version would be a lie). The frontend treats NULL as
       * "behind", which is correct: we have no evidence they agreed to
       * anything, so we ask.
       */
      policyVersions: {
        currentTerms: CURRENT_TERMS_VERSION,
        currentGuidelines: CURRENT_GUIDELINES_VERSION,
        acceptedTerms: user.termsVersion,
        acceptedGuidelines: user.guidelinesVersion,
      },
      // { suspendedUntil, suspension } — both null unless the member is suspended.
      ...suspensionInfo,
    };
  }

  /**
   * Finish onboarding: stamp `onboarded_at` and record agreement to the current
   * community guidelines.
   *
   * Behind `ActiveMemberGuard`, which is the one route on this controller that
   * wants it. Stamping those two columns is the member declaring themselves
   * fully joined, and until now nothing here read `status`, so a suspended,
   * banned or deactivated account could complete its own onboarding while under
   * moderation and hand itself the stamps that every "is this member finished?"
   * check downstream reads.
   *
   * The guard does not lock out the legitimate caller, which is the case worth
   * being careful about. Being partway through the wizard is not a status:
   * `UserStatus` has exactly `active`, `suspended` and `deactivated`, every
   * newly created member starts `active` (`UsersService.create` defaults to it),
   * and "not yet onboarded" is a null `onboarded_at` on an otherwise active row.
   * So the guard rejects the three accounts it is aimed at and passes everybody
   * who is genuinely mid-wizard.
   *
   * A 403 rather than a silent no-op: a suspended member reloading the wizard
   * should be told the account is locked, and the client already renders the
   * suspension screen from `GET /auth/me`.
   */
  @ApiOperation({
    summary:
      'Mark the current member as having finished onboarding and agreed to the community guidelines.',
  })
  @ApiCookieAuth('access_token')
  @ApiCreatedResponse({
    description:
      'Onboarding recorded; returns the onboarding + guidelines-agreement stamps.',
  })
  @ApiUnauthorizedResponse({ description: 'Not authenticated.' })
  @ApiForbiddenResponse({
    description: 'The account is suspended, banned or deactivated.',
  })
  @UseGuards(ActiveMemberGuard)
  @Post('onboarding/complete')
  async completeOnboarding(
    @CurrentUser() current: CurrentUserData,
    @Body() dto: CompleteOnboardingDto,
  ): Promise<{
    onboardedAt: string;
    guidelinesAcceptedAt: string;
    guidelinesVersion: string;
  }> {
    const result = await this.usersService.markOnboarded(current.userId, {
      guidelinesVersion: dto.guidelinesVersion,
    });
    return {
      onboardedAt: result.onboardedAt.toISOString(),
      guidelinesAcceptedAt: result.guidelinesAcceptedAt.toISOString(),
      guidelinesVersion: result.guidelinesVersion,
    };
  }

  /**
   * Mint a short-lived, single-use ticket for `session:reauth` (ENG-219,
   * frontend half). Authenticated the SAME way every other non-`@Public()`
   * route on this controller is: the global `JwtAuthGuard` reads the
   * httpOnly `access_token` cookie, and, being a state-mutating POST, this
   * also sits behind the global `CsrfGuard`. This adds no new auth
   * mechanism, deliberately: the whole point of the ticket is to extend a
   * socket while keeping the access token's own JWT out of JavaScript
   * entirely (`access_token` is `httpOnly`), a stand-in for that JWT rather
   * than a second credential.
   *
   * Costs no DB round trip: `current` is already the DB-fresh snapshot
   * `JwtStrategy.validate` read for THIS request, so minting is pure
   * in-memory work (`SocketTicketService.mint`). Deliberately does NOT spend
   * a refresh-token rotation. See `SocketTicketService`'s own doc for why a
   * ticket is a separate, cheap primitive rather than reusing `POST
   * /auth/refresh`, which rotates a 30-day credential and is rate-limited
   * far tighter than a routine ~15-minute socket renewal needs.
   *
   * `current.status` and `current.sessionId` are baked into the ticket at
   * mint time and re-checked, unweakened, by `ChatGateway.handleReauth`'s
   * `assertClaimsAdmitted` at REDEMPTION time: active status, platform
   * lockdown, and session liveness, the same checks a token-based reauth or
   * a fresh handshake would run. A suspended member, a signed-out session,
   * or a platform lockdown enacted between mint and redeem all still refuse
   * at redemption regardless of what this endpoint handed back.
   */
  @ApiOperation({
    summary:
      'Mint a short-lived, single-use ticket for extending an open chat socket via session:reauth.',
  })
  @ApiCookieAuth('access_token')
  @ApiCreatedResponse({ description: 'Ticket minted.' })
  @ApiUnauthorizedResponse({ description: 'Not authenticated.' })
  @ApiTooManyRequestsResponse({ description: 'Rate limit exceeded.' })
  @UseGuards(SocketTicketThrottlerGuard, ActiveMemberGuard)
  @Post('socket-ticket')
  mintSocketTicket(
    @CurrentUser() current: CurrentUserData,
  ): SocketTicketMintResult {
    return this.socketTickets.mint(
      current.userId,
      current.sessionId,
      current.status as UserStatus,
      this.config.getOrThrow<number>('auth.jwtAccessTtlMs'),
    );
  }
}
