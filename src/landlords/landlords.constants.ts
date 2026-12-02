/**
 * Machine codes for landlord directory refusals. Every VALUE is a frozen
 * contract with the frontend classifier, which maps each code to its own copy.
 */
export const LANDLORD_ERROR_CODE = {
  // ENG-720: the member already has a suggestion of a landlord with this name
  // waiting in review.
  LANDLORD_SUGGESTION_ALREADY_PENDING: 'LANDLORD_SUGGESTION_ALREADY_PENDING',
  // ENG-720: the member already has a pending intro request to this landlord.
  LANDLORD_INTRO_ALREADY_PENDING: 'LANDLORD_INTRO_ALREADY_PENDING',
} as const;

export type LandlordErrorCode =
  (typeof LANDLORD_ERROR_CODE)[keyof typeof LANDLORD_ERROR_CODE];

/**
 * `POST /landlords` route throttle (ENG-720). A suggestion is a directory
 * entry a moderator has to research, and a member rarely knows more than a
 * few landlords worth adding, so five an hour covers an honest batch.
 */
export const LANDLORD_SUGGESTION_THROTTLE_LIMIT = 5;
export const LANDLORD_SUGGESTION_THROTTLE_TTL_SECONDS = 60 * 60;

/**
 * `POST /landlords/:slug/intro-requests` route throttle (ENG-720). Someone
 * looking for a home may ask to meet several landlords in one sitting, so
 * this allows ten an hour; the per-landlord pending dedupe already stops
 * repeats to the same one.
 */
export const LANDLORD_INTRO_THROTTLE_LIMIT = 10;
export const LANDLORD_INTRO_THROTTLE_TTL_SECONDS = 60 * 60;
