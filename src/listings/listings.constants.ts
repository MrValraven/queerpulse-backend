/**
 * Machine codes for refusals the listings module answers with. Each one goes
 * out through `codedErrorBody`, and every VALUE is a contract with the
 * frontend, which maps the code to its own copy line.
 */
export const LISTING_ERROR_CODE = {
  // SEC-143. The staff member resolving an edit suggestion filed it.
  EDIT_SUGGESTION_SELF_REVIEW: 'EDIT_SUGGESTION_SELF_REVIEW',
  // SEC-143. The staff member resolving an edit suggestion owns or
  // co-manages the listing it corrects.
  EDIT_SUGGESTION_OWN_LISTING: 'EDIT_SUGGESTION_OWN_LISTING',
  // SEC-143. The suggestion was accepted or dismissed already, possibly by a
  // second reviewer a moment earlier.
  EDIT_SUGGESTION_ALREADY_DECIDED: 'EDIT_SUGGESTION_ALREADY_DECIDED',
  // SEC-143. A typed replacement value writes a column the direct staff edit
  // route (`PATCH /admin/listings/:ref`) keeps for admins.
  EDIT_SUGGESTION_OVERRIDE_NEEDS_ADMIN: 'EDIT_SUGGESTION_OVERRIDE_NEEDS_ADMIN',
  // SEC-144. A staff member set the moderation status of a listing they own,
  // co-manage or suggested.
  LISTING_STATUS_SELF_REVIEW: 'LISTING_STATUS_SELF_REVIEW',
  // SEC-144. A staff member set the queer-owned badge on a listing they own,
  // co-manage or suggested.
  LISTING_BADGE_SELF_REVIEW: 'LISTING_BADGE_SELF_REVIEW',
  // SEC-147. The listing owner or one of its co-managers tried to review it.
  REVIEW_OWN_LISTING: 'REVIEW_OWN_LISTING',
  // SEC-148. A moved business named a successor listing the caller neither
  // owns nor co-manages, or one that does not exist (one answer for both).
  MOVED_TO_LISTING_NOT_YOURS: 'MOVED_TO_LISTING_NOT_YOURS',
  // SEC-148. The caller's own successor listing is not live and public yet.
  MOVED_TO_LISTING_NOT_LIVE: 'MOVED_TO_LISTING_NOT_LIVE',
} as const;
