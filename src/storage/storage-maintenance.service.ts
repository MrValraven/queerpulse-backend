import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { reportBackgroundError } from '../common/report-background-error';
import { MediaReferenceResolver } from '../media-references/media-reference.resolver';
import { Message } from '../messaging/entities/message.entity';
import { toBareKey } from './bare-key';
import { MemberStorageKeysService } from './member-storage-keys.service';
import {
  isHomepageLandingScopedKey,
  isMemberAvatarKey,
  isPublicCopyKey,
  isStudioAudioKey,
  isStudioKeptAudioKey,
  isStudioLandingScopedKey,
  isStudioSceneScopedKey,
} from './storage-key';
import { StorageService, StoredObject } from './storage.service';

// How many keys are checked for references per resolver call. The resolver's
// array sources run a `LIKE ANY(%key%)` per candidate, so an unbounded batch
// would build a pathological query; 200 keeps each pass cheap and the whole
// sweep incremental.
const REFERENCE_RESOLVE_BATCH_SIZE = 200;

/**
 * What `StorageMaintenanceService.areUnreferenced` answers for a set of keys.
 * - `isDegraded: true`: a reference source could not be read, so nothing can
 *   be proven unreferenced. `unreferencedKeys` is then EMPTY, and the caller
 *   must delete nothing (the same rule the orphan sweep follows).
 * - `isDegraded: false`: `unreferencedKeys` holds the bare form of every
 *   asked key that nothing references (no image column the resolver reads,
 *   no message attachment, Studio track, scene cover, Studio landing photo,
 *   homepage landing photo or slot image, or public copy row). A key absent
 *   from it is still referenced.
 */
export interface UnreferencedKeysResult {
  isDegraded: boolean;
  unreferencedKeys: ReadonlySet<string>;
}

// Read `process.env` at module load so `@Cron` gets a concrete schedule. An
// operator can override the cadence without a code change; the default is a
// quiet off-peak hour.
const ORPHAN_SWEEP_CRON =
  process.env.STORAGE_ORPHAN_SWEEP_CRON || CronExpression.EVERY_DAY_AT_4AM;

/**
 * Scheduled reclamation of orphaned storage objects (security review M10).
 *
 * A presigned PUT writes an object that no DB row references until (if ever) a
 * domain column is saved. Abandoned uploads (got the URL, never persisted a
 * draft) and replaced media (a new avatar leaves the old object behind) both
 * accumulate forever otherwise — Railway Buckets have no lifecycle rules, so the
 * sweep lives here.
 *
 * Safety is the whole design:
 *  - GRACE WINDOW: an object modified within the grace window is never touched,
 *    so a just-presigned-not-yet-persisted upload is safe.
 *  - REFERENCE CHECK: every candidate is run through `MediaReferenceResolver`
 *    (which answers "is this key referenced by any image column?") AND a
 *    `Message.attachment` lookup — message-image keys have NO resolver source,
 *    so without that second check a referenced DM image would be swept;
 *    and, for Studio audio, a `studio_tracks.audio_key` lookup (Studio v1)
 *    joined with `studio_kept_tracks.source_audio_key` (a copy pending retry);
 *    a kept copy (`studio-kept-audio/`) is checked against
 *    `studio_kept_tracks.audio_key` the same way (contract 4.7).
 *  - DEGRADED GUARD: if the resolver reports `degraded` (a source query threw),
 *    the batch is skipped entirely — an incomplete reference set is never
 *    treated as a green light to delete.
 *  - OFF + DRY-RUN BY DEFAULT: the job does nothing unless
 *    `STORAGE_ORPHAN_SWEEP_ENABLED=true`, and even then only LOGS candidates
 *    unless `STORAGE_ORPHAN_SWEEP_DRY_RUN=false`. Turning on real deletion is a
 *    deliberate ops decision.
 *  - DELETE CAP: at most `maxDeletesPerRun` objects go per tick, bounding the
 *    blast radius of any mistake; the next tick continues.
 *
 * Single-instance today (the app runs one scheduler). Idempotent: an overlapping
 * or repeated run simply re-evaluates whatever objects remain.
 */
