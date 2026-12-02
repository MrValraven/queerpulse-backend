/**
 * Machine codes for changemaker refusals. Every VALUE is a frozen contract
 * with the frontend classifier, which maps each code to its own copy.
 */
export const CHANGEMAKER_ERROR_CODE = {
  // ENG-720: the member already has a pending nomination of this person.
  CHANGEMAKER_NOMINATION_ALREADY_PENDING:
    'CHANGEMAKER_NOMINATION_ALREADY_PENDING',
} as const;

export type ChangemakerErrorCode =
  (typeof CHANGEMAKER_ERROR_CODE)[keyof typeof CHANGEMAKER_ERROR_CODE];

/**
 * `POST /changemakers/nominations` route throttle (ENG-720). Each nomination
 * is a person a moderator may write a story about, so five an hour lets a
 * member put forward a few people in one sitting and stops a flood of the
 * editorial queue.
 */
export const CHANGEMAKER_NOMINATION_THROTTLE_LIMIT = 5;
export const CHANGEMAKER_NOMINATION_THROTTLE_TTL_SECONDS = 60 * 60;
