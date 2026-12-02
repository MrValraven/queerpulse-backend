import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Reason codes for a co-host invite the event or the invitee cannot take
 * (SEC-117). Each one answers with the body `{ statusCode, code, message }`,
 * so the frontend names the cause.
 *
 * A block between the people involved, and an invitee who is suspended or
 * deactivated, have NO code here on purpose: those answer exactly like an
 * unknown member slug (on send) or a missing invite (on accept), so the
 * refusal never reveals a block or a member's account state.
 */
export type CohostInviteErrorCode =
  | 'cohost_invite_event_cancelled'
  | 'cohost_invite_event_taken_down'
  | 'cohost_invite_event_ended'
  | 'cohost_invite_invitee_is_host'
  | 'cohost_invite_already_cohost'
  | 'cohost_invite_already_pending';

export const COHOST_INVITE_ERRORS: Readonly<
  Record<CohostInviteErrorCode, { status: HttpStatus; message: string }>
> = {
  cohost_invite_event_cancelled: {
    status: HttpStatus.CONFLICT,
    message: 'This event was cancelled, so it cannot take new co-hosts.',
  },
  // A moderator hid or removed the event. Its organisers still reach it, so
  // the reason is theirs to read.
  cohost_invite_event_taken_down: {
    status: HttpStatus.CONFLICT,
    message: 'Moderators took this event down, so it cannot take new co-hosts.',
  },
  cohost_invite_event_ended: {
    status: HttpStatus.CONFLICT,
    message: 'This event has already happened, so it cannot take new co-hosts.',
  },
  cohost_invite_invitee_is_host: {
    status: HttpStatus.CONFLICT,
    message: 'This member hosts this event.',
  },
  cohost_invite_already_cohost: {
    status: HttpStatus.CONFLICT,
    message: 'This member already co-hosts this event.',
  },
  // The sentence the duplicate-invite refusal has always sent, now with a
  // code beside it.
  cohost_invite_already_pending: {
    status: HttpStatus.CONFLICT,
    message: 'An invite is already pending for this member',
  },
};

export function cohostInviteError(code: CohostInviteErrorCode): HttpException {
  const { status, message } = COHOST_INVITE_ERRORS[code];
  return new HttpException({ statusCode: status, code, message }, status);
}
