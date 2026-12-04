import { randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { ModAuditService } from '../moderation/mod-audit.service';
import { StorageService } from '../storage/storage.service';
import { checkImageSlot } from '../storage/image-slot/check-image-slot';
import { IMAGE_SLOT_POLICIES } from '../storage/image-slot/image-slot-policy';
import {
  AdminCinemaTitle,
  AdminCinemaTitleReader,
} from './admin-cinema-title-reader.service';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_LIMITS,
  cinemaError,
  type CinemaAuditAction,
} from './cinema.constants';
import { writeCinemaAudit } from './cinema-audit';
import { CinemaCaptionAttachService } from './cinema-caption-attach.service';
import { assertCinemaUploadKey, isWebVttPrefix } from './cinema-upload-access';
import {
  CreateCinemaCaptionTrackDto,
  ReplaceCinemaCaptionFileDto,
  UpdateCinemaCaptionTrackDto,
} from './dto/admin-cinema-caption-track.dto';
import { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import { CinemaTitle } from './entities/cinema-title.entity';

/** The Mux text track a request attached before its transaction opened. */
interface AttachedMuxTrack {
  assetId: string;
  muxTrackId: string;
}

/** The parts of a track row the after-commit cleanup needs. */
type ReleasedTrack = Pick<
  CinemaCaptionTrack,
  'id' | 'vttKey' | 'muxAssetId' | 'muxTrackId'
>;

/** What a track looks like after an update or a file replacement. */
interface NextTrackState {
  label: string;
  isClosedCaptions: boolean;
  vttKey: string;
}

/**
 * Staff writes on a film's WebVTT caption tracks.
 *
 * Mux has no text track update, so a changed label, a changed caption flag or
 * a new file attaches a fresh Mux track first (a Mux refusal answers 502
 * `cinema_mux_unavailable` and stores nothing), then the row is updated in
 * the transaction, and only after commit are the old Mux track and the old
 * VTT object removed, both best effort. A failure inside the transaction
 * removes the Mux track that was just attached.
 *
 * Bucket reads, Mux calls and object deletes never run inside the
 * transaction that holds the title row lock. Log lines name track ids only:
 * a caption label or object key never reaches a log.
 */
@Injectable()
export class AdminCinemaCaptionTracksService {
  private readonly logger = new Logger(AdminCinemaCaptionTracksService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly reader: AdminCinemaTitleReader,
    private readonly modAudit: ModAuditService,
    private readonly captions: CinemaCaptionAttachService,
    private readonly storage: StorageService,
  ) {}

  async createTrack(
    actor: CurrentUserData,
    titleId: string,
    dto: CreateCinemaCaptionTrackDto,
  ): Promise<AdminCinemaTitle> {
    const title = await this.findTitle(titleId);
    await this.assertRoomForTrack(this.dataSource.manager, titleId, dto);
    await this.assertUsableCaptionFile(actor.userId, dto.vttKey, []);
    const trackId = randomUUID();
    const attached = await this.attachWhenLive(title, {
      id: trackId,
      vttKey: dto.vttKey,
      language: dto.language,
      label: dto.label,
      isClosedCaptions: dto.isClosedCaptions,
    });
    try {
      await this.dataSource.transaction(async (manager) => {
        const lockedTitle = await this.reader.loadTitleForUpdate(
          manager,
          titleId,
        );
        this.assertStillOnAsset(lockedTitle, attached);
        this.assertNotAttachableSinceCheck(lockedTitle, attached);
        await this.assertRoomForTrack(manager, titleId, dto);
        await manager.insert(CinemaCaptionTrack, {
          id: trackId,
          titleId,
          language: dto.language,
          label: dto.label,
          isClosedCaptions: dto.isClosedCaptions,
          vttKey: dto.vttKey,
          status: 'pending',
          errorMessage: null,
          muxAssetId: attached?.assetId ?? null,
          muxTrackId: attached?.muxTrackId ?? null,
          attachRequestedAt: attached ? new Date() : null,
        });
        await writeCinemaAudit(this.modAudit, manager, {
          actorId: actor.userId,
          action: CINEMA_AUDIT_ACTIONS.captionTrackAdded,
          subjectId: titleId,
          detail: `language=${dto.language} track=${trackId}`,
        });
      });
    } catch (error) {
      await this.detachAttached(attached, trackId);
      throw error;
    }
    return this.reader.getTitle(titleId);
  }

  async updateTrack(
    actorId: string,
    trackId: string,
    dto: UpdateCinemaCaptionTrackDto,
  ): Promise<AdminCinemaTitle> {
    const track = await this.findTrack(trackId);
    const next: NextTrackState = {
      label: dto.label ?? track.label,
      isClosedCaptions: dto.isClosedCaptions ?? track.isClosedCaptions,
      vttKey: track.vttKey,
    };
    const changedFields: string[] = [];
    if (next.label !== track.label) changedFields.push('label');
    if (next.isClosedCaptions !== track.isClosedCaptions) {
      changedFields.push('isClosedCaptions');
    }
    if (changedFields.length === 0) {
      return this.reader.getTitle(track.titleId);
    }
    if (next.isClosedCaptions !== track.isClosedCaptions) {
      await this.assertCaptionTypeFree(
        this.dataSource.manager,
        track.titleId,
        track,
        next,
      );
    }
    const title = await this.findTitle(track.titleId);
    const isAttached = track.muxAssetId !== null && track.muxTrackId !== null;
    return this.rewriteTrack({
      actorId,
      track,
      title,
      next,
      shouldAttach: isAttached,
      action: CINEMA_AUDIT_ACTIONS.captionTrackUpdated,
      detail: `fields=${changedFields.join(',')} track=${trackId}`,
    });
  }

  async replaceFile(
    actor: CurrentUserData,
    trackId: string,
    dto: ReplaceCinemaCaptionFileDto,
  ): Promise<AdminCinemaTitle> {
    const track = await this.findTrack(trackId);
    await this.assertUsableCaptionFile(actor.userId, dto.vttKey, [
      track.vttKey,
    ]);
    const title = await this.findTitle(track.titleId);
    return this.rewriteTrack({
      actorId: actor.userId,
      track,
      title,
      next: {
        label: track.label,
        isClosedCaptions: track.isClosedCaptions,
        vttKey: dto.vttKey,
      },
      shouldAttach: true,
      action: CINEMA_AUDIT_ACTIONS.captionTrackReplaced,
      detail: `language=${track.language} track=${trackId}`,
    });
  }

  async removeTrack(
    actorId: string,
    trackId: string,
  ): Promise<AdminCinemaTitle> {
    const preTrack = await this.findTrack(trackId);
    const titleId = preTrack.titleId;
    const removedTrack = await this.dataSource.transaction(async (manager) => {
      await this.reader.loadTitleForUpdate(manager, titleId);
      const track = await manager.findOne(CinemaCaptionTrack, {
        where: { id: trackId, titleId },
      });
      if (!track) {
        throw cinemaError('cinema_caption_track_not_found');
      }
      await manager.delete(CinemaCaptionTrack, { id: trackId });
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.captionTrackRemoved,
        subjectId: titleId,
        detail: `language=${track.language} track=${trackId}`,
      });
      return track;
    });
    await this.releaseOldTrack(removedTrack, null);
    return this.reader.getTitle(titleId);
  }

  /**
   * The shared flow of a label or flag change and a file replacement: attach
   * the new Mux track first when the title is live (and, for an update, the
   * track is attached), update the row under the title lock, then remove the
   * old Mux track and the replaced object after commit.
   */
  private async rewriteTrack(input: {
    actorId: string;
    track: CinemaCaptionTrack;
    title: CinemaTitle;
    next: NextTrackState;
    shouldAttach: boolean;
    action: CinemaAuditAction;
    detail: string;
  }): Promise<AdminCinemaTitle> {
    const { actorId, track, title, next } = input;
    const titleId = track.titleId;
    const attached = input.shouldAttach
      ? await this.attachWhenLive(title, {
          id: track.id,
          vttKey: next.vttKey,
          language: track.language,
          label: next.label,
          isClosedCaptions: next.isClosedCaptions,
        })
      : null;
    let previousTrack: ReleasedTrack;
    try {
      previousTrack = await this.dataSource.transaction(async (manager) => {
        const lockedTitle = await this.reader.loadTitleForUpdate(
          manager,
          titleId,
        );
        this.assertStillOnAsset(lockedTitle, attached);
        if (input.shouldAttach) {
          this.assertNotAttachableSinceCheck(lockedTitle, attached);
        }
        const lockedTrack = await manager.findOne(CinemaCaptionTrack, {
          where: { id: track.id, titleId },
        });
        if (!lockedTrack) {
          throw cinemaError('cinema_caption_track_not_found');
        }
        if (next.isClosedCaptions !== lockedTrack.isClosedCaptions) {
          await this.assertCaptionTypeFree(manager, titleId, lockedTrack, next);
        }
        const releasedTrack: ReleasedTrack = {
          id: lockedTrack.id,
          vttKey: lockedTrack.vttKey,
          muxAssetId: lockedTrack.muxAssetId,
          muxTrackId: lockedTrack.muxTrackId,
        };
        lockedTrack.label = next.label;
        lockedTrack.isClosedCaptions = next.isClosedCaptions;
        lockedTrack.vttKey = next.vttKey;
        if (input.shouldAttach) {
          lockedTrack.status = 'pending';
          lockedTrack.errorMessage = null;
          lockedTrack.muxAssetId = attached?.assetId ?? null;
          lockedTrack.muxTrackId = attached?.muxTrackId ?? null;
          lockedTrack.attachRequestedAt = attached ? new Date() : null;
        }
        await manager.save(CinemaCaptionTrack, lockedTrack);
        await writeCinemaAudit(this.modAudit, manager, {
          actorId,
          action: input.action,
          subjectId: titleId,
          detail: input.detail,
        });
        return releasedTrack;
      });
    } catch (error) {
      await this.detachAttached(attached, track.id);
      throw error;
    }
    if (input.shouldAttach) {
      await this.releaseOldTrack(previousTrack, next.vttKey);
    }
    return this.reader.getTitle(titleId);
  }

  /** The cheap, rule-by-rule refusals for a new track, in the order the
   *  contract lists them. Run again under the title lock. */
  private async assertRoomForTrack(
    runner: EntityManager,
    titleId: string,
    dto: Pick<CreateCinemaCaptionTrackDto, 'language' | 'isClosedCaptions'>,
  ): Promise<void> {
    const trackCount = await runner.count(CinemaCaptionTrack, {
      where: { titleId },
    });
    if (trackCount >= CINEMA_LIMITS.captionTracksMax) {
      throw cinemaError('cinema_caption_track_limit');
    }
    const isTaken = await runner.exists(CinemaCaptionTrack, {
      where: {
        titleId,
        language: dto.language,
        isClosedCaptions: dto.isClosedCaptions,
      },
    });
    if (isTaken) {
      throw cinemaError('cinema_caption_track_exists');
    }
  }

  private async assertCaptionTypeFree(
    manager: EntityManager,
    titleId: string,
    track: Pick<CinemaCaptionTrack, 'language'>,
    next: NextTrackState,
  ): Promise<void> {
    const isTaken = await manager.exists(CinemaCaptionTrack, {
      where: {
        titleId,
        language: track.language,
        isClosedCaptions: next.isClosedCaptions,
      },
    });
    if (isTaken) {
      throw cinemaError('cinema_caption_track_exists');
    }
  }

  /**
   * The key is a `cinema-captions` upload that no other member introduced,
   * its object landed in the bucket, and its first bytes open a WebVTT
   * document.
   */
  private async assertUsableCaptionFile(
    actorId: string,
    vttKey: string,
    alreadyStoredKeys: string[],
  ): Promise<void> {
    assertCinemaUploadKey(vttKey, 'cinema-captions');
    checkImageSlot(
      actorId,
      vttKey,
      alreadyStoredKeys,
      IMAGE_SLOT_POLICIES['shared-image'],
    );
    let prefixBytes: Uint8Array;
    try {
      prefixBytes = await this.storage.readObjectPrefixBytes(vttKey);
    } catch (error) {
      if (StorageService.isMissingObjectError(error)) {
        throw cinemaError('cinema_captions_file_missing');
      }
      this.logger.warn('Reading a caption file from the bucket failed');
      throw cinemaError('cinema_storage_unavailable');
    }
    if (!isWebVttPrefix(prefixBytes)) {
      throw cinemaError('cinema_captions_not_webvtt');
    }
  }

  /** Attaches the track to the title's live asset, or answers null while the
   *  title has no ready asset (`onAssetReady` attaches it later). */
  private async attachWhenLive(
    title: CinemaTitle,
    track: Parameters<CinemaCaptionAttachService['attachToAsset']>[1],
  ): Promise<AttachedMuxTrack | null> {
    if (!this.captions.canAttachNow(title) || !title.muxAssetId) {
      return null;
    }
    const muxTrackId = await this.captions.attachToAsset(
      title.muxAssetId,
      track,
    );
    return { assetId: title.muxAssetId, muxTrackId };
  }

  /** A replacement upload that finished while the Mux call was in flight
   *  moved the title to another asset, and that swap already re-attached the
   *  stored tracks without this one. Answering 502 lets staff retry against
   *  the new asset. */
  private assertStillOnAsset(
    lockedTitle: CinemaTitle,
    attached: AttachedMuxTrack | null,
  ): void {
    if (attached && lockedTitle.muxAssetId !== attached.assetId) {
      throw cinemaError('cinema_mux_unavailable');
    }
  }

  /** A track saved without a Mux track because the title was not live at the
   *  first read must not stay pending with null Mux ids when the title became
   *  attachable before the lock: `onAssetReady` already ran for the stored
   *  tracks and would never pick this one up. Answering 502 lets staff retry. */
  private assertNotAttachableSinceCheck(
    lockedTitle: CinemaTitle,
    attached: AttachedMuxTrack | null,
  ): void {
    if (!attached && this.captions.canAttachNow(lockedTitle)) {
      throw cinemaError('cinema_mux_unavailable');
    }
  }

  private async detachAttached(
    attached: AttachedMuxTrack | null,
    captionTrackId: string,
  ): Promise<void> {
    if (attached) {
      await this.captions.detachBestEffort(
        attached.assetId,
        attached.muxTrackId,
        captionTrackId,
      );
    }
  }

  /** After commit: drop the replaced Mux track and, when the file changed,
   *  the old VTT object unless another track row still points at it. Both
   *  are best effort. */
  private async releaseOldTrack(
    oldTrack: ReleasedTrack,
    newVttKey: string | null,
  ): Promise<void> {
    await this.captions.detachBestEffort(
      oldTrack.muxAssetId,
      oldTrack.muxTrackId,
      oldTrack.id,
    );
    if (oldTrack.vttKey === newVttKey) {
      return;
    }
    try {
      const isStillReferenced = await this.dataSource.manager.exists(
        CinemaCaptionTrack,
        { where: { vttKey: oldTrack.vttKey } },
      );
      if (!isStillReferenced) {
        await this.storage.deleteObjectByReference(oldTrack.vttKey);
      }
    } catch {
      this.logger.warn(
        `Could not delete the old caption file of track ${oldTrack.id}`,
      );
    }
  }

  private async findTitle(titleId: string): Promise<CinemaTitle> {
    const title = await this.dataSource.manager.findOne(CinemaTitle, {
      where: { id: titleId },
    });
    if (!title) {
      throw cinemaError('cinema_title_not_found');
    }
    return title;
  }

  private async findTrack(trackId: string): Promise<CinemaCaptionTrack> {
    const track = await this.dataSource.manager.findOne(CinemaCaptionTrack, {
      where: { id: trackId },
    });
    if (!track) {
      throw cinemaError('cinema_caption_track_not_found');
    }
    return track;
  }
}