@Injectable()
export class StorageMaintenanceService {
  private readonly logger = new Logger(StorageMaintenanceService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly storage: StorageService,
    private readonly mediaReferenceResolver: MediaReferenceResolver,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    private readonly dataSource: DataSource,
    private readonly memberStorageKeys: MemberStorageKeysService,
  ) {}

  private get isEnabled(): boolean {
    return this.config.get<string>('STORAGE_ORPHAN_SWEEP_ENABLED') === 'true';
  }

  // Defaults to true: even with the job enabled, real deletion must be opted
  // into explicitly. Any value other than the literal `'false'` stays dry.
  private get isDryRun(): boolean {
    return this.config.get<string>('STORAGE_ORPHAN_SWEEP_DRY_RUN') !== 'false';
  }

  private get graceMilliseconds(): number {
    const hours = Number(
      this.config.get<string>('STORAGE_ORPHAN_SWEEP_GRACE_HOURS'),
    );
    const safeHours = Number.isFinite(hours) && hours > 0 ? hours : 48;
    return safeHours * 60 * 60 * 1000;
  }

  private get maxDeletesPerRun(): number {
    const value = Number(
      this.config.get<string>('STORAGE_ORPHAN_SWEEP_MAX_DELETES'),
    );
    return Number.isFinite(value) && value > 0 ? value : 1000;
  }

  @Cron(ORPHAN_SWEEP_CRON)
  async sweepOrphanedObjects(): Promise<void> {
    if (!this.isEnabled) {
      return;
    }
    // A @nestjs/schedule handler that rejects becomes an unhandledRejection that
    // can crash the process; contain everything and let the next tick retry.
    try {
      await this.runSweep();
    } catch (error) {
      reportBackgroundError(this.logger, 'storage-orphan-sweep', error);
    }
  }

  private async runSweep(): Promise<void> {
    const graceCutoff = new Date(Date.now() - this.graceMilliseconds);
    const dryRun = this.isDryRun;
    const maxDeletes = this.maxDeletesPerRun;
    let examined = 0;
    let orphanCount = 0;
    let deletedCount = 0;
    let continuationToken: string | undefined;

    do {
      const page = await this.storage.listObjects({
        continuationToken,
        maxKeys: 1000,
      });
      continuationToken = page.nextContinuationToken ?? undefined;

      // Only objects OLDER than the grace window are eligible; an object with no
      // reported age is left alone (we never delete on missing metadata).
      const agedObjects = page.objects.filter(
        (object) =>
          object.lastModified !== null &&
          new Date(object.lastModified) < graceCutoff,
      );
      examined += agedObjects.length;

      for (
        let start = 0;
        start < agedObjects.length;
        start += REFERENCE_RESOLVE_BATCH_SIZE
      ) {
        const batch = agedObjects.slice(
          start,
          start + REFERENCE_RESOLVE_BATCH_SIZE,
        );
        const orphans = await this.orphansInBatch(batch);
        orphanCount += orphans.length;

        for (const orphanKey of orphans) {
          if (deletedCount >= maxDeletes) {
            this.logger.warn(
              `Orphan sweep hit the per-run delete cap (${maxDeletes}); remaining orphans deferred to the next run.`,
            );
            this.logSummary(examined, orphanCount, deletedCount, dryRun);
            return;
          }
          if (dryRun) {
            this.logger.log(`Orphan (dry-run, not deleted): ${orphanKey}`);
          } else {
            await this.storage.deleteObjectByKey(orphanKey);
            // Studio v1: an unconfirmed track upload also leaves a registry
            // row naming its persona; it goes with the object.
            if (isStudioAudioKey(orphanKey)) {
              await this.dataSource.query(
                `DELETE FROM "studio_audio_uploads" WHERE "storage_key" = $1`,
                [orphanKey],
              );
            }
            // SEC-136: an owner-free member avatar key has a registry row
            // (and maybe a reframe crop) naming its owner; both go with the
            // object, so `GET /files/*` answers it with a 404 at once.
            if (isMemberAvatarKey(toBareKey(orphanKey))) {
              await this.memberStorageKeys.forgetDeletedKeys([
                toBareKey(orphanKey),
              ]);
            }
            deletedCount += 1;
          }
        }
      }
    } while (continuationToken);

    this.logSummary(examined, orphanCount, deletedCount, dryRun);
  }

