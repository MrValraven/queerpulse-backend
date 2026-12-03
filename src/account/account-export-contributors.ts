import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Message } from '../messaging/entities/message.entity';
import { toBareKey } from '../storage/bare-key';
import { MemberStorageKey } from '../storage/entities/member-storage-key.entity';
import { PersonaStorageKey } from '../storage/entities/persona-storage-key.entity';
import { StudioAudioUpload } from '../storage/entities/studio-audio-upload.entity';
import { MemberStorageKeysService } from '../storage/member-storage-keys.service';
import { PersonaImageKeysService } from '../storage/persona-image-keys.service';
import { StorageService } from '../storage/storage.service';
import { StudioAudioUploadsService } from '../storage/studio-audio-uploads.service';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from './data-export-contributor';
import { AccountDeactivation } from './entities/account-deactivation.entity';
import { DeletionRequest } from './entities/deletion-request.entity';
import { DsarRequest } from './entities/dsar-request.entity';
import {
  ExportMediaContribution,
  MEDIA_EXPORT_MAX_TOTAL_BYTES,
  planExportMedia,
  uploadKindForStorageKey,
} from './export-media';

/**
 * The export contributors `AccountModule` hosts itself: the member's account
 * requests, which live in account's own tables, and `media`, which lists the
 * member's files across every upload registry through the storage services
 * account already imports.
 */

/**
 * `activityLog` -> `accountRequests`: the times the member deactivated their
 * account, the deletion requests they made, and the data-rights requests they
 * filed (scope, their own words, deadline and when it was answered). The
 * operator's outcome note and identity stay out.
 */
@ExportContributor({
  covers: [AccountDeactivation, DeletionRequest, DsarRequest],
})
export class AccountRequestsExportContributor implements DataExportContribution {
  readonly category = 'activityLog';
  readonly archiveKey = 'accountRequests';

  constructor(
    @InjectRepository(AccountDeactivation)
    private readonly deactivations: Repository<AccountDeactivation>,
    @InjectRepository(DeletionRequest)
    private readonly deletionRequests: Repository<DeletionRequest>,
    @InjectRepository(DsarRequest)
    private readonly dsarRequests: Repository<DsarRequest>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const [deactivations, deletions, dataRequests] = await Promise.all([
      this.deactivations.find({
        where: { userId },
        order: { deactivatedAt: 'ASC' },
      }),
      this.deletionRequests.find({
        where: { userId },
        order: { createdAt: 'ASC' },
      }),
      this.dsarRequests.find({
        where: { userId },
        order: { submittedAt: 'ASC' },
      }),
    ]);
    return [
      ...deactivations.map((deactivation) => ({
        type: 'deactivation' as const,
        id: deactivation.id,
        deactivatedAt: deactivation.deactivatedAt.toISOString(),
        reactivatedAt: isoOrNull(deactivation.reactivatedAt),
      })),
      ...deletions.map((request) => ({
        type: 'deletionRequest' as const,
        id: request.id,
        status: request.status,
        reason: request.reason,
        scheduledFor: request.scheduledFor.toISOString(),
        processedAt: isoOrNull(request.processedAt),
        createdAt: request.createdAt.toISOString(),
      })),
      ...dataRequests.map((request) => ({
        type: 'dataRequest' as const,
        id: request.id,
        reference: request.reference,
        article: request.article,
        scopes: request.scopes,
        details: request.details,
        context: request.context,
        status: request.status,
        submittedAt: request.submittedAt.toISOString(),
        dueBy: request.dueBy.toISOString(),
        respondedAt: isoOrNull(request.respondedAt),
      })),
    ];
  }
}

/**
 * `activityLog` -> `recognition`: the badges the member earned (with whether

/**
 * `media`: the member's uploaded FILES.
 *
 * This contribution deliberately carries no bytes. It lists what the bucket
 * holds for this member (key, upload kind, size, last-modified) and leaves the
 * download to stream the actual objects into the zip under `media/`. See
 * `export-media.ts` for the full reasoning, and
 * `AccountController.appendEntries` for the streaming pass.
 *
 * A storage failure here is recorded in the contribution and the build goes
 * on: the rest of the member's Art. 20 archive is still theirs to take, and a
 * failed export job would deny them
 * all of it over a bucket outage.
 */
