// DO NOT RUN: authored for review. The maintainer runs it once after the
// homepage image copies (`LandingImageSyncService`) are deployed.
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import {
  describeLandingBackfillError,
  formatLandingBackfillSummary,
  parseLandingBackfillArguments,
} from './landing-image-backfill';
import { LandingImageSyncService } from './landing-image-sync.service';

/**
 * Gives every homepage slot that is already live its own homepage-landing
 * image, so the public landing response never names a member's private
 * storage key: an active member slot with no staff photo gets a copy of the
 * member's avatar, and an active community, gathering or story slot a copy
 * of its cover. The same pass runs every 10 minutes in
 * `LandingImageSyncService`; this runs it now, under the same advisory lock.
 *
 * USAGE (from queerpulse-backend/)
 *   Dry run (copies nothing, writes nothing, prints the plan's counts):
 *     npx ts-node -r tsconfig-paths/register src/landing/landing-image-backfill-cli.ts
 *   Copy and write:
 *     npx ts-node -r tsconfig-paths/register src/landing/landing-image-backfill-cli.ts --apply
 *   Production (compiled dist/), same flags:
 *     node dist/landing/landing-image-backfill-cli.js
 *     node dist/landing/landing-image-backfill-cli.js --apply
 *   (A `--` before the flags, as npm wants it, is accepted too.)
 *
 * WHAT IT DOES, per slot (ordered by id, 200 slots a page)
 *   - Member slot with a staff upload: left alone.
 *   - Active member slot with no copy, or a copy of an avatar the member has
 *     since changed: copies the current avatar under `homepage-landing/`
 *     and records the avatar value it was made from. An external avatar (a
 *     Google photo) is recorded with no copy; the homepage shows that URL.
 *   - Active community, gathering or story slot whose cover is new or
 *     changed: copies the cover the same way.
 *   - A slot whose member or target no longer has the image, and an
 *     inactive slot holding a stale copy: the copy is cleared.
 *   - Each write is guarded on the copy the row held when read; a replaced
 *     copy is deleted after its write.
 *
 * RESUMING. Every step converges on a re-run:
 *   - after a copy, before the write: the copy is unreferenced and the
 *     orphan sweep reclaims it; the re-run copies again;
 *   - a slot edited during the run: its guarded write misses, the unused
 *     copy is deleted, and the next pass looks at the slot again.
 *
 * Output prints counts alone, with no key and no user id. `process.exitCode`
 * is 1 when anything failed or another process held the lock.
 */
async function main(): Promise<void> {
  const parsed = parseLandingBackfillArguments(process.argv.slice(2));
  if (parsed.options === null) {
    console.error(parsed.errorMessage);
    process.exitCode = 1;
    return;
  }
  const options = parsed.options;
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const summary = await app
      .get(LandingImageSyncService)
      .runPassUnderLock(options);
    if (summary === null) {
      console.error(
        'Backfill not run: the homepage image sync holds the lock. Try again in a minute.',
      );
      process.exitCode = 1;
      return;
    }
    for (const line of formatLandingBackfillSummary(options.apply, summary)) {
      console.log(line);
    }
    if (summary.failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    await app.close();
  }
}

void main().catch((error) => {
  // The class only: a driver message can quote a key.
  console.error(`Backfill stopped: ${describeLandingBackfillError(error)}`);
  process.exitCode = 1;
});
