import type { EntityManager } from 'typeorm';
import type { CinemaTakedownReason } from './cinema.constants';
import type { CinemaTitle } from './entities/cinema-title.entity';

export type CinemaRemovalOutcome = 'stamped' | 'reason_changed' | 'unchanged';

export interface CinemaRemovalInput {
  reasonCode: CinemaTakedownReason;
  note: string | null;
  removedById: string | null;
  now?: Date;
}

/**
 * The one place a Cinema title gets its take down stamp. Run it inside the
 * transaction that holds the title's row lock.
 *
 * - A live title gets `removed_at`, `removed_reason_code`, `removed_note` and
 *   `removed_by_id`; `published_at` stays, so a restore brings the title back
 *   exactly as it was (`stamped`).
 * - A title already down for another reason, when the filmmaker now withdraws
 *   it: only the reason changes to `filmmaker_withdrawn`, so staff can no
 *   longer restore it, and the earlier `removed_at` stays
 *   (`reason_changed`).
 * - Any other title already down is left as it is (`unchanged`).
 */
export async function stampTitleRemovedWithin(
  manager: EntityManager,
  title: CinemaTitle,
  input: CinemaRemovalInput,
): Promise<CinemaRemovalOutcome> {
  if (title.removedAt === null) {
    title.removedAt = input.now ?? new Date();
    title.removedReasonCode = input.reasonCode;
    title.removedNote = input.note;
    title.removedById = input.removedById;
    await manager.save(title);
    return 'stamped';
  }
  if (
    input.reasonCode === 'filmmaker_withdrawn' &&
    title.removedReasonCode !== 'filmmaker_withdrawn'
  ) {
    title.removedReasonCode = 'filmmaker_withdrawn';
    await manager.save(title);
    return 'reason_changed';
  }
  return 'unchanged';
}
