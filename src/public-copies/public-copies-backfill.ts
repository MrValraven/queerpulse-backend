import type { PublicCopySurface } from './entities/public-copy.entity';
import type {
  PublicCopyCandidateRow,
  PublicCopyCandidateSource,
} from './eligibility/public-copy-candidate-source';
import type {
  PublicCopyTarget,
  StoredPublicCopy,
} from './public-copies.service';
import { decidePublicCopy } from './public-copy-source';

/**
 * Members-only images: the pure core of the public copies backfill CLI
 * (`public-copies-backfill-cli.ts`). Everything that touches the database
 * or the bucket goes through `PublicCopiesBackfillPorts`, so the spec drives
 * it with fakes.
 */

/** What one run does. Both false is the dry run. */
export interface PublicCopiesBackfillOptions {
  /** Make a copy for every public target that holds none or a stale one. */
  shouldApply: boolean;
  /** Delete every row the eligibility SQL no longer admits, with its object. */
  shouldPrune: boolean;
}

export type ParsedBackfillArguments =
  | { options: PublicCopiesBackfillOptions; errorMessage: null }
  | { options: null; errorMessage: string };

const USAGE =
  'Usage: public-copies-backfill-cli [--apply] [--prune] (no flag is a dry run)';

/** Reads the CLI flags. A bare `--` (as npm passes it) is ignored; any other
 *  value is refused with the usage line. */
export function parseBackfillArguments(
  argumentList: readonly string[],
): ParsedBackfillArguments {
  const options: PublicCopiesBackfillOptions = {
    shouldApply: false,
    shouldPrune: false,
  };
  for (const argument of argumentList) {
    if (argument === '--') {
      continue;
    }
    if (argument === '--apply') {
      options.shouldApply = true;
      continue;
    }
    if (argument === '--prune') {
      options.shouldPrune = true;
      continue;
    }
    return {
      options: null,
      errorMessage: `Unknown argument "${argument}". ${USAGE}`,
    };
  }
  return { options, errorMessage: null };
}

/** The target a candidate row stands for; null columns are left out. */
export function candidateTarget(
  surface: PublicCopySurface,
  row: PublicCopyCandidateRow,
): PublicCopyTarget {
  const target: PublicCopyTarget = { surface };
  if (row.userId) target.userId = row.userId;
  if (row.communityId) target.communityId = row.communityId;
  if (row.subprofileId) target.subprofileId = row.subprofileId;
  if (row.targetRef) target.targetRef = row.targetRef;
  return target;
}

export interface PublicCopiesBackfillPorts {
  log(line: string): void;
  warn(line: string): void;
  listCandidates(
    source: PublicCopyCandidateSource,
  ): Promise<PublicCopyCandidateRow[]>;
  findCopy(target: PublicCopyTarget): Promise<StoredPublicCopy | null>;
  /** Makes the copy; throws when the copy or the write fails. */
  refresh(target: PublicCopyTarget, sourceValue: string): Promise<unknown>;
  countIneligible(): Promise<number>;
  deleteIneligible(): Promise<number>;
}

/** Counts for one surface. */
export interface SurfaceBackfillCounts {
  surface: PublicCopySurface;
  /** Public targets with an image column set. */
  candidateCount: number;
  /** Already hold a copy of the current value. */
  currentCount: number;
  /** Show an allowed external URL as it is; no copy needed. */
  externalCount: number;
  /** Hold a value no copy can be made of (shown as nothing). */
  unusableCount: number;
  /** Hold no copy, or a copy of an older value. */
  toCopyCount: number;
  /** Copies made (apply only). */
  copiedCount: number;
  /** Copies that failed (apply only). */
  failedCount: number;
}

export interface PublicCopiesBackfillSummary {
  surfaces: SurfaceBackfillCounts[];
  /** Rows the eligibility SQL no longer admits, before any prune. */
  ineligibleCount: number;
  /** Rows the prune deleted. */
  prunedCount: number;
  failureCount: number;
}

/** The error class only: a driver message can quote a key. */
export function describeBackfillError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string'
      ? `${error.constructor.name} (${code})`
      : error.constructor.name;
  }
  return typeof error;
}

/**
 * One run: counts the rows no surface admits any more (and deletes them
 * with `shouldPrune`), then walks every candidate source, classifying each
 * target and, with `shouldApply`, copying the ones that hold no copy or a
 * stale one. One failed target is counted and the run goes on.
 */
export async function runPublicCopiesBackfill(
  ports: PublicCopiesBackfillPorts,
  sources: readonly PublicCopyCandidateSource[],
  options: PublicCopiesBackfillOptions,
): Promise<PublicCopiesBackfillSummary> {
  const summary: PublicCopiesBackfillSummary = {
    surfaces: [],
    ineligibleCount: await ports.countIneligible(),
    prunedCount: 0,
    failureCount: 0,
  };
  if (options.shouldPrune && summary.ineligibleCount > 0) {
    summary.prunedCount = await ports.deleteIneligible();
  }
  for (const source of sources) {
    const counts: SurfaceBackfillCounts = {
      surface: source.surface,
      candidateCount: 0,
      currentCount: 0,
      externalCount: 0,
      unusableCount: 0,
      toCopyCount: 0,
      copiedCount: 0,
      failedCount: 0,
    };
    const rows = await ports.listCandidates(source);
    for (const row of rows) {
      counts.candidateCount += 1;
      const target = candidateTarget(source.surface, row);
      const decision = decidePublicCopy(
        row.sourceValue,
        await ports.findCopy(target),
      );
      if (decision === 'current') {
        counts.currentCount += 1;
        continue;
      }
      if (decision === 'external') {
        counts.externalCount += 1;
        continue;
      }
      if (decision === 'unusable') {
        counts.unusableCount += 1;
        continue;
      }
      counts.toCopyCount += 1;
      if (!options.shouldApply) {
        continue;
      }
      try {
        await ports.refresh(target, row.sourceValue);
        counts.copiedCount += 1;
      } catch (error) {
        counts.failedCount += 1;
        summary.failureCount += 1;
        ports.warn(
          `${source.surface}: one copy failed: ${describeBackfillError(error)}`,
        );
      }
    }
    summary.surfaces.push(counts);
  }
  return summary;
}

/** The lines the CLI prints. Counts only, with no key and no id. */
export function formatBackfillSummary(
  options: PublicCopiesBackfillOptions,
  summary: PublicCopiesBackfillSummary,
): string[] {
  const modeLabel =
    [options.shouldApply ? 'apply' : null, options.shouldPrune ? 'prune' : null]
      .filter((label): label is string => label !== null)
      .join(' + ') || 'dry run';
  const lines = [`Public copies backfill (${modeLabel})`];
  lines.push(
    options.shouldPrune
      ? `Rows no surface admits: ${summary.ineligibleCount}, deleted: ${summary.prunedCount}`
      : `Rows no surface admits: ${summary.ineligibleCount} (run with --prune to delete them)`,
  );
  for (const counts of summary.surfaces) {
    const applied = options.shouldApply
      ? `, copied ${counts.copiedCount}, failed ${counts.failedCount}`
      : '';
    lines.push(
      `${counts.surface}: ${counts.candidateCount} public, ${counts.currentCount} current, ${counts.externalCount} external, ${counts.unusableCount} unusable, ${counts.toCopyCount} to copy${applied}`,
    );
  }
  if (!options.shouldApply) {
    lines.push('Nothing was copied. Run with --apply to make the copies.');
  }
  return lines;
}
