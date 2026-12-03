import type { PublicCopySurface } from '../entities/public-copy.entity';

/**
 * One surface's list of targets that are public today, for the backfill CLI.
 * `candidatesSql` takes no parameters and selects, per target, the columns
 * of `PublicCopyCandidateRow` (quoted camelCase aliases) for every target
 * whose public gate passes and whose image column is set. It must agree with
 * the surface's eligibility fragment: a target it lists has to be served
 * once copied.
 */
export interface PublicCopyCandidateSource {
  surface: PublicCopySurface;
  candidatesSql: string;
}

/** One row a `candidatesSql` returns. */
export interface PublicCopyCandidateRow {
  userId: string | null;
  communityId: string | null;
  subprofileId: string | null;
  targetRef: string | null;
  /** The raw image column value, as `public_copies.source_key` stores it. */
  sourceValue: string;
}