  /**
   * SEC-136: which of `storageKeys` nothing references, by the same checks
   * the orphan sweep runs before a delete (the reference resolver plus the
   * message, Studio track, scene cover, Studio landing photo, homepage
   * landing photo and slot image, and public copy lookups), in batches of
   * `REFERENCE_RESOLVE_BATCH_SIZE`.
   * Keys may be bare or in `/files/<key>` form; the result holds bare keys.
   * No grace window and no age check: the caller (the member avatar re-key
   * CLI's `--delete-old`) decides what it asks about. When the resolver is
   * degraded for ANY batch the whole answer is degraded and lists no key, so
   * an incomplete reference set never clears a delete. See
   * `UnreferencedKeysResult` for the shape.
   */
  async areUnreferenced(
    storageKeys: readonly string[],
  ): Promise<UnreferencedKeysResult> {
    const bareKeys = [
      ...new Set(storageKeys.map((storageKey) => toBareKey(storageKey))),
    ];
    const unreferencedKeys = new Set<string>();
    for (
      let start = 0;
      start < bareKeys.length;
      start += REFERENCE_RESOLVE_BATCH_SIZE
    ) {
      const batch = bareKeys.slice(start, start + REFERENCE_RESOLVE_BATCH_SIZE);
      const referencedKeys = await this.referencedKeysIn(batch);
      if (referencedKeys === null) {
        return { isDegraded: true, unreferencedKeys: new Set() };
      }
      for (const bareKey of batch) {
        if (!referencedKeys.has(bareKey)) {
          unreferencedKeys.add(bareKey);
        }
      }
    }
    return { isDegraded: false, unreferencedKeys };
  }

  // The keys in `batch` that are referenced by NOTHING: not by any image column
  // (via `MediaReferenceResolver`) and not by any message attachment. Returns an
  // empty list when the resolver is degraded, so an incomplete reference set is
  // never acted on.
  private async orphansInBatch(batch: StoredObject[]): Promise<string[]> {
    const bareKeys = batch.map((object) => toBareKey(object.key));
    const referencedKeys = await this.referencedKeysIn(bareKeys);
    if (referencedKeys === null) {
      this.logger.warn(
        'Media-reference resolution degraded; skipping this batch (no deletions).',
      );
      return [];
    }
    return batch
      .filter((object) => !referencedKeys.has(toBareKey(object.key)))
      .map((object) => object.key);
  }

  // Every key among `bareKeys` that something still references, or null when
  // the resolver is degraded (an incomplete reference set proves nothing).
  private async referencedKeysIn(
    bareKeys: string[],
  ): Promise<Set<string> | null> {
    const resolution = await this.mediaReferenceResolver.resolve(bareKeys);
    if (resolution.degraded) {
      return null;
    }
    const messageReferencedKeys = await this.keysReferencedByMessages(bareKeys);
    const studioTrackReferencedKeys =
      await this.keysReferencedByStudioTracks(bareKeys);
    const sceneCoverReferencedKeys =
      await this.keysReferencedByStudioScenes(bareKeys);
    const landingPhotoReferencedKeys =
      await this.keysReferencedByStudioLandingPhotos(bareKeys);
    const homepageLandingPhotoReferencedKeys =
      await this.keysReferencedByHomepageLandingPhotos(bareKeys);
    const publicCopyReferencedKeys =
      await this.keysReferencedByPublicCopies(bareKeys);
    const referencedKeys = new Set<string>();
    for (const bareKey of bareKeys) {
      if (
        resolution.references.has(bareKey) ||
        messageReferencedKeys.has(bareKey) ||
        studioTrackReferencedKeys.has(bareKey) ||
        sceneCoverReferencedKeys.has(bareKey) ||
        landingPhotoReferencedKeys.has(bareKey) ||
        homepageLandingPhotoReferencedKeys.has(bareKey) ||
        publicCopyReferencedKeys.has(bareKey)
      ) {
        referencedKeys.add(bareKey);
      }
    }
    return referencedKeys;
  }

