import { EntityManager } from 'typeorm';
import { ModAuditLog } from '../moderation/entities/mod-audit-log.entity';
import { LandingCopy, LandingSection } from './entities/landing-feature.entity';

/**
 * `mod_audit_logs.action` values the admin landing editor writes, one row per
 * change to the public homepage, so every change names the staff member who
 * made it (ENG-714).
 */
export const LANDING_AUDIT_ACTIONS = {
  featureCreated: 'landing_feature_created',
  featureUpdated: 'landing_feature_updated',
  featuresReordered: 'landing_features_reordered',
  featureDeleted: 'landing_feature_deleted',
} as const;

export type LandingAuditAction =
  (typeof LANDING_AUDIT_ACTIONS)[keyof typeof LANDING_AUDIT_ACTIONS];

export interface LandingAuditEntry {
  actorId: string;
  action: LandingAuditAction;
  section: LandingSection;
  /** The slot the change touched; absent for a section reorder. */
  featureId?: string;
  /** The featured member, community, changemaker, event or story id. */
  targetId?: string;
  /** Field NAMES an update changed (`copy.quote`, `active`), never values. */
  changedFields?: string[];
  /** The section's slot ids in their new order, for a reorder. */
  orderedIds?: string[];
}

/**
 * The names of the fields an update changed: each copy key whose value
 * differs, as `copy.<key>`, plus `active`. Only names leave this function,
 * so a member quote or a photo key never reaches the audit trail.
 */
export function landingChangedFieldNames(
  previous: { copy: LandingCopy; active: boolean },
  next: { copy: LandingCopy; active: boolean },
): string[] {
  const previousCopy = previous.copy as Record<string, unknown>;
  const nextCopy = next.copy as Record<string, unknown>;
  const copyKeys = [
    ...new Set([...Object.keys(previousCopy), ...Object.keys(nextCopy)]),
  ].sort();
  const changedFields = copyKeys
    .filter(
      (key) =>
        JSON.stringify(previousCopy[key]) !== JSON.stringify(nextCopy[key]),
    )
    .map((key) => `copy.${key}`);
  if (previous.active !== next.active) {
    changedFields.push('active');
  }
  return changedFields;
}

/**
 * Writes one landing change into `mod_audit_logs` through the caller's
 * transaction, so the row commits or rolls back with the change it records.
 * A member slot names the featured member as the target, so the admin member
 * drawer lists homepage changes about them. The note holds ids and field
 * names only.
 */
export async function writeLandingAuditRow(
  manager: EntityManager,
  entry: LandingAuditEntry,
): Promise<void> {
  const noteParts = [`section=${entry.section}`];
  if (entry.featureId) noteParts.push(`feature=${entry.featureId}`);
  if (entry.targetId) noteParts.push(`target=${entry.targetId}`);
  if (entry.changedFields) {
    noteParts.push(
      `changed=${entry.changedFields.length ? entry.changedFields.join(',') : 'none'}`,
    );
  }
  if (entry.orderedIds) noteParts.push(`order=${entry.orderedIds.join(',')}`);

  const isMemberSlot =
    entry.section === LandingSection.Member && entry.targetId !== undefined;
  await manager.insert(ModAuditLog, {
    reportId: null,
    actorId: entry.actorId,
    action: entry.action,
    targetUserId: isMemberSlot ? (entry.targetId ?? null) : null,
    targetName: null,
    reasonCode: null,
    note: noteParts.join(' '),
    duration: null,
  });
}
