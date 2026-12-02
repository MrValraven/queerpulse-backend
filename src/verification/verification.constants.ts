/**
 * Machine codes for the staff-side verification refusals (SEC-141). Every
 * VALUE is a frozen contract with the frontend classifier, which maps each one
 * to its own copy line. Branch on the code and never on the message text.
 */
export const VERIFICATION_ERROR_CODE = {
  /**
   * 403. The acting moderator or admin is the member the decision is about:
   * a manual override of their own level, or a decision on their own request.
   * In a bulk decision the request lands in `failed` with this code and the
   * rest of the batch goes ahead.
   */
  VERIFICATION_SELF_REVIEW: 'VERIFICATION_SELF_REVIEW',
  /**
   * 403. The member holds the Admin role and the acting staff member does not,
   * so a moderator can neither raise nor lower an admin's level, nor decide an
   * admin's request. Same per-item `failed` entry in a bulk decision.
   */
  VERIFICATION_TARGET_OUTRANKS_ACTOR: 'VERIFICATION_TARGET_OUTRANKS_ACTOR',
} as const;

export type VerificationErrorCode =
  (typeof VERIFICATION_ERROR_CODE)[keyof typeof VERIFICATION_ERROR_CODE];

/** Staff-facing fallback sentence for {@link VERIFICATION_ERROR_CODE.VERIFICATION_SELF_REVIEW}. */
export const VERIFICATION_SELF_REVIEW_MESSAGE =
  'You cannot decide your own verification. Ask another moderator or admin to review it.';

/** Staff-facing fallback sentence for {@link VERIFICATION_ERROR_CODE.VERIFICATION_TARGET_OUTRANKS_ACTOR}. */
export const VERIFICATION_TARGET_OUTRANKS_ACTOR_MESSAGE =
  "Only an admin can change an admin's verification. Ask an admin to review it.";
