// DO NOT RUN: authored for review. The maintainer runs it after migration
// 1841900000000-AddPublicCopies has been applied.
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { AppModule } from '../app.module';
import type {
  PublicCopyCandidateRow,
  PublicCopyCandidateSource,
} from './eligibility/public-copy-candidate-source';
import {
  describeBackfillError,
  formatBackfillSummary,
  parseBackfillArguments,
  runPublicCopiesBackfill,
  type PublicCopiesBackfillPorts,
} from './public-copies-backfill';
import { PublicCopiesService } from './public-copies.service';
import { PUBLIC_COPY_CANDIDATE_SOURCES } from './public-copy-eligibility';

/**
 * Members-only images: makes the public copies of every image a public
 * surface shows today, so the first signed-out visitor after the files route
 * turns members-only does not wait for a lazy copy, and prunes the copies no
 * surface admits any more.
 *
 * USAGE (from queerpulse-backend/)
 *   1. Dry run (writes nothing): counts, per surface, the public targets, the
 *      ones already holding a current copy, the external and unusable values,
 *      and the copies still to make; and the rows no surface admits.
 *        pnpm run storage:public-copies
 *   2. Make the copies:
 *        pnpm run storage:public-copies --apply
 *   3. Optionally delete the rows no surface admits (the nightly prune does
 *      the same):
 *        pnpm run storage:public-copies --prune
 *   Production (compiled dist/): `pnpm run storage:public-copies:prod`, same
 *   flags. `--apply --prune` together prunes first, then copies. A `--`
 *   before the flags, as npm wants it, is accepted too.
 *
 * RESUMING. Every step converges on a re-run: a target that already holds a
 * copy of its current value is skipped; a copy whose row write failed is
 * deleted at once (the orphan sweep reclaims it when that delete fails too).
 *
 * Output prints counts only, with no key and no id. `process.exitCode` is 1
 * when any copy failed.
 */
function createPorts(
  dataSource: DataSource,
  publicCopies: PublicCopiesService,
): PublicCopiesBackfillPorts {
  return {
    log: (line) => console.log(line),
    warn: (line) => console.warn(line),
    async listCandidates(source: PublicCopyCandidateSource) {
      const rows: PublicCopyCandidateRow[] = await dataSource.query(
        source.candidatesSql,
      );
      return rows;
    },
    findCopy: (target) => publicCopies.findCopy(target),
    refresh: (target, sourceValue) => publicCopies.refresh(target, sourceValue),
    countIneligible: () => publicCopies.countIneligibleCopies(),
    deleteIneligible: () => publicCopies.deleteIneligibleCopies(),
  };
}

async function main(): Promise<void> {
  const parsedArguments = parseBackfillArguments(process.argv.slice(2));
  if (parsedArguments.options === null) {
    console.error(parsedArguments.errorMessage);
    process.exitCode = 1;
    return;
  }
  const options = parsedArguments.options;
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const ports = createPorts(
      app.get(DataSource),
      app.get(PublicCopiesService),
    );
    const summary = await runPublicCopiesBackfill(
      ports,
      PUBLIC_COPY_CANDIDATE_SOURCES,
      options,
    );
    for (const line of formatBackfillSummary(options, summary)) {
      console.log(line);
    }
    if (summary.failureCount > 0) {
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

void main().catch((error) => {
  // The class and code only: a driver message can quote a key.
  console.error(
    `Public copies backfill stopped: ${describeBackfillError(error)}`,
  );
  process.exitCode = 1;
});
