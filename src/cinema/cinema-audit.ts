import type { EntityManager } from 'typeorm';
import type { ModAuditService } from '../moderation/mod-audit.service';
import type { CinemaAuditAction } from './cinema.constants';

export interface CinemaAuditInput {
  actorId: string;
  action: CinemaAuditAction;
  subjectId: string;
  /** Short staff-readable detail. Never identity tags, screener URLs or
   *  submission notes: the audit note is shown to staff and kept for good. */
  detail?: string;
  reasonCode?: string;
  reportId?: string | null;
  targetUserId?: string | null;
}

/**
 * Writes one `mod_audit_logs` row for a Cinema staff action inside the
 * caller's transaction (`manager`), so the row commits or rolls back with the
 * change it records. `mod_audit_logs` has no metadata column, so the subject
 * id and the optional detail share the `note` column.
 */
export function writeCinemaAudit(
  modAudit: ModAuditService,
  manager: EntityManager,
  input: CinemaAuditInput,
): Promise<string> {
  const note = input.detail
    ? `${input.subjectId}: ${input.detail}`
    : input.subjectId;
  return modAudit.writeAuditLog(
    input.reportId ?? null,
    input.actorId,
    input.action,
    input.reasonCode,
    note,
    undefined,
    manager,
    input.targetUserId ?? null,
  );
}
