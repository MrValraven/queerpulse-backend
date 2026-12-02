import type { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/node';

/**
 * Report a failure from work that runs outside a request: a `@Cron` sweep, an
 * `@OnEvent` listener, a fire-and-forget follow-up.
 *
 * Request failures reach Sentry through the exception filters. Background work
 * has no such path. `@nestjs/schedule` crons and `@OnEvent` listeners (the
 * event emitter runs with its default `suppressErrors`) only log what escapes
 * them, and every sweep here also catches its own errors so a database blip
 * cannot become an unhandled rejection. The upshot was that a statutory sweep
 * (refresh-token purge, data retention) could fail every night and only a log
 * line would ever know. This helper keeps the log line and also sends the
 * error to Sentry, tagged with the job name so alerts can group by job.
 *
 * Only the error itself goes to Sentry, with no extra context. A
 * `QueryFailedError` carries the statement's bound parameters on its own
 * properties, and those can hold member data, so nothing from the error object
 * is copied into tags or extras here.
 *
 * Some modules keep their log lines free of error messages: a driver message
 * (a Postgres constraint or syntax error, for one) can echo the values it was
 * handed, and those can be member data. Those callers pass
 * `{ logErrorClassOnly: true }`, so the log line carries the job name and the
 * error class name only. Sentry still gets the full error, so the failure stays
 * diagnosable without putting the message in the logs.
 *
 * `Sentry.captureException` is a no-op when Sentry was never initialised (no
 * DSN). The capture is wrapped so a reporting fault can never turn a handled
 * failure into a thrown one: this function never throws.
 *
 * @param logger The caller's Nest logger (only `error` is used).
 * @param job Short stable kebab-case job name, such as `'refresh-token-purge'`.
 *   It becomes the `background_job` Sentry tag.
 * @param error Whatever the caller caught.
 * @param options `logErrorClassOnly` logs the error class name (or the
 *   `typeof` of a non-Error value) with no message or stack. Sentry still
 *   receives the full error.
 */
export function reportBackgroundError(
  logger: Pick<Logger, 'error'>,
  job: string,
  error: unknown,
  options?: { logErrorClassOnly?: boolean },
): void {
  const detail = options?.logErrorClassOnly
    ? errorClassName(error)
    : error instanceof Error
      ? (error.stack ?? error.message)
      : String(error);
  try {
    logger.error(`${job} failed: ${detail}`);
  } catch {
    // A broken logger must not stop the Sentry report below.
  }
  try {
    Sentry.captureException(error, { tags: { background_job: job } });
  } catch {
    // Reporting is best effort; the log line above already recorded the failure.
  }
}

/** The error's class name for an Error, or the value's `typeof` otherwise. */
function errorClassName(error: unknown): string {
  if (error instanceof Error) {
    return error.constructor?.name || 'Error';
  }
  return typeof error;
}
