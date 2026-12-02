/**
 * Machine codes for housing listing refusals. Every VALUE is a frozen
 * contract with the frontend classifier, which maps each code to its own copy.
 */
export const HOUSING_LISTING_ERROR_CODE = {
  // SEC-144: a moderator deciding on a listing they posted themselves.
  HOUSING_LISTING_SELF_REVIEW: 'HOUSING_LISTING_SELF_REVIEW',
} as const;

export type HousingListingErrorCode =
  (typeof HOUSING_LISTING_ERROR_CODE)[keyof typeof HOUSING_LISTING_ERROR_CODE];
