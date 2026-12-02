/**
 * Machine codes for housing group refusals added after the codes that live
 * beside `HousingGroupsService`. Every VALUE is a frozen contract with the
 * frontend classifier, which maps each code to its own copy.
 */
export const HOUSING_GROUP_ERROR_CODE = {
  // SEC-144: a moderator deciding on, or putting back, a group listing they
  // posted themselves.
  HOUSING_GROUP_LISTING_SELF_REVIEW: 'HOUSING_GROUP_LISTING_SELF_REVIEW',
} as const;

export type HousingGroupErrorCode =
  (typeof HOUSING_GROUP_ERROR_CODE)[keyof typeof HOUSING_GROUP_ERROR_CODE];
