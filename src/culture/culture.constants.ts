/**
 * Machine codes for culture refusals. Every VALUE is a frozen contract with
 * the frontend classifier, which maps each code to its own copy.
 */
export const CULTURE_ERROR_CODE = {
  // ENG-727: the member already expressed interest in this commission. A
  // commission interest has no status column and staff never close one, so
  // every recorded interest counts as still open.
  COMMISSION_INTEREST_ALREADY_PENDING: 'COMMISSION_INTEREST_ALREADY_PENDING',
} as const;

export type CultureErrorCode =
  (typeof CULTURE_ERROR_CODE)[keyof typeof CULTURE_ERROR_CODE];

/**
 * `POST /commissions/interest` route throttle (ENG-727). The board lists a
 * handful of commissions and each one takes one interest per member, so five
 * an hour covers a member answering several and stops a script from filing
 * 4,000-character messages into the editorial queue.
 */
export const COMMISSION_INTEREST_THROTTLE_LIMIT = 5;
export const COMMISSION_INTEREST_THROTTLE_TTL_SECONDS = 60 * 60;
