import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { reportBackgroundError } from '../common/report-background-error';
import type { MemberPhotoFraming } from '../profiles/member-photo-framing';
import { LandingCopy, LandingSection } from './entities/landing-feature.entity';
import {
  LandingImageBackfillOptions,
  LandingImageBackfillPorts,
  LandingImageBackfillSummary,
  LandingImageSlotRow,
  runLandingImageBackfill,
} from './landing-image-backfill';
import { LandingMemberPhotoService } from './landing-member-photo.service';

/**
 * Postgres advisory-lock key for the homepage image sync. Advisory locks
 * share ONE global namespace, so this differs from every other key in
 * `src/` (the 793_640_00x_xxx job keys, the public copies prune
 * 793_640_012_000 and the migration lock 481_205_733_107_400). The backfill
 * CLI takes the same lock, so a manual run and the cron never work the same
 * rows at once.
 */
export const LANDING_IMAGE_SYNC_LOCK_KEY = 793_640_013_000;

/**
 * One page of homepage slots with each target's live image value: the
 * member's `avatar_url` and `photo_framing`, the community or gathering
 * `cover_image_url`, the story `hero_image_key`. A slot whose target row is
 * gone is left out (the slot shows nothing, and its delete removes its
 * copy). Changemaker slots carry no image and are left out. `$1` is the last
 * id of the previous page or null, `$2` the page size.
 */
export const LANDING_IMAGE_SLOT_ROWS_SQL = `SELECT lf."id"::text AS "id",
       lf."section" AS "section",
       lf."active" AS "active",
       lf."copy" AS "copy",
       CASE lf."section"
         WHEN 'member' THEN p."avatar_url"
         WHEN 'community' THEN c."cover_image_url"
         WHEN 'gathering' THEN e."cover_image_url"
         WHEN 'story' THEN NULLIF(a."hero_image_key", '')
       END AS "sourceValue",
       p."photo_framing" AS "profileFraming"
  FROM "landing_feature" lf
  LEFT JOIN "profiles" p
    ON lf."section" = 'member' AND p."user_id" = lf."target_id"
  LEFT JOIN "communities" c
    ON lf."section" = 'community' AND c."id" = lf."target_id"
  LEFT JOIN "events" e
    ON lf."section" = 'gathering' AND e."id" = lf."target_id"
  LEFT JOIN "magazine_article" a
    ON lf."section" = 'story' AND a."id" = lf."target_id"
 WHERE (p."user_id" IS NOT NULL OR c."id" IS NOT NULL
        OR e."id" IS NOT NULL OR a."id" IS NOT NULL)
   AND ($1::uuid IS NULL OR lf."id" > $1::uuid)
 ORDER BY lf."id"
 LIMIT $2`;

/**
 * Writes a slot's copy while the row still holds the copy the pass read
 * (`jsonb` equality ignores key order). Waits on a staff save's row lock and
 * then re-checks, so a save in between makes it miss. `updated_at` is left
 * alone: this is no editor change.
 */
export const LANDING_IMAGE_SLOT_WRITE_SQL = `WITH "changed" AS (
  UPDATE "landing_feature" SET "copy" = $2::jsonb
   WHERE "id" = $1::uuid AND "copy" = $3::jsonb
  RETURNING "id"
)
SELECT "id"::text AS "id" FROM "changed"`;

interface LandingImageSlotQueryRow {
  id: string;
  section: LandingSection;
  active: boolean;
  copy: LandingCopy;
  sourceValue: string | null;
  profileFraming: MemberPhotoFraming | null;
}

/**
 * Homepage: keeps every slot's own homepage-landing image in line with its
 * target, every 10 minutes (see `runLandingImageBackfill`): a member who
 * changes or removes their avatar, or a community, gathering or story whose
 * cover changes, gets a fresh copy or none, and the old copy is deleted.
 * Staff uploads are never touched.
 *
 * `@Cron` fires in every replica, so a pass is held to one by a
 * session-level `pg_try_advisory_lock` on a dedicated `QueryRunner` (the
 * `StudioMilestoneSweepService` pattern). Every failure is logged and the
 * scheduler sees none of them.
 */
@Injectable()
export class LandingImageSyncService {
  private readonly logger = new Logger(LandingImageSyncService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly memberPhotos: LandingMemberPhotoService,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async syncLandingImages(): Promise<void> {
    try {
      const summary = await this.runPassUnderLock({ apply: true });
      if (
        summary &&
        (summary.failed > 0 || summary.toCopy + summary.toClear > 0)
      ) {
        this.logger.log(
          `Homepage image sync: ${summary.copied} copied, ${summary.recordedWithoutCopy} recorded with no copy, ${summary.cleared} cleared, ${summary.raced} skipped after an edit, ${summary.failed} failed`,
        );
      }
    } catch (error) {
      reportBackgroundError(this.logger, 'landing-image-sync', error, {
        logErrorClassOnly: true,
      });
    }
  }

  /**
   * One pass under the advisory lock. Answers null, having done nothing,
   * when another process holds the lock. The backfill CLI calls it too.
   */
  async runPassUnderLock(
    options: LandingImageBackfillOptions,
  ): Promise<LandingImageBackfillSummary | null> {
    const lockRunner = this.dataSource.createQueryRunner();
    let hasLock = false;
    try {
      await lockRunner.connect();
      const lockRows = (await lockRunner.query(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [LANDING_IMAGE_SYNC_LOCK_KEY],
      )) as { locked: boolean }[];
      if (lockRows[0]?.locked !== true) {
        this.logger.debug(
          'Homepage image sync skipped: another process holds the lock',
        );
        return null;
      }
      hasLock = true;
      return await runLandingImageBackfill(this.ports(), options);
    } finally {
      try {
        if (hasLock) {
          await lockRunner.query('SELECT pg_advisory_unlock($1)', [
            LANDING_IMAGE_SYNC_LOCK_KEY,
          ]);
        }
      } catch (error) {
        this.logger.warn(
          `Homepage image sync unlock failed: ${error instanceof Error ? error.name : 'unknown error'}`,
        );
      } finally {
        await lockRunner.release().catch((error: unknown) => {
          this.logger.warn(
            `Homepage image sync connection release failed: ${error instanceof Error ? error.name : 'unknown error'}`,
          );
        });
      }
    }
  }

  private ports(): LandingImageBackfillPorts {
    return {
      log: (line) => this.logger.warn(line),
      listSlotRows: async (afterId, limit) => {
        const rows: LandingImageSlotQueryRow[] = await this.dataSource.query(
          LANDING_IMAGE_SLOT_ROWS_SQL,
          [afterId, limit],
        );
        return rows.map((row): LandingImageSlotRow => ({
          id: row.id,
          section: row.section,
          active: row.active,
          copy: row.copy,
          sourceValue: row.sourceValue,
          profileFraming: row.profileFraming,
        }));
      },
      copyImage: (section, sourceValue) =>
        section === LandingSection.Member
          ? this.memberPhotos.copyAvatar(sourceValue)
          : this.memberPhotos.copySlotImage(sourceValue),
      writeSlotCopy: async (featureId, expectedCopy, nextCopy) => {
        const changedRows: { id: string }[] = await this.dataSource.query(
          LANDING_IMAGE_SLOT_WRITE_SQL,
          [featureId, JSON.stringify(nextCopy), JSON.stringify(expectedCopy)],
        );
        return changedRows.length > 0;
      },
      discardUnusedCopy: (key) => this.memberPhotos.discardUnusedCopy(key),
      deleteReplacedCopy: (key) => this.memberPhotos.deleteLandingCopy(key),
    };
  }
}
