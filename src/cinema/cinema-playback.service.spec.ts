import { InternalServerErrorException } from '@nestjs/common';
import type { DataSource, EntityManager, Repository } from 'typeorm';
import type { CinemaCardLoader } from './cinema-card-loader.service';
import {
  CinemaPlaybackService,
  viewCountThresholdSeconds,
} from './cinema-playback.service';
import {
  type CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';
import type { WatchProgress } from './entities/watch-progress.entity';
import type { MuxService } from './mux.service';

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    slug: 'noite-clara',
    kind: TitleKind.Film,
    title: 'Noite Clara',
    status: TitleStatus.Ready,
    muxPlaybackId: 'playback-1',
    durationSeconds: 7200,
    publishedAt: new Date('2026-11-01T00:00:00Z'),
    removedAt: null,
    firstPublishedAt: null,
    ...overrides,
  } as CinemaTitle;
}

const CAPTION_TRACK = {
  id: 'cap-1',
  language: 'pt',
  label: 'Português',
  isClosedCaptions: false,
};

describe('CinemaPlaybackService', () => {
  let titles: { findOne: jest.Mock };
  let progress: { findOne: jest.Mock };
  let mux: { signPlaybackTokens: jest.Mock };
  let cardLoader: {
    isTitleHiddenByBlock: jest.Mock;
    loadReadyCaptionTracks: jest.Mock;
  };
  let execute: jest.Mock;
  let manager: {
    upsert: jest.Mock;
    increment: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let dataSource: { transaction: jest.Mock };
  let service: CinemaPlaybackService;

  beforeEach(() => {
    titles = { findOne: jest.fn().mockResolvedValue(makeTitle()) };
    progress = {
      findOne: jest.fn().mockResolvedValue({ positionSeconds: 120 }),
    };
    mux = {
      signPlaybackTokens: jest.fn().mockResolvedValue({
        hlsUrl: 'https://stream.mux.com/playback-1.m3u8?token=video',
        posterUrl: 'https://image.mux.com/playback-1/thumbnail.webp?token=t',
        storyboardUrl:
          'https://image.mux.com/playback-1/storyboard.vtt?token=s',
        expiresAt: new Date('2026-07-04T21:00:00.000Z'),
      }),
    };
    cardLoader = {
      isTitleHiddenByBlock: jest.fn().mockResolvedValue(false),
      loadReadyCaptionTracks: jest
        .fn()
        .mockResolvedValue(new Map([['title-1', [CAPTION_TRACK]]])),
    };
    execute = jest.fn().mockResolvedValue({ affected: 1 });
    const updateChain = {
      update: jest.fn(),
      set: jest.fn(),
      where: jest.fn(),
      execute,
    };
    updateChain.update.mockReturnValue(updateChain);
    updateChain.set.mockReturnValue(updateChain);
    updateChain.where.mockReturnValue(updateChain);
    manager = {
      upsert: jest.fn().mockResolvedValue(undefined),
      increment: jest.fn().mockResolvedValue(undefined),
      createQueryBuilder: jest.fn().mockReturnValue(updateChain),
    };
    dataSource = {
      transaction: jest
        .fn()
        .mockImplementation(
          (work: (transactionManager: EntityManager) => Promise<unknown>) =>
            work(manager as unknown as EntityManager),
        ),
    };
    service = new CinemaPlaybackService(
      dataSource as unknown as DataSource,
      titles as unknown as Repository<CinemaTitle>,
      progress as unknown as Repository<WatchProgress>,
      mux as unknown as MuxService,
      cardLoader as unknown as CinemaCardLoader,
    );
  });

  it('answers a title hidden by the Cinema block rule exactly as a missing one, for playback and progress', async () => {
    cardLoader.isTitleHiddenByBlock.mockResolvedValue(true);
    await expect(
      service.createMemberSession('viewer-1', 'title-1'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
    await expect(
      service.reportProgress('viewer-1', 'title-1', 90),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
    expect(cardLoader.isTitleHiddenByBlock).toHaveBeenCalledWith(
      'viewer-1',
      'title-1',
    );
    expect(mux.signPlaybackTokens).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('signs a member session with ready caption tracks and resume', async () => {
    await expect(
      service.createMemberSession('viewer-1', 'title-1'),
    ).resolves.toEqual({
      hlsUrl: expect.any(String),
      posterUrl: expect.any(String),
      storyboardUrl: expect.any(String),
      expiresAt: '2026-07-04T21:00:00.000Z',
      resumePositionSeconds: 120,
      durationSeconds: 7200,
      captionTracks: [CAPTION_TRACK],
      isPreview: false,
    });
    expect(progress.findOne).toHaveBeenCalledWith({
      where: { userId: 'viewer-1', titleId: 'title-1' },
    });
  });

  it('resumes a finished film from the start', async () => {
    progress.findOne.mockResolvedValueOnce({ positionSeconds: 7000 });
    await expect(
      service.createMemberSession('viewer-1', 'title-1'),
    ).resolves.toMatchObject({ resumePositionSeconds: 0 });
  });

  it('answers 404 for a taken-down title and 409 without a playback id', async () => {
    titles.findOne.mockResolvedValueOnce(
      makeTitle({ removedAt: new Date('2026-11-20T00:00:00Z') }),
    );
    await expect(
      service.createMemberSession('viewer-1', 'title-1'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
    titles.findOne.mockResolvedValueOnce(makeTitle({ muxPlaybackId: null }));
    await expect(
      service.createMemberSession('viewer-1', 'title-1'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_no_playable_asset', statusCode: 409 },
    });
    expect(mux.signPlaybackTokens).not.toHaveBeenCalled();
  });

  it('maps a signing failure to 502 cinema_mux_unavailable', async () => {
    mux.signPlaybackTokens.mockRejectedValueOnce(new Error('mux down'));
    await expect(
      service.createMemberSession('viewer-1', 'title-1'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_mux_unavailable', statusCode: 502 },
    });
  });

  it('rethrows a missing signing key unchanged instead of answering 502', async () => {
    const configError = new InternalServerErrorException(
      'Video service is not configured',
    );
    mux.signPlaybackTokens.mockRejectedValueOnce(configError);
    await expect(
      service.createMemberSession('viewer-1', 'title-1'),
    ).rejects.toBe(configError);
  });

  it('refuses a position past the duration plus 5 seconds with 422', async () => {
    await expect(
      service.reportProgress('viewer-1', 'title-1', 7206),
    ).rejects.toMatchObject({
      response: { code: 'cinema_progress_beyond_duration', statusCode: 422 },
    });
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('answers 404 for progress on an unpublished title', async () => {
    titles.findOne.mockResolvedValueOnce(makeTitle({ publishedAt: null }));
    await expect(
      service.reportProgress('viewer-1', 'title-1', 10),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
  });

  it('counts a view once at min(60, half the duration)', async () => {
    expect(viewCountThresholdSeconds(7200)).toBe(60);
    expect(viewCountThresholdSeconds(30)).toBe(15);
    expect(viewCountThresholdSeconds(null)).toBe(60);

    await expect(
      service.reportProgress('viewer-1', 'title-1', 59),
    ).resolves.toEqual({ positionSeconds: 59, viewCounted: false });
    expect(manager.upsert).toHaveBeenCalledWith(
      expect.anything(),
      { userId: 'viewer-1', titleId: 'title-1', positionSeconds: 59 },
      { conflictPaths: ['userId', 'titleId'] },
    );
    expect(execute).not.toHaveBeenCalled();

    await expect(
      service.reportProgress('viewer-1', 'title-1', 60),
    ).resolves.toEqual({ positionSeconds: 60, viewCounted: true });
    expect(manager.increment).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'title-1' },
      'viewCount',
      1,
    );

    execute.mockResolvedValueOnce({ affected: 0 });
    await expect(
      service.reportProgress('viewer-1', 'title-1', 90),
    ).resolves.toEqual({ positionSeconds: 90, viewCounted: false });
    expect(manager.increment).toHaveBeenCalledTimes(1);
  });

  it('previews a draft with no progress read and no view', async () => {
    titles.findOne.mockResolvedValueOnce(
      makeTitle({ status: TitleStatus.Draft, publishedAt: null }),
    );
    await expect(
      service.createPreviewSession('title-1'),
    ).resolves.toMatchObject({
      isPreview: true,
      resumePositionSeconds: 0,
      captionTracks: [CAPTION_TRACK],
    });
    expect(progress.findOne).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('refuses to sign a preview of a taken-down title with 409 cinema_title_removed (SEC-127)', async () => {
    titles.findOne.mockResolvedValueOnce(
      makeTitle({ removedAt: new Date('2026-11-20T00:00:00Z') }),
    );
    await expect(service.createPreviewSession('title-1')).rejects.toMatchObject(
      { response: { code: 'cinema_title_removed', statusCode: 409 } },
    );
    expect(mux.signPlaybackTokens).not.toHaveBeenCalled();
  });

  it('answers 404 for a missing preview title and 409 without a playback id', async () => {
    titles.findOne.mockResolvedValueOnce(null);
    await expect(service.createPreviewSession('title-9')).rejects.toMatchObject(
      { response: { code: 'cinema_title_not_found', statusCode: 404 } },
    );
    titles.findOne.mockResolvedValueOnce(makeTitle({ muxPlaybackId: null }));
    await expect(service.createPreviewSession('title-1')).rejects.toMatchObject(
      { response: { code: 'cinema_title_no_playable_asset', statusCode: 409 } },
    );
  });
});
