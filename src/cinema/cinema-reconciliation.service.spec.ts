import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CinemaCaptionAttachService } from './cinema-caption-attach.service';
import { revokeRemovedTitlePlayback } from './cinema-playback-revocation';
import { CinemaReconciliationService } from './cinema-reconciliation.service';
import { CinemaSubmissionVideoService } from './cinema-submission-video.service';
import { CinemaService } from './cinema.service';
import {
  CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';
import { MuxService } from './mux.service';

jest.mock('./cinema-playback-revocation', () => ({
  revokeRemovedTitlePlayback: jest.fn().mockResolvedValue('revoked'),
}));

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    kind: TitleKind.Film,
    title: 'My Film',
    description: null,
    coverImageUrl: null,
    status: TitleStatus.Processing,
    errorMessage: null,
    muxUploadId: 'up-1',
    muxAssetId: 'as-1',
    muxPlaybackId: null,
    pendingMuxUploadId: null,
    pendingMuxAssetId: null,
    lastIngestEventAt: new Date('2026-06-30T00:00:00Z'),
    durationSeconds: null,
    aspectRatio: null,
    publishedAt: null,
    viewCount: 0,
    slug: 'my-film',
    format: 'narrative',
    year: null,
    countries: [],
    spokenLanguages: [],
    directorStatement: null,
    moods: [],
    hasPhotosensitivityWarning: false,
    removedAt: null,
    removedReasonCode: null,
    removedNote: null,
    removedById: null,
    sourceSubmissionId: null,
    createdBy: null,
    createdAt: new Date('2026-06-30T00:00:00Z'),
    updatedAt: new Date('2026-06-30T00:00:00Z'),
    firstPublishedAt: null,
    ...overrides,
  };
}

