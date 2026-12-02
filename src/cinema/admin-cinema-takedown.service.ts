import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import { CinemaTakedownReportService } from '../moderation/cinema-takedown-report.service';
import { ModAuditService } from '../moderation/mod-audit.service';
import { parseStorageKey } from '../storage/storage-key';
import { StorageService } from '../storage/storage.service';
import {
  AdminCinemaTitleReader,
  type AdminCinemaTitle,
} from './admin-cinema-title-reader.service';
import { writeCinemaAudit } from './cinema-audit';
import { claimCreditNoticesWithin } from './cinema-credit-notices';
import { revokeRemovedTitlePlayback } from './cinema-playback-revocation';
import { describeMuxFailure } from './cinema-submission-video.service';
import { stampTitleRemovedWithin } from './cinema-title-removal';
import { CINEMA_AUDIT_ACTIONS, cinemaError } from './cinema.constants';
import {
  CINEMA_CREDITS_VISIBLE,
  type CinemaCreditsVisibleEvent,
} from './cinema.events';
import { CinemaService } from './cinema.service';
import type { CinemaTakedownDto } from './dto/admin-cinema-title.dto';
import { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import { CinemaTitle, TitleStatus } from './entities/cinema-title.entity';
import { MuxService } from './mux.service';

/**
 * Reversible take down, restore and the Admin-only delete of a Cinema title.
 *
 * A take down stamps the four `removed_*` columns and keeps `published_at`,
 * the Mux assets, the credits and the caption tracks, so members lose the
 * film at once through the visibility rule and a restore brings it back as
 * it was. After commit the take down also deletes the title's Mux playback
 * id (SEC-127), so signed URLs minted before it stop streaming; a restore
 * mints a fresh signed playback id. Each change writes its audit row inside
 * its transaction; reporter receipts, credit notices, playback revocation,
 * Mux deletion and object deletion run after commit.
 */
@Injectable()
export class AdminCinemaTakedownService {
  private readonly logger = new Logger(AdminCinemaTakedownService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly reader: AdminCinemaTitleReader,
    private readonly modAudit: ModAuditService,
    private readonly takedownReports: CinemaTakedownReportService,
    private readonly cinema: CinemaService,
    private readonly storage: StorageService,
    private readonly eventEmitter: EventEmitter2,
    private readonly mux: MuxService,
  ) {}

  async takeDown(
    actorId: string,
    titleId: string,
    dto: CinemaTakedownDto,
  ): Promise<AdminCinemaTitle> {
    const note = dto.note ? dto.note : null;
    const reportId = dto.reportId ?? null;
    const resolvedReports = await this.dataSource.transaction(
      async (manager) => {
        const title = await this.reader.loadTitleForUpdate(manager, titleId);
        if (title.removedAt !== null) {
          throw cinemaError('cinema_title_already_removed');
        }
        const outcome = await this.takedownReports.resolveWithin(manager, {
          titleId,
          actorId,
          reasonCode: dto.reasonCode,
          note,
          reportId,
        });
        if (outcome.kind === 'mismatch') {
          throw cinemaError('cinema_takedown_report_mismatch');
        }
        if (outcome.kind === 'not_open') {
          throw cinemaError('cinema_takedown_report_not_open');
        }
        await stampTitleRemovedWithin(manager, title, {
          reasonCode: dto.reasonCode,
          note,
          removedById: actorId,
        });
        await writeCinemaAudit(this.modAudit, manager, {
          actorId,
          action: CINEMA_AUDIT_ACTIONS.titleTakenDown,
          subjectId: titleId,
          detail: note ?? undefined,
          reasonCode: dto.reasonCode,
          reportId,
        });
        return outcome.reports;
      },
    );
    await this.takedownReports.notifyReportersBestEffort(
      resolvedReports,
      actorId,
    );
    await this.revokePlaybackBestEffort(titleId);
    return this.reader.getTitle(titleId);
  }

  // SEC-127: the take down has committed, so the film is already hidden on
  // the platform whatever Mux answers. A failure keeps mux_playback_id, the
  // marker the hourly reconciliation sweep retries on.
  private async revokePlaybackBestEffort(titleId: string): Promise<void> {
    try {
      await revokeRemovedTitlePlayback(this.dataSource, this.mux, titleId);
    } catch (error) {
      this.logger.warn(
        `Could not delete the Mux playback id of taken down title ${titleId}, the hourly sweep retries: ${describeMuxFailure(error)}`,
      );
    }
  }

  // A restored ready title whose playback id was revoked at take down gets a
  // fresh signed one before it becomes visible again. Mux refusing answers
  // 502 `cinema_mux_unavailable` and the title stays taken down.
  private async mintRestoredPlaybackId(title: CinemaTitle): Promise<void> {
    if (
      title.muxPlaybackId !== null ||
      title.muxAssetId === null ||
      title.status !== TitleStatus.Ready
    ) {
      return;
    }
    try {
      title.muxPlaybackId = await this.mux.createSignedPlaybackId(
        title.muxAssetId,
      );
    } catch (error) {
      this.logger.warn(
        `Could not mint a Mux playback id to restore title ${title.id}: ${describeMuxFailure(error)}`,
      );
      throw cinemaError('cinema_mux_unavailable');
    }
  }

  async restore(actorId: string, titleId: string): Promise<AdminCinemaTitle> {
    const creditIds = await this.dataSource.transaction(async (manager) => {
      const title = await this.reader.loadTitleForUpdate(manager, titleId);
      if (title.removedAt === null) {
        throw cinemaError('cinema_title_not_removed');
      }
      if (title.removedReasonCode === 'filmmaker_withdrawn') {
        throw cinemaError('cinema_restore_filmmaker_withdrawn');
      }
      await this.mintRestoredPlaybackId(title);
      title.removedAt = null;
      title.removedReasonCode = null;
      title.removedNote = null;
      title.removedById = null;
      await manager.save(title);
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.titleRestored,
        subjectId: titleId,
      });
      // Credits announced before the take down keep their stamp, so only a
      // credit never announced comes back from the claim (plan D11).
      return claimCreditNoticesWithin(manager, { titleId });
    });
    if (creditIds.length > 0) {
      const event: CinemaCreditsVisibleEvent = { creditIds };
      this.eventEmitter.emit(CINEMA_CREDITS_VISIBLE, event);
    }
    return this.reader.getTitle(titleId);
  }

  /** Admin only. Removes the row (credits, notes, tracks, picks and entries
   *  cascade) with its audit row, then, best effort, cancels any direct
   *  upload still waiting (so a late PUT creates no orphan asset) and deletes
   *  the Mux assets and the caption files. */
  async deleteTitle(actorId: string, titleId: string): Promise<void> {
    const deleted = await this.dataSource.transaction(async (manager) => {
      const title = await this.reader.loadTitleForUpdate(manager, titleId);
      const captionTracks = await manager.find(CinemaCaptionTrack, {
        where: { titleId },
        select: { id: true, vttKey: true },
      });
      await manager.delete(CinemaTitle, { id: titleId });
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.titleDeleted,
        subjectId: titleId,
        detail: title.title,
      });
      return {
        title,
        vttKeys: captionTracks.map((track) => track.vttKey),
      };
    });
    for (const uploadId of [
      deleted.title.muxUploadId,
      deleted.title.pendingMuxUploadId,
    ]) {
      if (!uploadId) continue;
      try {
        await this.mux.cancelDirectUpload(uploadId);
      } catch {
        this.logger.warn(
          `Could not cancel a Mux upload of deleted title ${titleId}`,
        );
      }
    }
    try {
      await this.cinema.deleteMuxAssetsBestEffort(deleted.title);
    } catch {
      this.logger.warn(
        `Could not delete the Mux assets of deleted title ${titleId}`,
      );
    }
    for (const vttKey of deleted.vttKeys) {
      try {
        await this.storage.deleteObjectByReference(vttKey);
      } catch {
        const keyPrefix = parseStorageKey(vttKey)?.prefix ?? 'unrecognised';
        this.logger.warn(
          `Could not delete a ${keyPrefix} object of deleted title ${titleId}`,
        );
      }
    }
  }
}
