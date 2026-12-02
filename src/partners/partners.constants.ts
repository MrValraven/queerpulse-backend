/**
 * Machine codes for partner refusals. Every VALUE is a frozen contract with
 * the frontend classifier, which maps each code to its own copy.
 */
export const PARTNER_ERROR_CODE = {
  // SEC-144: a staff member triaging an application they filed, or one for a
  // partner whose page they maintain.
  PARTNER_SELF_REVIEW: 'PARTNER_SELF_REVIEW',
  // ENG-720: the member already has a pending application for a business of
  // the same name.
  PARTNER_APPLICATION_ALREADY_PENDING: 'PARTNER_APPLICATION_ALREADY_PENDING',
} as const;

export type PartnerErrorCode =
  (typeof PARTNER_ERROR_CODE)[keyof typeof PARTNER_ERROR_CODE];

/**
 * `POST /partner-applications` route throttle (ENG-720). An application is a
 * long form about one organisation, and a member runs at most a handful, so
 * five an hour leaves room for a retry after a validation error and stops a
 * script from filling the partnerships queue.
 */
export const PARTNER_APPLICATION_THROTTLE_LIMIT = 5;
export const PARTNER_APPLICATION_THROTTLE_TTL_SECONDS = 60 * 60;
