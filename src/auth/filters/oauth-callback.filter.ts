import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as Sentry from '@sentry/node';
import { Request, Response } from 'express';
import { OAuthCallbackError } from '../errors/oauth-callback.error';
import { SignupRejectedError } from '../errors/signup-rejected.error';
import { decodeOAuthState } from '../oauth-state';
import { oauthFailureUrl } from '../safe-redirect';

/**
 * Codes this filter adds to the `?error=` / `#reauthError=` vocabulary
 * (ENG-734). The SPA maps each one to its own notice; every value is a frozen
 * contract with `queerpulse/src/features/auth/signInNotices.ts` and
 * `queerpulse/src/features/settings/api/reauthErrorMessage.ts`.
 */
export const OAUTH_CALLBACK_FAILURE_CODE = {
  // A throttler 429 on the callback: too many sign-in attempts from this
  // connection in a short window.
  RATE_LIMITED: 'rate_limited',
  // `PlatformLockdownGuard`'s 503 (`code: 'PLATFORM_LOCKED'`). The auth
  // controller is `@LockdownExempt()` today, so this is a backstop in case
  // that ever changes.
  PLATFORM_LOCKED: 'platform_locked',
  // Our own server failed while finishing sign-in (a database error, any
  // other 5xx). Distinct from Google's `server_error`, whose copy blames Google.
  INTERNAL_ERROR: 'internal_error',
  // Any other refusal with no specific code: the existing generic notice.
  OAUTH_FAILED: 'oauth_failed',
} as const;

/** Body codes from shared guards that map to a callback failure code. */
const CODED_REFUSAL_FAILURE_CODES: ReadonlyMap<string, string> = new Map([
  ['PLATFORM_LOCKED', OAUTH_CALLBACK_FAILURE_CODE.PLATFORM_LOCKED],
]);

/** The machine `code` an HttpException body carries, if any. */
function bodyCodeOf(exception: HttpException): string | undefined {
  const body = exception.getResponse();
  if (typeof body !== 'object' || body === null) return undefined;
  const code = (body as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * The failure code a callback exception lands on, and whether it is an
 * unexpected fault that must be logged at error level with its stack.
 */
export function oauthCallbackFailureFor(exception: unknown): {
  code: string;
  isUnexpected: boolean;
} {
  if (exception instanceof OAuthCallbackError) {
    return { code: exception.code, isUnexpected: false };
  }
  // The controller turns these into redirects itself; one thrown from
  // anywhere else on the route still carries its own reason.
  if (exception instanceof SignupRejectedError) {
    return { code: exception.reason, isUnexpected: false };
  }
  if (exception instanceof HttpException) {
    const status: number = exception.getStatus();
    if (status === Number(HttpStatus.TOO_MANY_REQUESTS)) {
      return {
        code: OAUTH_CALLBACK_FAILURE_CODE.RATE_LIMITED,
        isUnexpected: false,
      };
    }
    const bodyCode = bodyCodeOf(exception);
    const mappedCode =
      bodyCode === undefined
        ? undefined
        : CODED_REFUSAL_FAILURE_CODES.get(bodyCode);
    if (mappedCode) {
      return { code: mappedCode, isUnexpected: false };
    }
    if (status >= 500) {
      return {
        code: OAUTH_CALLBACK_FAILURE_CODE.INTERNAL_ERROR,
        isUnexpected: true,
      };
    }
    return {
      code: OAUTH_CALLBACK_FAILURE_CODE.OAUTH_FAILED,
      isUnexpected: false,
    };
  }
  return {
    code: OAUTH_CALLBACK_FAILURE_CODE.INTERNAL_ERROR,
    isUnexpected: true,
  };
}

/**
 * Turns EVERY exception on the Google callback route into a user-facing
 * redirect (ENG-734). The callback is a top-level browser navigation, so a
 * JSON 401/429/500 would leave the member staring at a raw error body; this
 * bounces them to the SPA with a machine-readable code it maps to a notice.
 *
 * - `OAuthCallbackError` (from `GoogleAuthGuard`) keeps its own code.
 * - A throttler 429 lands as `rate_limited`.
 * - An HttpException whose body carries a known guard code (the lockdown
 *   guard's `PLATFORM_LOCKED`) lands as that refusal's own code.
 * - Any other 5xx and any non-HTTP error (a database fault) lands as
 *   `internal_error` and is logged with its stack and reported to Sentry,
 *   because this filter keeps it from reaching `AllExceptionsFilter`.
 * - Any other 4xx lands as the generic `oauth_failed`.
 *
 * Applied at the callback route via `@UseFilters(OAuthCallbackFilter)`. Passing
 * the class lets Nest instantiate it and inject `ConfigService`. A method
 * scoped filter wraps the whole route pipeline: the global guards (throttler
 * first), the route's `GoogleAuthGuard` and the handler body.
 *
 * A step-up reauth (`reauth: true` in `state`) lands back on the page the
 * member started from with `#reauthError=<code>` (PRD-502): cancelling Google's
 * screen on the delete-account page must not drop a signed-in member on the
 * sign-in page.
 */
@Catch()
export class OAuthCallbackFilter implements ExceptionFilter {
  private readonly logger = new Logger(OAuthCallbackFilter.name);

  constructor(private readonly config: ConfigService) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<Request>();
    const { code, isUnexpected } = oauthCallbackFailureFor(exception);

    if (isUnexpected) {
      this.logger.error(
        `Google sign-in callback failed: ${
          exception instanceof Error
            ? (exception.stack ?? exception.message)
            : String(exception)
        }`,
      );
      if (process.env.SENTRY_DSN) {
        Sentry.captureException(exception);
      }
    } else if (!(exception instanceof OAuthCallbackError)) {
      this.logger.warn(`Google sign-in callback refused: code=${code}`);
    }

    // A response already on its way cannot be redirected; the log above is
    // all that is left to do.
    if (res.headersSent) return;

    const rawState =
      typeof req?.query?.state === 'string' ? req.query.state : undefined;
    res.redirect(
      oauthFailureUrl(
        decodeOAuthState(rawState),
        this.config.getOrThrow<string>('app.frontendUrl'),
        code,
      ),
    );
  }
}