  // Message-image AND message-document attachments have no `MediaReferenceSource`,
  // so they must be checked directly or the sweep would delete DM attachments
  // that are still in a conversation. Both kinds live under the SAME
  // `message.attachment ->> 'url'` jsonb path, so one query already covers a
  // document the moment it exists — no kind-specific branch needed here.
  // Matches both stored forms (bare key and the `/files/<key>` URL) and
  // includes soft-deleted messages (`withDeleted`) — a key any message ever
  // referenced is kept, the conservative direction for a delete sweep.
  private async keysReferencedByMessages(
    bareKeys: string[],
  ): Promise<Set<string>> {
    if (bareKeys.length === 0) {
      return new Set();
    }
    const attachmentForms = [
      ...bareKeys,
      ...bareKeys.map((bareKey) => `/files/${bareKey}`),
    ];
    const rows = await this.messages
      .createQueryBuilder('message')
      .withDeleted()
      .select("message.attachment ->> 'url'", 'url')
      .where("message.attachment ->> 'url' IN (:...attachmentForms)", {
        attachmentForms,
      })
      .getRawMany<{ url: string | null }>();
    const referenced = new Set<string>();
    for (const row of rows) {
      if (row.url) {
        referenced.add(toBareKey(row.url));
      }
    }
    return referenced;
  }

  // Studio v1: a track's audio has no `MediaReferenceSource` (it is no
  // image), so without this check the sweep would delete a live track's
  // audio. Only Studio audio keys are asked about. A Studio audio key a kept
  // track still holds as `source_audio_key` (its private copy waits for a
  // retry) counts as referenced too, so the source stays until the copy
  // lands. Once the copy has used its ten tries (`copy_attempts` 10, set at
  // once when the source object is missing) the source key stops counting
  // and the sweep reclaims it. A kept copy (contract 4.7) is checked against
  // `studio_kept_tracks.audio_key` the same way, and the sets are united.
  private async keysReferencedByStudioTracks(
    bareKeys: string[],
  ): Promise<Set<string>> {
    const studioAudioKeys = bareKeys.filter((bareKey) =>
      isStudioAudioKey(bareKey),
    );
    const keptAudioKeys = bareKeys.filter((bareKey) =>
      isStudioKeptAudioKey(bareKey),
    );
    const referenced = new Set<string>();
    if (studioAudioKeys.length > 0) {
      const rows: { audio_key: string }[] = await this.dataSource.query(
        `SELECT "audio_key" FROM "studio_tracks" WHERE "audio_key" = ANY($1) UNION SELECT "source_audio_key" AS "audio_key" FROM "studio_kept_tracks" WHERE "source_audio_key" = ANY($1) AND "copy_attempts" < 10`,
        [studioAudioKeys],
      );
      rows.forEach((row) => referenced.add(row.audio_key));
    }
    if (keptAudioKeys.length > 0) {
      const rows: { audio_key: string }[] = await this.dataSource.query(
        `SELECT "audio_key" FROM "studio_kept_tracks" WHERE "audio_key" = ANY($1)`,
        [keptAudioKeys],
      );
      rows.forEach((row) => referenced.add(row.audio_key));
    }
    return referenced;
  }

  // Studio discovery: a scene cover is a scene-scoped copy with no
  // `MediaReferenceSource`, so without this check the sweep would delete a
  // live scene's cover. Only scene-scoped keys are asked about; the staff
  // upload each one was copied from is left unreferenced and reclaimed.
  private async keysReferencedByStudioScenes(
    bareKeys: string[],
  ): Promise<Set<string>> {
    const sceneScopedKeys = bareKeys.filter((bareKey) =>
      isStudioSceneScopedKey(bareKey),
    );
    if (sceneScopedKeys.length === 0) {
      return new Set();
    }
    const rows: { cover_key: string }[] = await this.dataSource.query(
      `SELECT "cover_key" FROM "studio_scenes" WHERE "cover_key" = ANY($1)`,
      [sceneScopedKeys],
    );
    return new Set(rows.map((row) => row.cover_key));
  }

