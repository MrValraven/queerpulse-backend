import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Reason codes for giving a renamed event its new link. Each one answers with
 * the body `{ statusCode, code, message }`, so the frontend names the cause.
 */
export type EventSlugErrorCode = 'event_slug_unavailable';

export const EVENT_SLUG_ERRORS: Readonly<
  Record<EventSlugErrorCode, { status: HttpStatus; message: string }>
> = {
  // Every candidate link built from the new title was claimed by another
  // event between the check and the save, on every retry.
  event_slug_unavailable: {
    status: HttpStatus.CONFLICT,
    message:
      'Other events claimed every link built from this title while it was saving. Save again to try a new link.',
  },
};

export function eventSlugError(code: EventSlugErrorCode): HttpException {
  const { status, message } = EVENT_SLUG_ERRORS[code];
  return new HttpException({ statusCode: status, code, message }, status);
}