describe('CinemaReconciliationService', () => {
  let service: CinemaReconciliationService;
  let titles: { find: jest.Mock; findOne: jest.Mock; update: jest.Mock };
  let cinema: {
    onUploadAssetCreated: jest.Mock;
    onAssetReady: jest.Mock;
    onAssetErrored: jest.Mock;
    onUploadFailed: jest.Mock;
    releaseWithdrawnTitleAssets: jest.Mock;
  };
  let submissionVideo: { sweepSubmissionVideos: jest.Mock };
  let mux: { getUpload: jest.Mock; getAsset: jest.Mock };
  let captions: { sweepPendingTracks: jest.Mock };
  let configValues: Record<string, string | undefined>;
  // The sweep is single-flighted across replicas by a Postgres advisory lock
  // (CNT-16) taken on a dedicated QueryRunner. `lockRunner.query` answers the
  // `pg_try_advisory_lock` probe; flip `isLockAvailable` to exercise the
  // "another replica is already sweeping" path.
  let isLockAvailable: boolean;
  let lockRunner: { connect: jest.Mock; query: jest.Mock; release: jest.Mock };

  beforeEach(async () => {
    isLockAvailable = true;
    lockRunner = {
      connect: jest.fn().mockResolvedValue(undefined),
      query: jest.fn((sql: string) =>
        sql.includes('pg_try_advisory_lock')
          ? Promise.resolve([{ locked: isLockAvailable }])
          : Promise.resolve([{ pg_advisory_unlock: true }]),
      ),
      release: jest.fn().mockResolvedValue(undefined),
    };
    titles = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    cinema = {
      onUploadAssetCreated: jest.fn(),
      onAssetReady: jest.fn(),
      onAssetErrored: jest.fn(),
      onUploadFailed: jest.fn(),
      releaseWithdrawnTitleAssets: jest.fn().mockResolvedValue(true),
    };
    submissionVideo = {
      sweepSubmissionVideos: jest.fn().mockResolvedValue(undefined),
    };
    mux = { getUpload: jest.fn(), getAsset: jest.fn() };
    captions = { sweepPendingTracks: jest.fn().mockResolvedValue(undefined) };
    configValues = { 'mux.tokenId': 'token' };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CinemaReconciliationService,
        { provide: getRepositoryToken(CinemaTitle), useValue: titles },
        { provide: CinemaService, useValue: cinema },
        { provide: MuxService, useValue: mux },
        { provide: CinemaCaptionAttachService, useValue: captions },
        {
          provide: ConfigService,
          useValue: { get: jest.fn((key: string) => configValues[key]) },
        },
        {
          provide: DataSource,
          useValue: { createQueryRunner: jest.fn(() => lockRunner) },
        },
        { provide: CinemaSubmissionVideoService, useValue: submissionVideo },
      ],
    }).compile();
    service = module.get(CinemaReconciliationService);
  });

  it('skips entirely when Mux is not configured', async () => {
    configValues = {};
    await service.reconcile();
    expect(titles.find).not.toHaveBeenCalled();
  });

  it('does not sweep when another replica holds the advisory lock', async () => {
    isLockAvailable = false;
    await service.reconcile();
    expect(titles.find).not.toHaveBeenCalled();
    // The runner is still returned to the pool, and no unlock is issued for a
    // lock this replica never took.
    expect(lockRunner.release).toHaveBeenCalled();
    expect(lockRunner.query).toHaveBeenCalledTimes(1);
  });

  it('releases the advisory lock and the runner after sweeping', async () => {
    await service.reconcile();
    expect(titles.find).toHaveBeenCalled();
    expect(lockRunner.query).toHaveBeenCalledWith(
      expect.stringContaining('pg_advisory_unlock'),
      expect.anything(),
    );
    expect(lockRunner.release).toHaveBeenCalled();
  });

  it('sweeps pending caption tracks once while holding the lock', async () => {
    await service.reconcile();
    expect(captions.sweepPendingTracks).toHaveBeenCalledTimes(1);
    const lockCallOrders = lockRunner.query.mock.invocationCallOrder;
    const sweepOrder = captions.sweepPendingTracks.mock.invocationCallOrder[0]!;
    // First query takes the lock, the last one releases it.
    expect(lockCallOrders[0]).toBeLessThan(sweepOrder);
    expect(lockCallOrders[lockCallOrders.length - 1]).toBeGreaterThan(
      sweepOrder,
    );
    // The caption sweep runs after the title sweep.
    expect(titles.find.mock.invocationCallOrder[0]).toBeLessThan(sweepOrder);
  });

  it('does not sweep captions when another replica holds the lock', async () => {
    isLockAvailable = false;
    await service.reconcile();
    expect(captions.sweepPendingTracks).not.toHaveBeenCalled();
  });

  it('logs a caption sweep failure and still releases the lock', async () => {
    const errorLog = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    captions.sweepPendingTracks.mockRejectedValue(new Error('db down'));
    await expect(service.reconcile()).resolves.toBeUndefined();
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining('cinema-reconciliation-captions failed'),
    );
    expect(lockRunner.query).toHaveBeenCalledWith(
      expect.stringContaining('pg_advisory_unlock'),
      expect.anything(),
    );
    errorLog.mockRestore();
  });

  it('cuts stuck titles on last_ingest_event_at, not updated_at', async () => {
    // A view-count increment bumps updated_at; cutting on it would reset the
    // stale clock and hide a genuinely stuck title. The sweep must filter on
    // last_ingest_event_at instead.
    await service.reconcile();
    const where = (
      titles.find.mock.calls as [{ where?: Record<string, unknown>[] }][]
    )[0]![0].where;
    expect(Array.isArray(where)).toBe(true);
    for (const clause of where ?? []) {
      expect(clause).toHaveProperty('lastIngestEventAt');
      expect(clause).not.toHaveProperty('updatedAt');
    }
  });

  it('promotes a stuck upload whose asset now exists', async () => {
    titles.find.mockResolvedValue([
      makeTitle({ status: TitleStatus.AwaitingUpload, muxAssetId: null }),
    ]);
    mux.getUpload.mockResolvedValue({
      status: 'asset_created',
      assetId: 'as-9',
    });
    mux.getAsset.mockResolvedValue({
      status: 'preparing',
      playbackId: null,
      durationSeconds: null,
      aspectRatio: null,
      errorMessage: null,
      hasVideoTrack: false,
    });
    await service.reconcile();
    expect(cinema.onUploadAssetCreated).toHaveBeenCalledWith('up-1', 'as-9');
  });

  it('fails a stuck upload that errored at Mux', async () => {
    titles.find.mockResolvedValue([
      makeTitle({ status: TitleStatus.AwaitingUpload, muxAssetId: null }),
    ]);
    mux.getUpload.mockResolvedValue({ status: 'errored', assetId: null });
    await service.reconcile();
    expect(cinema.onUploadFailed).toHaveBeenCalledWith(
      'up-1',
      'upload errored',
    );
    expect(mux.getAsset).not.toHaveBeenCalled();
  });

  it('readies a stuck processing title whose asset is ready', async () => {
    titles.find.mockResolvedValue([makeTitle()]);
    mux.getAsset.mockResolvedValue({
      status: 'ready',
      playbackId: 'pb-9',
      durationSeconds: 5400,
      aspectRatio: '16:9',
      errorMessage: null,
      hasVideoTrack: true,
    });
    await service.reconcile();
    expect(cinema.onAssetReady).toHaveBeenCalledWith('as-1', {
      playbackId: 'pb-9',
      durationSeconds: 5400,
      aspectRatio: '16:9',
      hasVideoTrack: true,
    });
  });

  it('fails a stuck processing title whose asset errored', async () => {
    titles.find.mockResolvedValue([makeTitle()]);
    mux.getAsset.mockResolvedValue({
      status: 'errored',
      playbackId: null,
      durationSeconds: null,
      aspectRatio: null,
      errorMessage: 'bad codec',
      hasVideoTrack: false,
    });
    await service.reconcile();
    expect(cinema.onAssetErrored).toHaveBeenCalledWith('as-1', 'bad codec');
  });

  it('polls pending replacement assets on ready titles', async () => {
    titles.find.mockResolvedValue([
      makeTitle({
        status: TitleStatus.Ready,
        muxPlaybackId: 'pb-1',
        pendingMuxUploadId: 'up-2',
        pendingMuxAssetId: 'as-2',
      }),
    ]);
    mux.getAsset.mockResolvedValue({
      status: 'ready',
      playbackId: 'pb-2',
      durationSeconds: 6000,
      aspectRatio: '4:3',
      errorMessage: null,
      hasVideoTrack: true,
    });
    await service.reconcile();
    expect(cinema.onAssetReady).toHaveBeenCalledWith('as-2', {
      playbackId: 'pb-2',
      durationSeconds: 6000,
      aspectRatio: '4:3',
      hasVideoTrack: true,
    });
  });

  it('continues with the next title when one fails', async () => {
    titles.find.mockResolvedValue([
      makeTitle({ id: 'title-1' }),
      makeTitle({ id: 'title-2', muxAssetId: 'as-2' }),
    ]);
    mux.getAsset
      .mockRejectedValueOnce(new Error('mux down'))
      .mockResolvedValueOnce({
        status: 'ready',
        playbackId: 'pb-2',
        durationSeconds: 100,
        aspectRatio: null,
        errorMessage: null,
        hasVideoTrack: true,
      });
    await service.reconcile();
    expect(cinema.onAssetReady).toHaveBeenCalledWith('as-2', {
      playbackId: 'pb-2',
      durationSeconds: 100,
      aspectRatio: null,
      hasVideoTrack: true,
    });
  });

  describe('submission videos and withdrawn title assets (C8.3)', () => {
    // The stuck-title sweep reads first; the withdrawn-title sweep reads the
    // titles a second time.
    const withdrawnTitleQuery = () =>
      (
        titles.find.mock.calls as [
          {
            where?: Record<string, unknown>[];
            select?: unknown;
            order?: unknown;
            take?: number;
          },
        ][]
      )[1]![0];

    it('sweeps submission videos and withdrawn title assets inside the lock', async () => {
      titles.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'title-1' }]);
      await service.reconcile();
      expect(submissionVideo.sweepSubmissionVideos).toHaveBeenCalledTimes(1);
      expect(cinema.releaseWithdrawnTitleAssets).toHaveBeenCalledWith(
        'title-1',
      );
      const lockCallOrders = lockRunner.query.mock.invocationCallOrder;
      const unlockOrder = lockCallOrders[lockCallOrders.length - 1]!;
      const captionOrder =
        captions.sweepPendingTracks.mock.invocationCallOrder[0]!;
      const submissionOrder =
        submissionVideo.sweepSubmissionVideos.mock.invocationCallOrder[0]!;
      const releaseOrder =
        cinema.releaseWithdrawnTitleAssets.mock.invocationCallOrder[0]!;
      expect(lockCallOrders[0]).toBeLessThan(captionOrder);
      expect(captionOrder).toBeLessThan(submissionOrder);
      expect(submissionOrder).toBeLessThan(releaseOrder);
      expect(releaseOrder).toBeLessThan(unlockOrder);
    });

    it('reads only titles withdrawn by their filmmaker that still hold an asset', async () => {
      await service.reconcile();
      const query = withdrawnTitleQuery();
      expect(query.where).toHaveLength(3);
      for (const clause of query.where ?? []) {
        expect(clause).toMatchObject({
          removedReasonCode: 'filmmaker_withdrawn',
        });
      }
      expect(query.where?.[0]).toHaveProperty('muxAssetId');
      expect(query.where?.[1]).toHaveProperty('pendingMuxAssetId');
      expect(query.where?.[2]).toHaveProperty('pendingMuxUploadId');
      expect(query.order).toEqual({
        updatedAt: { direction: 'ASC', nulls: 'FIRST' },
        id: 'ASC',
      });
      expect(query.take).toBe(200);
    });

    it('moves a withdrawn title whose release failed to the back of the order', async () => {
      titles.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: 'title-1' },
          { id: 'title-2' },
          { id: 'title-3' },
        ]);
      cinema.releaseWithdrawnTitleAssets
        .mockResolvedValueOnce(false)
        .mockResolvedValueOnce(true)
        .mockRejectedValueOnce(new Error('unexpected'));
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      await service.reconcile();
      expect(titles.update).toHaveBeenCalledTimes(2);
      expect(titles.update).toHaveBeenCalledWith(
        { id: 'title-1' },
        { updatedAt: expect.any(Date) as Date },
      );
      expect(titles.update).toHaveBeenCalledWith(
        { id: 'title-3' },
        { updatedAt: expect.any(Date) as Date },
      );
      expect(titles.update).not.toHaveBeenCalledWith(
        { id: 'title-2' },
        expect.anything(),
      );
      warn.mockRestore();
    });

    it('runs every later sweep when the stuck title read fails', async () => {
      const errorLog = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      titles.find
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValueOnce([{ id: 'title-1' }]);
      await expect(service.reconcile()).resolves.toBeUndefined();
      expect(captions.sweepPendingTracks).toHaveBeenCalledTimes(1);
      expect(submissionVideo.sweepSubmissionVideos).toHaveBeenCalledTimes(1);
      expect(cinema.releaseWithdrawnTitleAssets).toHaveBeenCalledWith(
        'title-1',
      );
      expect(errorLog).toHaveBeenCalledWith(
        expect.stringContaining('cinema-reconciliation-stuck-titles failed'),
      );
      expect(lockRunner.query).toHaveBeenCalledWith(
        expect.stringContaining('pg_advisory_unlock'),
        expect.anything(),
      );
      errorLog.mockRestore();
    });

    it('keeps the title sweep running when the submission sweep throws', async () => {
      const errorLog = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      submissionVideo.sweepSubmissionVideos.mockRejectedValue(
        Object.assign(new Error('https://storage.mux.example/upload?sig=1'), {
          status: 500,
        }),
      );
      titles.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'title-1' }]);
      await expect(service.reconcile()).resolves.toBeUndefined();
      expect(cinema.releaseWithdrawnTitleAssets).toHaveBeenCalledWith(
        'title-1',
      );
      expect(errorLog).toHaveBeenCalledWith(
        expect.stringContaining(
          'cinema-reconciliation-submission-videos failed',
        ),
      );
      expect(JSON.stringify(errorLog.mock.calls)).not.toContain('https://');
      expect(lockRunner.query).toHaveBeenCalledWith(
        expect.stringContaining('pg_advisory_unlock'),
        expect.anything(),
      );
      errorLog.mockRestore();
    });

    it("retries a withdrawn title's assets", async () => {
      titles.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'title-1' }, { id: 'title-2' }]);
      cinema.releaseWithdrawnTitleAssets
        .mockRejectedValueOnce(new Error('unexpected'))
        .mockResolvedValueOnce(true);
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      await service.reconcile();
      expect(cinema.releaseWithdrawnTitleAssets).toHaveBeenCalledWith(
        'title-1',
      );
      expect(cinema.releaseWithdrawnTitleAssets).toHaveBeenCalledWith(
        'title-2',
      );
      warn.mockRestore();
    });

    it('runs neither new sweep when another replica holds the lock', async () => {
      isLockAvailable = false;
      await service.reconcile();
      expect(submissionVideo.sweepSubmissionVideos).not.toHaveBeenCalled();
      expect(cinema.releaseWithdrawnTitleAssets).not.toHaveBeenCalled();
    });
  });

  describe('taken down title playback ids (SEC-127)', () => {
    const revoke = revokeRemovedTitlePlayback as jest.Mock;

    // Stuck titles, withdrawn titles, then taken down titles.
    const removedTitleQuery = () =>
      (
        titles.find.mock.calls as [
          {
            where?: Record<string, unknown>;
            order?: unknown;
            take?: number;
          },
        ][]
      )[2]![0];

    beforeEach(() => {
      revoke.mockReset().mockResolvedValue('revoked');
    });

    it('reads taken down titles that still hold a playback id and an asset', async () => {
      await service.reconcile();
      const query = removedTitleQuery();
      expect(query.where).toHaveProperty('removedAt');
      expect(query.where).toHaveProperty('muxPlaybackId');
      expect(query.where).toHaveProperty('muxAssetId');
      expect(query.order).toEqual({
        updatedAt: { direction: 'ASC', nulls: 'FIRST' },
        id: 'ASC',
      });
      expect(query.take).toBe(200);
    });

    it('revokes each one and moves a failing title to the back of the order', async () => {
      titles.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'title-1' }, { id: 'title-2' }]);
      revoke
        .mockRejectedValueOnce(
          Object.assign(new Error('down'), { status: 503 }),
        )
        .mockResolvedValueOnce('revoked');
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      await service.reconcile();
      expect(revoke).toHaveBeenCalledWith(expect.anything(), mux, 'title-1');
      expect(revoke).toHaveBeenCalledWith(expect.anything(), mux, 'title-2');
      expect(titles.update).toHaveBeenCalledTimes(1);
      expect(titles.update).toHaveBeenCalledWith(
        { id: 'title-1' },
        { updatedAt: expect.any(Date) as Date },
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('taken down title title-1'),
      );
      warn.mockRestore();
    });

    it('does not revoke when another replica holds the lock', async () => {
      isLockAvailable = false;
      await service.reconcile();
      expect(revoke).not.toHaveBeenCalled();
    });
  });

  describe('refreshTitle', () => {
    it('answers cinema_title_not_found for an unknown title', async () => {
      titles.findOne.mockResolvedValue(null);
      await expect(service.refreshTitle('nope')).rejects.toMatchObject({
        response: { code: 'cinema_title_not_found', statusCode: 404 },
      });
    });

    it('refreshes state and resolves undefined', async () => {
      titles.findOne.mockResolvedValueOnce(makeTitle());
      mux.getAsset.mockResolvedValue({
        status: 'ready',
        playbackId: 'pb-9',
        durationSeconds: 5400,
        aspectRatio: '16:9',
        errorMessage: null,
        hasVideoTrack: true,
      });
      await expect(service.refreshTitle('title-1')).resolves.toBeUndefined();
      expect(cinema.onAssetReady).toHaveBeenCalledWith('as-1', {
        playbackId: 'pb-9',
        durationSeconds: 5400,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(titles.findOne).toHaveBeenCalledTimes(1);
    });
  });
});