  // Studio landing: a Studio page photo is a landing-scoped copy with no
  // `MediaReferenceSource`, so without this check the sweep would delete a
  // live photo. Only landing-scoped keys are asked about; the staff upload
  // each one was copied from, and a photo a later save replaced, are left
  // unreferenced and reclaimed.
  private async keysReferencedByStudioLandingPhotos(
    bareKeys: string[],
  ): Promise<Set<string>> {
    const landingScopedKeys = bareKeys.filter((bareKey) =>
      isStudioLandingScopedKey(bareKey),
    );
    if (landingScopedKeys.length === 0) {
      return new Set();
    }
    const rows: { image_key: string }[] = await this.dataSource.query(
      `SELECT "image_key" FROM "studio_landing_photos" WHERE "image_key" = ANY($1)`,
      [landingScopedKeys],
    );
    return new Set(rows.map((row) => row.image_key));
  }

  // Homepage landing: a member slot's homepage photo is a
  // homepage-landing-scoped copy stored inside `landing_feature.copy` jsonb
  // with no `MediaReferenceSource`, so without this check the sweep would
  // delete a live photo. Only homepage-landing-scoped keys are asked about;
  // the staff upload each one was copied from, and a photo a later save
  // replaced or cleared, are left unreferenced and reclaimed. A slot keeps
  // its photo only while the featured member's profile still exists, so a
  // deleted member's homepage photo is reclaimed as well.
  //
  // A community, event or story slot stores its own homepage-landing copy
  // of the target's image as `landing_feature.copy.imageKey` (the landing
  // image sync keeps it in step with the source). Any slot row that stores
  // the key keeps it; a copy a later sync replaced is left unreferenced and
  // reclaimed.
  private async keysReferencedByHomepageLandingPhotos(
    bareKeys: string[],
  ): Promise<Set<string>> {
    const homepageLandingScopedKeys = bareKeys.filter((bareKey) =>
      isHomepageLandingScopedKey(bareKey),
    );
    if (homepageLandingScopedKeys.length === 0) {
      return new Set();
    }
    const rows: { photo_key: string }[] = await this.dataSource.query(
      `SELECT lf."copy"->>'photoKey' AS "photo_key" FROM "landing_feature" lf JOIN "profiles" p ON p."user_id" = lf."target_id" WHERE lf."section" = 'member' AND lf."copy"->>'photoKey' = ANY($1)`,
      [homepageLandingScopedKeys],
    );
    const slotImageRows: { image_key: string }[] = await this.dataSource.query(
      `SELECT lf."copy"->>'imageKey' AS "image_key" FROM "landing_feature" lf WHERE lf."copy"->>'imageKey' = ANY($1)`,
      [homepageLandingScopedKeys],
    );
    return new Set([
      ...rows.map((row) => row.photo_key),
      ...slotImageRows.map((row) => row.image_key),
    ]);
  }

  // Members-only images: a public copy (`public-copies/...`) is referenced
  // only by its `public_copies` row, which has no `MediaReferenceSource`, so
  // without this check the sweep would delete a live copy. Only public copy
  // keys are asked about. A copy whose row is gone (pruned, replaced, or
  // cascaded away with its member, community or persona) is answered by no
  // row and reclaimed.
  private async keysReferencedByPublicCopies(
    bareKeys: string[],
  ): Promise<Set<string>> {
    const publicCopyKeys = bareKeys.filter((bareKey) =>
      isPublicCopyKey(bareKey),
    );
    if (publicCopyKeys.length === 0) {
      return new Set();
    }
    const rows: { public_key: string }[] = await this.dataSource.query(
      `SELECT "public_key" FROM "public_copies" WHERE "public_key" = ANY($1)`,
      [publicCopyKeys],
    );
    return new Set(rows.map((row) => row.public_key));
  }

  private logSummary(
    examined: number,
    orphanCount: number,
    deletedCount: number,
    dryRun: boolean,
  ): void {
    this.logger.log(
      `Orphan sweep complete: examined ${examined} aged object(s), ${orphanCount} orphan(s) found, ${deletedCount} deleted${
        dryRun ? ' (dry-run: nothing actually deleted)' : ''
      }.`,
    );
  }
}
