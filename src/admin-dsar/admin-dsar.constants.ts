import { DsarStatus } from '../account/entities/dsar-request.entity';

/**
 * Machine codes for admin DSAR refusals. Every VALUE is a frozen contract
 * with the frontend, which maps each code to its own copy line.
 */
export const ADMIN_DSAR_ERROR_CODE = {
  NOT_FOUND: 'DSAR_REQUEST_NOT_FOUND',
  // The row moved since the operator read it (`expectedStatus` no longer
  // matches), or the requested move is not one the current status allows.
  STATUS_CHANGED: 'DSAR_STATUS_CHANGED',
  // A move to `resolved` or `rejected` without an outcome note.
  OUTCOME_NOTE_REQUIRED: 'DSAR_OUTCOME_NOTE_REQUIRED',
} as const;

/**
 * `mod_audit_logs.action` values the DSAR queue writes, one per status move,
 * so every move names the operator who made it (ENG-712).
 */
export const ADMIN_DSAR_AUDIT_ACTIONS = {
  movedToInReview: 'dsar_moved_to_in_review',
  resolved: 'dsar_resolved',
  rejected: 'dsar_rejected',
} as const;

/** The audit action for a move INTO `status`. */
export function dsarAuditActionFor(
  status: DsarStatus.InReview | DsarStatus.Resolved | DsarStatus.Rejected,
): string {
  if (status === DsarStatus.InReview) {
    return ADMIN_DSAR_AUDIT_ACTIONS.movedToInReview;
  }
  return status === DsarStatus.Resolved
    ? ADMIN_DSAR_AUDIT_ACTIONS.resolved
    : ADMIN_DSAR_AUDIT_ACTIONS.rejected;
}
