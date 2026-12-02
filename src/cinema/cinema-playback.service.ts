import { HttpException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { CINEMA_LIMITS, cinemaError } from './cinema.constants';
import { CinemaCardLoader } from './cinema-card-loader.service';
import {
  isFinishedPosition,
  type CinemaPlaybackSession,
  type CinemaProgressResult,
} from './cinema-response';
import { isCinemaTitleVisible } from './cinema-visibility';
import { CinemaTitle } from './entities/cinema-title.entity';
import { WatchProgress } from './entities/watch-progress.entity';
import { MuxService, type PlaybackTokens } from './mux.service';

/** A view counts once per member per title, when progress first crosses
 *  min(60 s, half the duration); the half covers very short films. An
 *  unknown duration counts at 60 s. */
export function viewCountThresholdSeconds(
  durationSeconds: number | null,
): number {
  return Math.min(60, Math.ceil((durationSeconds ?? 120) * 0.5));
}

/** Member playback, progress and the staff preview session. */
@Injectable()
export class CinemaPlaybackService {
  private readonly logger = new Logger(CinemaPlaybackService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CinemaTitle)
    private readonly titles: Repository<CinemaTitle>,
    @InjectRepository(WatchProgress)
    private readonly progress: Repository<WatchProgress>,
    private readonly mux: MuxService,
    private readonly cardLoader: CinemaCardLoader,
  ) {}

  /** A signed session for a visible title, resuming where the member left
   *  off unless they reached the final 3%. */
  async createMemberSession(
    viewerId: string,
    titleId: string,
  ): Promise<CinemaPlaybackSession> {
    const title = await this.findTitleForMember(viewerId, titleId);
    const playbackId = title.muxPlaybackId;
    if (!playbackId) {
      throw cinemaError('cinema_title_no_playable_asset');
    }
    const [tokens, myProgress, captionTracksByTitle] = await Promise.all([
      this.signTokens(title.id, playbackId, title.durationSeconds),
      this.progress.findOne({ where: { userId: viewerId, titleId } }),
      this.cardLoader.loadReadyCaptionTracks([title.id]),
    ]);
    const storedPosition = myProgress?.positionSeconds ?? 0;
    return {
      hlsUrl: tokens.hlsUrl,
      posterUrl: tokens.posterUrl,
      storyboardUrl: tokens.storyboardUrl,
      expiresAt: tokens.expiresAt.toISOString(),
      resumePositionSeconds: isFinishedPosition(
        title.durationSeconds,
        storedPosition,
      )
        ? 0
        : storedPosition,
      durationSeconds: title.durationSeconds,
      captionTracks: captionTracksByTitle.get(title.id) ?? [],
      isPreview: false,
    };
  }

  /** Saves the member's position and counts a view the first time it
   *  crosses the threshold, in one transaction. */
  async reportProgress(
    viewerId: string,
    titleId: string,
    positionSeconds: number,
  ): Promise<CinemaProgressResult> {
    const title = await this.findTitleForMember(viewerId, titleId);
    // A small grace: player time can overshoot the last segment.
    if (
      title.durationSeconds !== null &&
      positionSeconds >
        title.durationSeconds + CINEMA_LIMITS.progressGraceSeconds
    ) {
      throw cinemaError('cinema_progress_beyond_duration');
    }

    const shouldTryToCountView =
      positionSeconds >= viewCountThresholdSeconds(title.durationSeconds);
    const viewCounted = await this.dataSource.transaction(async (manager) => {
      await manager.upsert(
        WatchProgress,
        { userId: viewerId, titleId, positionSeconds },
        { conflictPaths: ['userId', 'titleId'] },
      );
      if (!shouldTryToCountView) {
        return false;
      }
      // The IS NULL guard makes racing or repeated reports count once.
      const marked = await manager
        .createQueryBuilder()
        .update(WatchProgress)
        .set({ viewCountedAt: () => 'now()' })
        .where(
          'user_id = :userId AND title_id = :titleId AND view_counted_at IS NULL',
          { userId: viewerId, titleId },
        )
        .execute();
      if (marked.affected !== 1) {
        return false;
      }
      await manager.increment(CinemaTitle, { id: titleId }, 'viewCount', 1);
      return true;
    });
    return { positionSeconds, viewCounted };
  }

  /** A staff preview of a title in any status. Reads no progress and records
   *  nothing. Used by the admin titles controller. A taken down title answers
   *  409 `cinema_title_removed`: its Mux playback id is deleted at take down
   *  (SEC-127), so no URL for it may be signed until a restore mints a fresh
   *  one. */
  async createPreviewSession(titleId: string): Promise<CinemaPlaybackSession> {
    const title = await this.titles.findOne({ where: { id: titleId } });
    if (!title) {
      throw cinemaError('cinema_title_not_found');
    }
    if (title.removedAt !== null) {
      throw cinemaError('cinema_title_removed');
    }
    const playbackId = title.muxPlaybackId;
    if (!playbackId) {
      throw cinemaError('cinema_title_no_playable_asset');
    }
    const [tokens, captionTracksByTitle] = await Promise.all([
      this.signTokens(title.id, playbackId, title.durationSeconds),
      this.cardLoader.loadReadyCaptionTracks([title.id]),
    ]);
    return {
      hlsUrl: tokens.hlsUrl,
      posterUrl: tokens.posterUrl,
      storyboardUrl: tokens.storyboardUrl,
      expiresAt: tokens.expiresAt.toISOString(),
      resumePositionSeconds: 0,
      durationSeconds: title.durationSeconds,
      captionTracks: captionTracksByTitle.get(title.id) ?? [],
      isPreview: true,
    };
  }

  /** The title a member may play or report progress on: missing, failing the
   *  visibility rule and hidden by the Cinema block rule all answer the same
   *  404 `cinema_title_not_found`, so a block reads as a missing film. */
  private async findTitleForMember(
    viewerId: string,
    titleId: string,
  ): Promise<CinemaTitle> {
    const title = await this.titles.findOne({ where: { id: titleId } });
    if (!title || !isCinemaTitleVisible(title)) {
      throw cinemaError('cinema_title_not_found');
    }
    if (await this.cardLoader.isTitleHiddenByBlock(viewerId, title.id)) {
      throw cinemaError('cinema_title_not_found');
    }
    return title;
  }

  private async signTokens(
    titleId: string,
    playbackId: string,
    durationSeconds: number | null,
  ): Promise<PlaybackTokens> {
    try {
      return await this.mux.signPlaybackTokens(playbackId, durationSeconds);
    } catch (error) {
      // A configuration failure (a missing signing key) is already an HTTP
      // error that names its cause for operators. Only Mux and network
      // failures answer 502.
      if (error instanceof HttpException) {
        throw error;
      }
      // The title id and the error class only: signed URLs never reach logs.
      this.logger.warn(
        `Mux playback signing failed for title ${titleId}: ${error instanceof Error ? error.name : 'unknown error'}`,
      );
      throw cinemaError('cinema_mux_unavailable');
    }
  }
}
