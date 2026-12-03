import { ConfigService } from '@nestjs/config';
import { CookieOptions, Response } from 'express';

// The OAuth `state` nonce only needs to survive the Google consent round-trip.
const OAUTH_STATE_MAX_AGE = 10 * 60 * 1000; // 10m

/**
 * The refresh token is only ever read by `POST /auth/refresh` and
 * `POST /auth/logout`, so it is scoped to `/auth` rather than `/`. That keeps a
 * 30-day credential off every ordinary API call, every socket handshake, and
 * every proxy/APM/error-reporter that captures request headers along the way.
 *
 * `clearCookie` must pass the SAME path or the browser ignores it and the cookie
 * survives logout — hence one constant, used by both set and clear.
 */
const REFRESH_COOKIE_PATH = '/auth';

/**
 * Name of the httpOnly access-token cookie. Exported for `LaunchedFeaturesGuard`,
 * which checks only that the cookie is present before JWT validation runs.
 */
export const ACCESS_TOKEN_COOKIE = 'access_token';

export interface AuthCookieOpts {
  secure: boolean;
  domain?: string;
}

/**
 * Adds the two session lifetimes, which are NOT constants here: they are
 * derived from `auth.jwtAccessTtlMs` / `auth.jwtRefreshTtlMs` by the caller
 * (see `AuthController.cookieOpts`). Hardcoding them here meant a
 * `JWT_REFRESH_TTL` change in the deploy dashboard silently desynced the cookie
 * the browser keeps from the JWT the server accepts.
 */
export interface SessionCookieOpts extends AuthCookieOpts {
  accessMaxAge: number;
  refreshMaxAge: number;
}

function base(opts: AuthCookieOpts): CookieOptions {
  return {
    httpOnly: true,
    secure: opts.secure,
    sameSite: 'lax',
    path: '/',
    ...(opts.domain ? { domain: opts.domain } : {}),
  };
}

function refreshBase(opts: AuthCookieOpts): CookieOptions {
  return { ...base(opts), path: REFRESH_COOKIE_PATH };
}

export function setAuthCookies(
  res: Response,
  tokens: { accessToken: string; refreshToken: string },
  opts: SessionCookieOpts,
): void {
  res.cookie(ACCESS_TOKEN_COOKIE, tokens.accessToken, {
    ...base(opts),
    maxAge: opts.accessMaxAge,
  });
  res.cookie('refresh_token', tokens.refreshToken, {
    ...refreshBase(opts),
    maxAge: opts.refreshMaxAge,
  });
}

export function clearAuthCookies(res: Response, opts: AuthCookieOpts): void {
  res.clearCookie(ACCESS_TOKEN_COOKIE, base(opts));
  res.clearCookie('refresh_token', refreshBase(opts));
}

/**
 * Clear only the access-token cookie. Single-device logout uses this and
 * keeps the refresh cookie in the jar (ENG-741): the refresh token is opaque
 * and logout revokes it server-side, so a revoked one ends nothing more, while
 * a logout response that lands late can then never delete a NEWER session's
 * refresh cookie. At most it drops that session's access cookie, which the
 * SPA's on-401 refresh restores from the intact refresh cookie. The access
 * cookie still goes because it carries the member's email.
 */
export function clearAccessCookie(res: Response, opts: AuthCookieOpts): void {
  res.clearCookie(ACCESS_TOKEN_COOKIE, base(opts));
}

/**
 * Set the short-lived, httpOnly `oauth_state` nonce cookie. Same flags as the
 * auth cookies (httpOnly + SameSite=Lax so it survives the top-level redirect
 * back from Google) plus a tight max-age.
 */
export function setOAuthStateCookie(
  res: Response,
  nonce: string,
  opts: AuthCookieOpts,
): void {
  res.cookie('oauth_state', nonce, {
    ...base(opts),
    maxAge: OAUTH_STATE_MAX_AGE,
  });
}

/** Clear the one-time `oauth_state` nonce cookie. */
export function clearOAuthStateCookie(
  res: Response,
  opts: AuthCookieOpts,
): void {
  res.clearCookie('oauth_state', base(opts));
}

/**
 * Clear the CSRF double-submit cookie. It is set host-only (no domain) with
 * `path: '/'` by CsrfController, so we clear it with a matching path and no
 * domain regardless of the auth-cookie domain.
 *
 * We clear BOTH names because the production cookie carries the `__Host-` prefix
 * (see security/csrf-cookie.ts) while dev — and any session predating the prefix
 * — uses the bare `csrf_token`. The `__Host-` deletion must itself satisfy the
 * prefix rules (Secure + Path=/ + no Domain) or the browser rejects it; over
 * plain-HTTP dev that Set-Cookie is simply ignored, which is harmless since dev
 * never sets the `__Host-` variant. Clearing a cookie that isn't present is a
 * no-op, so issuing both is always safe.
 */
export function clearCsrfCookie(res: Response): void {
  res.clearCookie('csrf_token', { path: '/' });
  res.clearCookie('__Host-csrf_token', { path: '/', secure: true });
}

/** Name of the httpOnly cookie that identifies the browser asking for email codes. */
export const EMAIL_CODE_REQUESTER_COOKIE = 'email_code_requester';

/** The requester cookie lives 30 days, like the refresh token. */
export const EMAIL_CODE_REQUESTER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Session cookie options from config. The two `maxAge`s derive from the
 * configured JWT TTLs so the cookie and the token expire together.
 */
export function sessionCookieOptsFromConfig(
  config: ConfigService,
): SessionCookieOpts {
  return {
    secure: config.get<string>('app.nodeEnv') === 'production',
    domain: config.get<string>('auth.cookieDomain') || undefined,
    accessMaxAge: config.getOrThrow<number>('auth.jwtAccessTtlMs'),
    refreshMaxAge: config.getOrThrow<number>('auth.jwtRefreshTtlMs'),
  };
}

/** Set the email-code requester cookie, scoped to `/auth` like the refresh token. */
export function setEmailCodeRequesterCookie(
  res: Response,
  value: string,
  opts: AuthCookieOpts,
): void {
  res.cookie(EMAIL_CODE_REQUESTER_COOKIE, value, {
    ...refreshBase(opts),
    maxAge: EMAIL_CODE_REQUESTER_MAX_AGE_MS,
  });
}
