import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { FindOperator } from 'typeorm';
import {
  CinemaSubmissionVideoService,
  describeMuxFailure,
} from './cinema-submission-video.service';
import { CinemaSubmission } from './entities/cinema-submission.entity';
import { MuxService } from './mux.service';

const NOW = new Date('2026-12-02T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const CREATED_AT = new Date('2026-12-01T09:00:00.000Z');

function makeSubmission(
  overrides: Partial<CinemaSubmission> = {},
): CinemaSubmission {
  return {
    id: 'submission-1',
    submitterUserId: 'user-1',
    personaId: null,
    openCallId: null,
    status: 'received',
    title: 'Night Swim',
    originalTitle: null,
    directorName: 'Ana Souza',
    year: 2025,
    runtimeMinutes: 14,
    country: 'PT',
    language: 'pt',
    format: 'narrative',
    synopsis: 'Two friends and a lake.',
    statement: null,
    contentNotes: [],
    captionAvailability: 'have',
    captionLanguages: [],
    posterKey: null,
    screenerUrl: null,
    notes: null,
    rightsConfirmedAt: CREATED_AT,
    termsVersion: 'cinema-screening-2026-11',
    decidedById: null,
    decidedAt: null,
    decisionNote: null,
    createdTitleId: null,
    videoStatus: 'awaiting_upload',
    videoFailureReason: null,
    muxUploadId: 'upload-1',
    muxAssetId: null,
    muxPlaybackId: null,
    replacedMuxAssetId: null,
    videoDurationSeconds: null,
    videoAspectRatio: null,
    videoLastEventAt: CREATED_AT,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

type UpdateCall = {
  changes: Record<string, unknown>;
  where: string;
  parameters: Record<string, unknown>;
};

type FindOptions = {
  where: Record<string, unknown> | Record<string, unknown>[];
};

describe('CinemaSubmissionVideoService', () => {
  let service: CinemaSubmissionVideoService;
  // The rows `findOne` answers from; conditional updates are recorded, and
  // each answers the next `affected` value (1 by default).
  let rows: CinemaSubmission[];
  let updateCalls: UpdateCall[];
  let affectedResults: number[];
  let submissions: {
    findOne: jest.Mock;
    find: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let mux: {
    getUpload: jest.Mock;
    getAsset: jest.Mock;
    deleteAsset: jest.Mock;
    cancelDirectUpload: jest.Mock;
  };
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  const lastUpdate = (): Record<string, unknown> =>
    updateCalls[updateCalls.length - 1]!.changes;
  const allChanges = (): Record<string, unknown>[] =>
    updateCalls.map((call) => call.changes);

  // The sweep reads its five steps in order: expired uploads, stuck
  // processing, closed submissions, replaced files, failed files.
  const sweepFinds = (steps: {
    expired?: CinemaSubmission[];
    stuck?: CinemaSubmission[];
    closed?: CinemaSubmission[];
    replaced?: CinemaSubmission[];
    failed?: CinemaSubmission[];
  }): void => {
    submissions.find
      .mockResolvedValueOnce(steps.expired ?? [])
      .mockResolvedValueOnce(steps.stuck ?? [])
      .mockResolvedValueOnce(steps.closed ?? [])
      .mockResolvedValueOnce(steps.replaced ?? [])
      .mockResolvedValueOnce(steps.failed ?? []);
  };
  const findWhere = (callIndex: number): Record<string, unknown>[] => {
    const options = (submissions.find.mock.calls as [FindOptions][])[
      callIndex
    ]![0];
    return Array.isArray(options.where) ? options.where : [options.where];
  };

  beforeEach(async () => {
    rows = [];
    updateCalls = [];
    affectedResults = [];
    submissions = {
      findOne: jest.fn((options: FindOptions) => {
        const where = options.where as Record<string, unknown>;
        const match = rows.find((row) =>
          Object.entries(where).every(
            ([column, value]) =>
              row[column as keyof CinemaSubmission] === value,
          ),
        );
        return Promise.resolve(match ?? null);
      }),
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(() => {
        const call: UpdateCall = { changes: {}, where: '', parameters: {} };
        const builder = {
          update: () => builder,
          set: (changes: Record<string, unknown>) => {
            call.changes = changes;
            return builder;
          },
          where: (sql: string, parameters: Record<string, unknown>) => {
            call.where = sql;
            call.parameters = parameters;
            return builder;
          },
          execute: () => {
            updateCalls.push(call);
            return Promise.resolve({ affected: affectedResults.shift() ?? 1 });
          },
        };
        return builder;
      }),
    };
    mux = {
      getUpload: jest
        .fn()
        .mockResolvedValue({ status: 'waiting', assetId: null }),
      getAsset: jest.fn(),
      deleteAsset: jest.fn().mockResolvedValue(undefined),
      cancelDirectUpload: jest.fn().mockResolvedValue(undefined),
    };
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CinemaSubmissionVideoService,
        {
          provide: getRepositoryToken(CinemaSubmission),
          useValue: submissions,
        },
        { provide: MuxService, useValue: mux },
      ],
    }).compile();
    service = module.get(CinemaSubmissionVideoService);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  describe('describeMuxFailure', () => {
    it('names the error class and status, never the message', () => {
      const failure = Object.assign(
        new Error('https://storage.mux.example/upload?sig=1'),
        { status: 500 },
      );
      failure.name = 'InternalServerError';
      expect(describeMuxFailure(failure)).toBe(
        'InternalServerError status 500',
      );
    });

    it('names a plain error and a thrown non-error', () => {
      expect(describeMuxFailure(new TypeError('secret'))).toBe('TypeError');
      expect(describeMuxFailure('https://storage.mux.example')).toBe(
        'NonErrorThrown',
      );
      const oddName = new Error('x');
      oddName.name = 'see https://storage.mux.example';
      expect(describeMuxFailure(oddName)).toBe('Error');
    });
  });

  describe('webhook transitions', () => {
    it('moves awaiting_upload to processing on asset_created', async () => {
      rows = [makeSubmission()];
      await service.onUploadAssetCreated('upload-1', 'asset-1');
      expect(updateCalls).toHaveLength(1);
      expect(lastUpdate()).toMatchObject({
        muxAssetId: 'asset-1',
        videoStatus: 'processing',
      });
      expect(typeof lastUpdate().videoLastEventAt).toBe('function');
      expect(updateCalls[0]!.where).toContain('"mux_upload_id" = :matchValue');
      expect(updateCalls[0]!.where).toContain(
        '"video_status" IN (:...fromVideoStatuses)',
      );
      expect(updateCalls[0]!.where).toContain('"status" IN (:...openStatuses)');
      expect(updateCalls[0]!.parameters).toEqual({
        matchValue: 'upload-1',
        fromVideoStatuses: ['awaiting_upload'],
        openStatuses: ['received', 'in_review'],
      });
    });

    it('changes nothing on a replayed asset_created', async () => {
      rows = [makeSubmission({ videoStatus: 'processing' })];
      affectedResults = [0];
      await service.onUploadAssetCreated('upload-1', 'asset-1');
      expect(updateCalls).toHaveLength(1);
      expect(mux.deleteAsset).not.toHaveBeenCalled();
      expect(mux.cancelDirectUpload).not.toHaveBeenCalled();
      expect(mux.getUpload).not.toHaveBeenCalled();
    });

    it('ignores an id that matches no submission', async () => {
      await service.onUploadAssetCreated('upload-x', 'asset-x');
      await service.onAssetReady('asset-x', {
        playbackId: 'playback-x',
        durationSeconds: 60,
        aspectRatio: null,
        hasVideoTrack: true,
      });
      await service.onAssetErrored('asset-x');
      await service.onUploadFailed('upload-x');
      expect(updateCalls).toHaveLength(0);
    });

    it('deletes the too-long asset and stores cinema_video_too_long', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 14401,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-1');
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_too_long',
        muxAssetId: null,
        muxUploadId: null,
        muxPlaybackId: null,
      });
      expect(updateCalls[0]!.parameters).toMatchObject({
        matchValue: 'asset-1',
        fromVideoStatuses: ['processing'],
      });
    });

    it('accepts a file of exactly 4 hours', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 14400,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(mux.deleteAsset).not.toHaveBeenCalled();
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'ready',
        videoFailureReason: null,
        muxPlaybackId: 'playback-1',
        videoDurationSeconds: 14400,
        videoAspectRatio: '16:9',
      });
    });

    it('accepts a file whose duration Mux did not report', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: null,
        aspectRatio: null,
        hasVideoTrack: true,
      });
      expect(lastUpdate()).toMatchObject({ videoStatus: 'ready' });
    });

    it('keeps the asset id when deleting a too-long asset fails', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      mux.deleteAsset.mockRejectedValue(
        Object.assign(new Error('https://api.mux.example/assets'), {
          status: 503,
        }),
      );
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 20000,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_too_long',
      });
      expect(lastUpdate()).not.toHaveProperty('muxAssetId');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('https://');
      expect(JSON.stringify(warnSpy.mock.calls)).toContain('submission-1');
    });

    it('deletes an asset with no video track and stores cinema_video_no_picture', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 180,
        aspectRatio: null,
        hasVideoTrack: false,
      });
      expect(mux.getAsset).not.toHaveBeenCalled();
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-1');
      expect(updateCalls).toHaveLength(1);
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_no_picture',
        muxAssetId: null,
        muxUploadId: null,
        muxPlaybackId: null,
      });
      expect(lastUpdate()).not.toHaveProperty('videoDurationSeconds');
      expect(updateCalls[0]!.parameters).toMatchObject({
        matchValue: 'asset-1',
        fromVideoStatuses: ['processing'],
      });
    });

    it('keeps the asset id when deleting a no-picture asset fails', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      mux.deleteAsset.mockRejectedValue(
        Object.assign(new Error('https://api.mux.example/assets'), {
          status: 503,
        }),
      );
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 180,
        aspectRatio: null,
        hasVideoTrack: false,
      });
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_no_picture',
      });
      expect(lastUpdate()).not.toHaveProperty('muxAssetId');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('https://');
    });

    it('readies a file with a video track and a normal duration', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 900,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(mux.getAsset).not.toHaveBeenCalled();
      expect(mux.deleteAsset).not.toHaveBeenCalled();
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'ready',
        videoFailureReason: null,
        muxPlaybackId: 'playback-1',
        videoDurationSeconds: 900,
      });
    });

    it('reads the track list from Mux when the event did not carry it', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      mux.getAsset.mockResolvedValueOnce({
        status: 'ready',
        playbackId: 'playback-1',
        durationSeconds: 180,
        aspectRatio: null,
        errorMessage: null,
        hasVideoTrack: false,
      });
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 180,
        aspectRatio: null,
        hasVideoTrack: null,
      });
      expect(mux.getAsset).toHaveBeenCalledWith('asset-1');
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-1');
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_no_picture',
      });
    });

    it('readies a file once Mux confirms the video track the event left out', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      mux.getAsset.mockResolvedValueOnce({
        status: 'ready',
        playbackId: 'playback-1',
        durationSeconds: 900,
        aspectRatio: '16:9',
        errorMessage: null,
        hasVideoTrack: true,
      });
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 900,
        aspectRatio: '16:9',
        hasVideoTrack: null,
      });
      expect(mux.deleteAsset).not.toHaveBeenCalled();
      expect(lastUpdate()).toMatchObject({ videoStatus: 'ready' });
    });

    it('leaves the file processing when the track list is unknown and Mux no longer knows the asset', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      mux.getAsset.mockRejectedValueOnce(
        Object.assign(new Error('not found'), { status: 404 }),
      );
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 900,
        aspectRatio: '16:9',
        hasVideoTrack: null,
      });
      expect(mux.deleteAsset).not.toHaveBeenCalled();
      expect(updateCalls).toHaveLength(0);
    });

    it('rethrows when the track list is unknown and Mux cannot be reached', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      mux.getAsset.mockRejectedValueOnce(
        Object.assign(new Error('mux down'), { status: 503 }),
      );
      await expect(
        service.onAssetReady('asset-1', {
          playbackId: 'playback-1',
          durationSeconds: 900,
          aspectRatio: '16:9',
          hasVideoTrack: null,
        }),
      ).rejects.toMatchObject({ status: 503 });
      expect(updateCalls).toHaveLength(0);
    });

    it('fails a stuck file whose polled asset has no video track', async () => {
      const stuckRow = makeSubmission({
        videoStatus: 'processing',
        muxAssetId: 'asset-1',
        videoLastEventAt: new Date(NOW.getTime() - 16 * 60 * 1000),
      });
      rows = [stuckRow];
      sweepFinds({ stuck: [stuckRow] });
      mux.getAsset.mockResolvedValueOnce({
        status: 'ready',
        playbackId: 'playback-1',
        durationSeconds: 180,
        aspectRatio: null,
        errorMessage: null,
        hasVideoTrack: false,
      });
      await service.sweepSubmissionVideos(NOW);
      expect(mux.getAsset).toHaveBeenCalledTimes(1);
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-1');
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_no_picture',
      });
    });

    it('deletes the replaced asset once the new file is ready', async () => {
      rows = [
        makeSubmission({
          videoStatus: 'processing',
          muxAssetId: 'asset-2',
          replacedMuxAssetId: 'asset-old',
        }),
      ];
      await service.onAssetReady('asset-2', {
        playbackId: 'playback-2',
        durationSeconds: 900,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(updateCalls[0]!.changes).toMatchObject({ videoStatus: 'ready' });
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-old');
      expect(lastUpdate()).toEqual({ replacedMuxAssetId: null });
      expect(updateCalls[1]!.parameters).toEqual({
        submissionId: 'submission-1',
        replacedAssetId: 'asset-old',
      });
    });

    it('keeps the replaced asset when another delivery already readied the file', async () => {
      rows = [
        makeSubmission({
          videoStatus: 'processing',
          muxAssetId: 'asset-2',
          replacedMuxAssetId: 'asset-old',
        }),
      ];
      affectedResults = [0];
      await service.onAssetReady('asset-2', {
        playbackId: 'playback-2',
        durationSeconds: 900,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(mux.deleteAsset).not.toHaveBeenCalled();
      expect(updateCalls).toHaveLength(1);
    });

    it('fails a processing file Mux could not read and deletes its asset', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      await service.onAssetErrored('asset-1');
      expect(updateCalls[0]!.changes).toMatchObject({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_processing_failed',
      });
      expect(updateCalls[0]!.parameters).toMatchObject({
        fromVideoStatuses: ['awaiting_upload', 'processing'],
      });
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-1');
      expect(lastUpdate()).toEqual({ muxAssetId: null });
    });

    it('ignores an errored event for a ready file', async () => {
      rows = [
        makeSubmission({
          videoStatus: 'ready',
          muxAssetId: 'asset-1',
          muxPlaybackId: 'playback-1',
        }),
      ];
      await service.onAssetErrored('asset-1');
      expect(updateCalls).toHaveLength(0);
      expect(mux.deleteAsset).not.toHaveBeenCalled();
    });

    it('fails an upload that Mux cancelled', async () => {
      rows = [makeSubmission()];
      await service.onUploadFailed('upload-1');
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_upload_failed',
      });
      expect(updateCalls[0]!.parameters).toMatchObject({
        matchValue: 'upload-1',
        fromVideoStatuses: ['awaiting_upload'],
      });
    });

    it('leaves a processing file alone on a late upload failure', async () => {
      rows = [
        makeSubmission({ videoStatus: 'processing', muxAssetId: 'asset-1' }),
      ];
      await service.onUploadFailed('upload-1');
      expect(updateCalls).toHaveLength(0);
    });

    it('releases the file of a declined submission instead of readying it', async () => {
      rows = [
        makeSubmission({
          status: 'declined',
          videoStatus: 'processing',
          muxAssetId: 'asset-1',
        }),
      ];
      mux.getUpload.mockResolvedValue({
        status: 'asset_created',
        assetId: 'asset-1',
      });
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 900,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(mux.cancelDirectUpload).toHaveBeenCalledWith('upload-1');
      expect(mux.deleteAsset).toHaveBeenCalledTimes(1);
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-1');
      expect(allChanges()).toEqual(
        expect.arrayContaining([
          { muxUploadId: null },
          { muxAssetId: null, muxPlaybackId: null },
          expect.objectContaining({ videoStatus: 'none' }),
        ]),
      );
      for (const changes of allChanges()) {
        expect(changes.videoStatus).not.toBe('ready');
      }
    });

    it('records then deletes an asset created for a withdrawn submission', async () => {
      rows = [makeSubmission({ status: 'withdrawn' })];
      mux.getUpload.mockResolvedValue({
        status: 'asset_created',
        assetId: 'asset-1',
      });
      await service.onUploadAssetCreated('upload-1', 'asset-1');
      expect(updateCalls[0]!.changes).toMatchObject({ muxAssetId: 'asset-1' });
      expect(updateCalls[0]!.where).toContain('"mux_asset_id" IS NULL');
      expect(mux.cancelDirectUpload).toHaveBeenCalledWith('upload-1');
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-1');
      for (const changes of allChanges()) {
        expect(changes.videoStatus).not.toBe('processing');
      }
    });

    it('does nothing for an accepted submission', async () => {
      rows = [
        makeSubmission({
          status: 'accepted',
          videoStatus: 'processing',
          muxAssetId: 'asset-1',
        }),
      ];
      await service.onAssetReady('asset-1', {
        playbackId: 'playback-1',
        durationSeconds: 900,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      await service.onAssetErrored('asset-1');
      expect(updateCalls).toHaveLength(0);
      expect(mux.deleteAsset).not.toHaveBeenCalled();
      expect(mux.cancelDirectUpload).not.toHaveBeenCalled();
    });
  });

  describe('releaseClosedSubmissionVideo', () => {
    it('keeps an id whose deletion failed and leaves the status for the sweep', async () => {
      rows = [
        makeSubmission({
          status: 'withdrawn',
          videoStatus: 'ready',
          muxUploadId: null,
          muxAssetId: 'asset-1',
          muxPlaybackId: 'playback-1',
        }),
      ];
      mux.deleteAsset.mockRejectedValue(
        Object.assign(new Error('https://api.mux.example'), { status: 500 }),
      );
      await expect(
        service.releaseClosedSubmissionVideo('submission-1'),
      ).resolves.toBeUndefined();
      expect(allChanges()).not.toContainEqual({
        muxAssetId: null,
        muxPlaybackId: null,
      });
      // Status stays for sweep step 3; the row moves to the back of the order.
      expect(allChanges().map((changes) => changes.videoStatus)).not.toContain(
        'none',
      );
      expect(updateCalls).toHaveLength(1);
      expect(Object.keys(lastUpdate())).toEqual(['videoLastEventAt']);
      expect(updateCalls[0]!.where).toContain('NOT ("status" IN');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('https://');
    });

    it("sets 'none' only through an update that requires every id to be null", async () => {
      rows = [
        makeSubmission({
          status: 'declined',
          videoStatus: 'failed',
          muxUploadId: null,
        }),
      ];
      await service.releaseClosedSubmissionVideo('submission-1');
      const noneUpdate = updateCalls.find(
        (call) => call.changes.videoStatus === 'none',
      );
      expect(noneUpdate?.where).toContain('"mux_upload_id" IS NULL');
      expect(noneUpdate?.where).toContain('"mux_asset_id" IS NULL');
      expect(noneUpdate?.where).toContain('"replaced_mux_asset_id" IS NULL');
    });

    it('never throws when the row cannot be read', async () => {
      submissions.findOne.mockRejectedValueOnce(new Error('db down'));
      await expect(
        service.releaseClosedSubmissionVideo('submission-1'),
      ).resolves.toBeUndefined();
    });

    it('releases nothing on an open submission', async () => {
      rows = [makeSubmission({ muxAssetId: 'asset-1' })];
      await service.releaseClosedSubmissionVideo('submission-1');
      expect(mux.cancelDirectUpload).not.toHaveBeenCalled();
      expect(mux.deleteAsset).not.toHaveBeenCalled();
      expect(updateCalls).toHaveLength(0);
    });
  });

  describe('cancelUploadAndDeleteItsAsset', () => {
    it('cancels the upload and deletes an asset it produced', async () => {
      mux.getUpload.mockResolvedValue({
        status: 'asset_created',
        assetId: 'asset-late',
      });
      await expect(
        service.cancelUploadAndDeleteItsAsset('submission-1', 'upload-1', [
          null,
          'asset-old',
        ]),
      ).resolves.toBe(true);
      expect(mux.cancelDirectUpload).toHaveBeenCalledWith('upload-1');
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-late');
      expect(updateCalls).toHaveLength(0);
    });

    it('leaves an asset the row holds to its own release', async () => {
      mux.getUpload.mockResolvedValue({
        status: 'asset_created',
        assetId: 'asset-old',
      });
      await expect(
        service.cancelUploadAndDeleteItsAsset('submission-1', 'upload-1', [
          null,
          'asset-old',
        ]),
      ).resolves.toBe(true);
      expect(mux.deleteAsset).not.toHaveBeenCalled();
    });

    it('counts an upload Mux no longer knows as gone', async () => {
      mux.getUpload.mockRejectedValue(
        Object.assign(new Error('not found'), { status: 404 }),
      );
      await expect(
        service.cancelUploadAndDeleteItsAsset('submission-1', 'upload-1', []),
      ).resolves.toBe(true);
    });

    it.each([
      ['the cancel fails', 'cancel'],
      ['the upload cannot be read', 'read'],
      ['the produced asset cannot be deleted', 'delete'],
    ] as const)(
      'answers false and logs no URL when %s',
      async (_case, step) => {
        const failure = Object.assign(
          new Error('https://storage.mux.example/upload?sig=1'),
          { status: 503 },
        );
        mux.getUpload.mockResolvedValue({
          status: 'asset_created',
          assetId: 'asset-late',
        });
        if (step === 'cancel') {
          mux.cancelDirectUpload.mockRejectedValue(failure);
        } else if (step === 'read') {
          mux.getUpload.mockRejectedValue(failure);
        } else {
          mux.deleteAsset.mockRejectedValue(failure);
        }
        await expect(
          service.cancelUploadAndDeleteItsAsset('submission-1', 'upload-1', []),
        ).resolves.toBe(false);
        expect(updateCalls).toHaveLength(0);
        expect(warnSpy).toHaveBeenCalledWith(
          'Could not cancel the film upload of submission submission-1: Error status 503',
        );
        expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('https://');
      },
    );
  });

  describe('sweepSubmissionVideos', () => {
    it('expires an upload that never finished in 24 hours', async () => {
      const expiredRow = makeSubmission({
        videoLastEventAt: new Date(NOW.getTime() - 24 * HOUR_MS - 1),
      });
      // Last touched 23 hours ago: inside the window, so it is left alone
      // even when a read hands it over.
      const recentRow = makeSubmission({
        id: 'submission-23h',
        muxUploadId: 'upload-23h',
        videoLastEventAt: new Date(NOW.getTime() - 23 * HOUR_MS),
      });
      rows = [expiredRow, recentRow];
      sweepFinds({ expired: [expiredRow, recentRow] });
      await service.sweepSubmissionVideos(NOW);
      expect(mux.getUpload).toHaveBeenCalledWith('upload-1');
      expect(mux.getUpload).not.toHaveBeenCalledWith('upload-23h');
      expect(mux.cancelDirectUpload).not.toHaveBeenCalledWith('upload-23h');
      expect(
        updateCalls.some(
          (call) => call.parameters.submissionId === 'submission-23h',
        ),
      ).toBe(false);
      expect(updateCalls).toHaveLength(1);
      expect(mux.cancelDirectUpload).toHaveBeenCalledWith('upload-1');
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_upload_expired',
        muxUploadId: null,
      });
      const cutoff = new Date(NOW.getTime() - 24 * HOUR_MS);
      const readCutoff = (
        findWhere(0)[0]!.videoLastEventAt as FindOperator<Date>
      ).value;
      expect(readCutoff).toEqual(cutoff);
      expect(updateCalls[0]!.parameters.cutoff).toEqual(cutoff);
    });

    it('reads every step oldest clock first, then by id', async () => {
      await service.sweepSubmissionVideos(NOW);
      expect(submissions.find).toHaveBeenCalledTimes(5);
      for (const [options] of submissions.find.mock.calls as [
        { order?: unknown; take?: number },
      ][]) {
        expect(options.order).toEqual({
          videoLastEventAt: { direction: 'ASC', nulls: 'FIRST' },
          id: 'ASC',
        });
        expect(options.take).toBe(200);
      }
    });

    it('promotes a stale upload whose file did arrive', async () => {
      const staleRow = makeSubmission({
        videoLastEventAt: new Date(NOW.getTime() - 25 * HOUR_MS),
      });
      rows = [staleRow];
      sweepFinds({ expired: [staleRow] });
      mux.getUpload.mockResolvedValue({
        status: 'asset_created',
        assetId: 'asset-1',
      });
      await service.sweepSubmissionVideos(NOW);
      expect(mux.cancelDirectUpload).not.toHaveBeenCalled();
      expect(updateCalls[0]!.changes).toMatchObject({
        muxAssetId: 'asset-1',
        videoStatus: 'processing',
      });
      for (const changes of allChanges()) {
        expect(changes.videoFailureReason).not.toBe(
          'cinema_video_upload_expired',
        );
      }
    });

    it('rechecks a file stuck processing for 15 minutes', async () => {
      const stuckRow = makeSubmission({
        videoStatus: 'processing',
        muxAssetId: 'asset-1',
        videoLastEventAt: new Date(NOW.getTime() - 16 * 60 * 1000),
      });
      rows = [stuckRow];
      sweepFinds({ stuck: [stuckRow] });
      mux.getAsset.mockResolvedValueOnce({
        status: 'preparing',
        playbackId: null,
        durationSeconds: null,
        aspectRatio: null,
        errorMessage: null,
        hasVideoTrack: false,
      });
      await service.sweepSubmissionVideos(NOW);
      expect(updateCalls).toHaveLength(0);
      expect(
        (findWhere(1)[0]!.videoLastEventAt as FindOperator<Date>).value,
      ).toEqual(new Date(NOW.getTime() - 15 * 60 * 1000));

      sweepFinds({ stuck: [stuckRow] });
      mux.getAsset.mockResolvedValueOnce({
        status: 'ready',
        playbackId: 'playback-1',
        durationSeconds: 900,
        aspectRatio: '16:9',
        errorMessage: null,
        hasVideoTrack: true,
      });
      await service.sweepSubmissionVideos(NOW);
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'ready',
        muxPlaybackId: 'playback-1',
      });
    });

    it('fails a processing file whose asset Mux no longer knows', async () => {
      const stuckRow = makeSubmission({
        videoStatus: 'processing',
        muxAssetId: 'asset-gone',
        videoLastEventAt: new Date(NOW.getTime() - 16 * 60 * 1000),
      });
      rows = [stuckRow];
      sweepFinds({ stuck: [stuckRow] });
      mux.getAsset.mockRejectedValueOnce(
        Object.assign(new Error('not found'), { status: 404 }),
      );
      await service.sweepSubmissionVideos(NOW);
      expect(updateCalls).toHaveLength(1);
      expect(lastUpdate()).toMatchObject({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_processing_failed',
        muxAssetId: null,
        muxPlaybackId: null,
      });
      expect(updateCalls[0]!.parameters).toMatchObject({
        matchValue: 'asset-gone',
        fromVideoStatuses: ['processing'],
      });
    });

    it('keeps a processing file when Mux cannot be reached', async () => {
      const stuckRow = makeSubmission({
        videoStatus: 'processing',
        muxAssetId: 'asset-1',
        videoLastEventAt: new Date(NOW.getTime() - 16 * 60 * 1000),
      });
      rows = [stuckRow];
      sweepFinds({ stuck: [stuckRow] });
      mux.getAsset.mockRejectedValueOnce(
        Object.assign(new Error('mux down'), { status: 503 }),
      );
      await service.sweepSubmissionVideos(NOW);
      expect(updateCalls).toHaveLength(0);
    });

    it('releases every id of a closed submission in the sweep', async () => {
      const withdrawnRow = makeSubmission({
        status: 'withdrawn',
        videoStatus: 'ready',
        muxUploadId: 'upload-1',
        muxAssetId: 'asset-1',
        muxPlaybackId: 'playback-1',
        replacedMuxAssetId: 'asset-old',
      });
      rows = [withdrawnRow];
      sweepFinds({ closed: [withdrawnRow] });
      mux.getUpload.mockResolvedValue({
        status: 'asset_created',
        assetId: 'asset-1',
      });
      await service.sweepSubmissionVideos(NOW);
      expect(mux.cancelDirectUpload).toHaveBeenCalledWith('upload-1');
      expect(mux.deleteAsset).toHaveBeenCalledTimes(2);
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-1');
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-old');
      expect(allChanges()).toEqual([
        { muxUploadId: null },
        { muxAssetId: null, muxPlaybackId: null },
        { replacedMuxAssetId: null },
        expect.objectContaining({
          videoStatus: 'none',
          videoFailureReason: null,
        }),
      ]);
    });

    it('deletes a replaced file left on a ready submission', async () => {
      const readyRow = makeSubmission({
        videoStatus: 'ready',
        muxAssetId: 'asset-2',
        replacedMuxAssetId: 'asset-old',
      });
      sweepFinds({ replaced: [readyRow] });
      await service.sweepSubmissionVideos(NOW);
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-old');
      expect(lastUpdate()).toEqual({ replacedMuxAssetId: null });
    });

    it('moves a row whose deletion failed to the back of the sweep', async () => {
      const readyRow = makeSubmission({
        videoStatus: 'ready',
        muxAssetId: 'asset-2',
        replacedMuxAssetId: 'asset-old',
      });
      sweepFinds({ replaced: [readyRow] });
      mux.deleteAsset.mockRejectedValue(
        Object.assign(new Error('https://api.mux.example'), { status: 502 }),
      );
      await service.sweepSubmissionVideos(NOW);
      expect(updateCalls).toHaveLength(1);
      expect(Object.keys(lastUpdate())).toEqual(['videoLastEventAt']);
      expect(allChanges()).not.toContainEqual({ replacedMuxAssetId: null });
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('https://');
    });

    it('retries deleting the file of a failed submission', async () => {
      const failedRow = makeSubmission({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_too_long',
        muxUploadId: null,
        muxAssetId: 'asset-long',
      });
      sweepFinds({ failed: [failedRow] });
      await service.sweepSubmissionVideos(NOW);
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-long');
      expect(lastUpdate()).toEqual({ muxAssetId: null, muxPlaybackId: null });
      expect(updateCalls[0]!.where).toContain(`"video_status" = 'failed'`);
    });

    it('keeps sweeping after one row fails and logs no URL', async () => {
      const firstRow = makeSubmission({
        id: 'submission-1',
        muxUploadId: 'upload-1',
        videoStatus: 'processing',
        muxAssetId: 'asset-1',
      });
      const secondRow = makeSubmission({
        id: 'submission-2',
        muxUploadId: 'upload-2',
        videoStatus: 'processing',
        muxAssetId: 'asset-2',
      });
      rows = [firstRow, secondRow];
      sweepFinds({ stuck: [firstRow, secondRow] });
      mux.getAsset
        .mockRejectedValueOnce(
          Object.assign(new Error('https://storage.mux.example/upload?sig=1'), {
            status: 500,
          }),
        )
        .mockResolvedValueOnce({
          status: 'ready',
          playbackId: 'playback-2',
          durationSeconds: 600,
          aspectRatio: '16:9',
          errorMessage: null,
          hasVideoTrack: true,
        });
      await service.sweepSubmissionVideos(NOW);
      const secondRowWasProcessed = updateCalls.some(
        (call) =>
          call.parameters.matchValue === 'asset-2' &&
          call.changes.videoStatus === 'ready',
      );
      expect(secondRowWasProcessed).toBe(true);
      expect(JSON.stringify(warnSpy.mock.calls)).toContain('submission-1');
      expect(JSON.stringify(warnSpy.mock.calls)).toContain('status 500');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('https://');
    });

    it('runs the later steps when one step cannot read its rows', async () => {
      const failedRow = makeSubmission({
        videoStatus: 'failed',
        muxUploadId: null,
        muxAssetId: 'asset-long',
      });
      submissions.find
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([failedRow]);
      await expect(service.sweepSubmissionVideos(NOW)).resolves.toBeUndefined();
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-long');
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('expired uploads'),
      );
    });
  });
});