@ExportContributor({
  covers: [MemberStorageKey, PersonaStorageKey, StudioAudioUpload],
})
export class MediaExportContributor implements DataExportContribution {
  readonly category = 'media';
  readonly archiveKey = 'media';

  private readonly logger = new Logger(MediaExportContributor.name);

  constructor(
    private readonly storage: StorageService,
    @InjectRepository(Message) private readonly messages: Repository<Message>,
    // T17: images the member uploaded to an unlinked persona live under
    // persona-scoped keys no prefix listing reaches.
    private readonly personaImageKeys: PersonaImageKeysService,
    // Studio v1: track audio a member uploaded lives under keys that name
    // nobody, recorded in `studio_audio_uploads`.
    private readonly studioAudioUploads: StudioAudioUploadsService,
    // SEC-136: a new avatar lives under an owner-free key
    // (`member-avatars/<uuid>/<uuid><ext>`) no prefix listing reaches,
    // recorded in `member_storage_keys`.
    private readonly memberStorageKeys: MemberStorageKeysService,
  ) {}

  async buildContribution(userId: string): Promise<ExportMediaContribution> {
    try {
      const memberAvatarObjects =
        await this.memberStorageKeys.listObjectsOf(userId);
      // Between the re-key CLI's `--apply` and `--delete-old` runs the same
      // avatar exists under its legacy key AND its owner-free copy. The copy
      // is the one profiles now show, so the legacy object is left out and
      // the archive holds each photo once.
      const copiedLegacyKeys = new Set(
        memberAvatarObjects
          .map((object) => object.legacyKey)
          .filter((legacyKey): legacyKey is string => legacyKey !== null),
      );
      const legacyObjects = (await this.storage.listUserObjects(userId)).filter(
        (object) => !copiedLegacyKeys.has(toBareKey(object.key)),
      );
      const objects = [
        ...legacyObjects,
        ...(await this.personaImageKeys.listObjectsUploadedBy(userId)),
        ...(await this.studioAudioUploads.listObjectsUploadedBy(userId)),
        ...memberAvatarObjects.map((object) => ({
          key: object.key,
          size: object.size,
          lastModified: object.lastModified,
          uploadKind: object.uploadKind,
        })),
      ];
      const messageIdByStorageKey = await this.messageIdsForStorageKeys(
        userId,
        objects.map((object) => object.key),
      );
      return planExportMedia(objects, messageIdByStorageKey);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.error(
        `Export media listing failed for user ${userId}: ${reason}`,
      );
      return {
        objectCount: 0,
        totalBytes: 0,
        includedBytes: 0,
        capBytes: MEDIA_EXPORT_MAX_TOTAL_BYTES,
        files: [],
        skippedOverCap: [],
        listingError: reason,
      };
    }
  }

  /**
   * PRD-370: which of the member's own live messages carries each
   * `message-image` / `message-document` object, in ONE query. Matches the
   * stored `attachment.url` against both spellings of each key (as listed and
   * bare), then keys the result by the bare key `planExportMedia` looks up.
   * Tombstones are excluded by the default soft-delete filter, matching the
   * archive's `messages`, so a `messageId` always names a row the member can
   * find there.
   */
  private async messageIdsForStorageKeys(
    userId: string,
    storageKeys: string[],
  ): Promise<Map<string, string>> {
    const candidateKeys = new Set<string>();
    for (const storageKey of storageKeys) {
      const uploadKind = uploadKindForStorageKey(toBareKey(storageKey));
      if (uploadKind === 'message-image' || uploadKind === 'message-document') {
        candidateKeys.add(storageKey);
        candidateKeys.add(toBareKey(storageKey));
      }
    }
    if (candidateKeys.size === 0) {
      return new Map();
    }
    const rows = await this.messages
      .createQueryBuilder('message')
      .select('message.id', 'id')
      .addSelect(`message.attachment ->> 'url'`, 'storageKey')
      .where('message.sender_id = :userId', { userId })
      .andWhere(`message.attachment ->> 'url' = ANY(:candidateKeys)`, {
        candidateKeys: [...candidateKeys],
      })
      .getRawMany<{ id: string; storageKey: string }>();
    return new Map(rows.map((row) => [toBareKey(row.storageKey), row.id]));
  }
}
