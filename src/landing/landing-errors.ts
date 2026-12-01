import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';

/** Every reason the admin landing routes refuse a request with. The admin
 *  editor maps each code to its own EN and PT line (`landingErrorCopy`). */
export type LandingErrorCode =
  | 'landing_quote_required'
  | 'landing_changemaker_copy_required'
  | 'landing_kicker_too_long'
  | 'landing_subtitle_too_long'
  | 'landing_photo_consent_required'
  | 'landing_photo_not_yours'
  | 'landing_photo_upload_missing'
  | 'landing_override_member_only'
  | 'landing_feature_not_found'
  | 'landing_target_ineligible'
  | 'landing_target_already_featured'
  | 'landing_order_mismatch';

/** Status and English message per code. The message is the server log line
 *  and the fallback a client shows when it has no copy for the code. */
export const LANDING_ERRORS: Record<
  LandingErrorCode,
  { status: HttpStatus; message: string }
> = {
  landing_quote_required: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Member feature requires a quote.',
  },
  landing_changemaker_copy_required: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Changemaker feature requires a cause and a blurb.',
  },
  landing_kicker_too_long: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The kicker line must be 80 characters or fewer.',
  },
  landing_subtitle_too_long: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The subtitle must be 120 characters or fewer.',
  },
  landing_photo_consent_required: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Saving a homepage photo needs the consent tick.',
  },
  landing_photo_not_yours: {
    status: HttpStatus.FORBIDDEN,
    message: 'Use a photo you uploaded.',
  },
  landing_photo_upload_missing: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The uploaded photo was not found.',
  },
  landing_override_member_only: {
    status: HttpStatus.BAD_REQUEST,
    message: 'Only member slots take a homepage photo or framing.',
  },
  landing_feature_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'Landing feature not found.',
  },
  landing_target_ineligible: {
    status: HttpStatus.BAD_REQUEST,
    message: 'This target cannot be featured right now.',
  },
  landing_target_already_featured: {
    status: HttpStatus.CONFLICT,
    message: 'This target is already featured in this section.',
  },
  landing_order_mismatch: {
    status: HttpStatus.BAD_REQUEST,
    message:
      'orderedIds must be exactly the current feature ids for this section.',
  },
};

/**
 * The exception for one landing refusal, with the body
 * `{ statusCode, code, message, ...details }`. The class matches the status
 * (404 `NotFoundException`, 403 `ForbiddenException`, 409
 * `ConflictException`, 400 `BadRequestException`), so a caller that checks
 * the class keeps working. Mirrors `studioErrorWithDetails`: the code, the
 * status and the message always win over a detail of that name.
 */
export function landingError(
  code: LandingErrorCode,
  details: Record<string, unknown> = {},
): HttpException {
  const { status, message } = LANDING_ERRORS[code];
  const body = { ...details, statusCode: status, code, message };
  if (status === HttpStatus.NOT_FOUND) {
    return new NotFoundException(body);
  }
  if (status === HttpStatus.FORBIDDEN) {
    return new ForbiddenException(body);
  }
  if (status === HttpStatus.CONFLICT) {
    return new ConflictException(body);
  }
  if (status === HttpStatus.BAD_REQUEST) {
    return new BadRequestException(body);
  }
  return new HttpException(body, status);
}
