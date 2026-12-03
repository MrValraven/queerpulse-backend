import { PublicCopySurface } from '../public-copies/entities/public-copy.entity';
import type { PublicCopiesService } from '../public-copies/public-copies.service';

/** Anything that runs a parameterised SQL read: a `DataSource` or a manager. */
export interface PublicProfileCopyQueryable {
  query: (sql: string, params: unknown[]) => Promise<unknown>;
}

/**
 * Which of a member's opt-in public profile copies to drop:
 * - `avatar`: the avatar copy alone ("Show your photo" turned off; the work
 *   images carry no photo toggle and keep serving);
 * - `all`: the avatar and every work image copy (the page stopped being
 *   published: opt-in off, or `visibility` left `open`).
 */
export type PublicProfileCopyScope = 'avatar' | 'all';

/**
 * Post-commit hygiene for the opt-in public profile's public copies
 * (`PublicCopySurface.ProfileAvatar`, `PublicCopySurface.ProfileWork`).
 *
 * `GET /files/*` already stops serving a copy the moment its page stops
 * qualifying (`profile.eligibility.ts`), so this only frees the objects before
 * the nightly prune. The work copies are found through the registry itself
 * (`public_copies.target_ref`), which also catches a copy whose work item was
 * deleted since.
 *
 * Throws on a failed read or delete: every caller runs it after its own write
 * committed, inside a `try` that reports the failure and never fails the
 * write.
 */
export async function discardPublicProfileCopies(
  publicCopies: Pick<PublicCopiesService, 'discard'>,
  queryable: PublicProfileCopyQueryable,
  userId: string,
  scope: PublicProfileCopyScope,
): Promise<void> {
  await publicCopies.discard({
    surface: PublicCopySurface.ProfileAvatar,
    userId,
  });
  if (scope === 'avatar') {
    return;
  }
  const workCopyRows = (await queryable.query(
    `SELECT "target_ref" FROM "public_copies"
      WHERE "user_id" = $1 AND "surface" = $2`,
    [userId, PublicCopySurface.ProfileWork],
  )) as { target_ref: string | null }[];
  for (const workCopyRow of workCopyRows) {
    await publicCopies.discard({
      surface: PublicCopySurface.ProfileWork,
      userId,
      targetRef: workCopyRow.target_ref ?? undefined,
    });
  }
}
