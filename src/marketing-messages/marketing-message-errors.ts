import {
  BadRequestException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';

/** Every reason the admin marketing-message routes refuse a request with. The
 *  admin page maps each code to its own EN and PT line. */
export type MarketingMessageErrorCode =
  | 'marketing_message_title_required'
  | 'marketing_message_title_too_long'
  | 'marketing_message_note_too_long'
  | 'marketing_message_text_required'
  // `field: 'bodyEn' | 'bodyPt'` rides in the body.
  | 'marketing_message_text_too_long'
  | 'marketing_message_not_found'
  | 'marketing_message_order_mismatch';

/** Status and English message per code. The message is the server log line
 *  and the fallback a client shows when it has no copy for the code. */
export const MARKETING_MESSAGE_ERRORS: Record<
  MarketingMessageErrorCode,
  { status: HttpStatus; message: string }
> = {
  marketing_message_title_required: {
    status: HttpStatus.BAD_REQUEST,
    message: 'A marketing message needs a title.',
  },
  marketing_message_title_too_long: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The title must be 120 characters or fewer.',
  },
  marketing_message_note_too_long: {
    status: HttpStatus.BAD_REQUEST,
    message: 'The usage note must be 200 characters or fewer.',
  },
  marketing_message_text_required: {
    status: HttpStatus.BAD_REQUEST,
    message: 'A marketing message needs an English or a Portuguese text.',
  },
  marketing_message_text_too_long: {
    status: HttpStatus.BAD_REQUEST,
    message: 'A text must be 10000 characters or fewer.',
  },
  marketing_message_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'Marketing message not found.',
  },
  marketing_message_order_mismatch: {
    status: HttpStatus.BAD_REQUEST,
    message: 'orderedIds must be exactly the current marketing message ids.',
  },
};

/**
 * The exception for one marketing-message refusal, with the body
 * `{ statusCode, code, message, ...details }`. The class matches the status
 * (404 `NotFoundException`, 400 `BadRequestException`). Mirrors
 * `landingError`: the code, the status and the message always win over a
 * detail of that name.
 */
export function marketingMessageError(
  code: MarketingMessageErrorCode,
  details: Record<string, unknown> = {},
): HttpException {
  const { status, message } = MARKETING_MESSAGE_ERRORS[code];
  const body = { ...details, statusCode: status, code, message };
  if (status === HttpStatus.NOT_FOUND) {
    return new NotFoundException(body);
  }
  if (status === HttpStatus.BAD_REQUEST) {
    return new BadRequestException(body);
  }
  return new HttpException(body, status);
}
