import { BadRequestException, Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Not } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import { CinemaCaptionAttachService } from './cinema-caption-attach.service';
import { CinemaSubmissionVideoService } from './cinema-submission-video.service';
import { CinemaService, MuxWebhookEvent } from './cinema.service';
import {
  CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';
import { MuxService } from './mux.service';

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    kind: TitleKind.Film,
    title: 'My Film',
    description: null,
    coverImageUrl: null,
    status: TitleStatus.Ready,
    errorMessage: null,
    muxUploadId: 'up-1',
    muxAssetId: 'as-1',
    muxPlaybackId: 'pb-1',
    pendingMuxUploadId: null,
    pendingMuxAssetId: null,
    lastIngestEventAt: null,
    durationSeconds: 7200,
    aspectRatio: '16:9',
    publishedAt: new Date('2026-07-01T00:00:00Z'),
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

describe('CinemaService', () => {
  let service: CinemaService;
  let titles: {
    findOne: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
  };
  let mux: {
    deleteAsset: jest.Mock;
    createDirectUpload: jest.Mock;
    getAsset: jest.Mock;
    cancelDirectUpload: jest.Mock;
    getUpload: jest.Mock;
  };
  let captions: {
    onTrackReady: jest.Mock;
    onTrackErrored: jest.Mock;
    attachAllForReadyAsset: jest.Mock;
    loadTitleTracks: jest.Mock;
  };
  let modAudit: { writeAuditLog: jest.Mock };
  let manager: { save: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let submissionVideo: {
    onUploadAssetCreated: jest.Mock;
    syncAssetState: jest.Mock;
    onAssetReady: jest.Mock;
    onAssetErrored: jest.Mock;
    onUploadFailed: jest.Mock;
  };

  // Webhook transitions save through the repository; an upload request saves
  // through the transaction manager so its audit row commits with it.
  const savedTitle = (): CinemaTitle => {
    const repositoryCalls = titles.save.mock.calls as [CinemaTitle][];
    if (repositoryCalls.length > 0) {
      return repositoryCalls[0]![0];
    }
    return (manager.save.mock.calls as [unknown, CinemaTitle][])[0]![1];
  };
  // The ready transitions claim the row with a conditional update.
  type TitleUpdateCall = [Record<string, unknown>, Partial<CinemaTitle>];
  const updateCriteria = (): Record<string, unknown> =>
    (titles.update.mock.calls as TitleUpdateCall[])[0]![0];
  const updatedTitle = (): Partial<CinemaTitle> =>
    (titles.update.mock.calls as TitleUpdateCall[])[0]![1];
  const captionTrackRows = [{ id: 'cap-1' }, { id: 'cap-2' }];

  beforeEach(async () => {
    titles = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest
        .fn()
        .mockImplementation((t: CinemaTitle) => Promise.resolve(t)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    mux = {
      deleteAsset: jest.fn().mockResolvedValue(undefined),
      createDirectUpload: jest.fn().mockResolvedValue({
        uploadId: 'up-new',
        uploadUrl: 'https://storage.mux.com/put',
      }),
      getAsset: jest.fn(),
      cancelDirectUpload: jest.fn().mockResolvedValue(undefined),
      getUpload: jest
        .fn()
        .mockResolvedValue({ status: 'cancelled', assetId: null }),
    };
    captions = {
      onTrackReady: jest.fn().mockResolvedValue(undefined),
      onTrackErrored: jest.fn().mockResolvedValue(undefined),
      attachAllForReadyAsset: jest.fn().mockResolvedValue(undefined),
      loadTitleTracks: jest.fn().mockResolvedValue(captionTrackRows),
    };
    modAudit = { writeAuditLog: jest.fn().mockResolvedValue('audit-1') };
    manager = {
      save: jest
        .fn()
        .mockImplementation((_target: unknown, t: CinemaTitle) =>
          Promise.resolve(t),
        ),
    };
    dataSource = {
      transaction: jest
        .fn()
        .mockImplementation((work: (m: typeof manager) => Promise<unknown>) =>
          work(manager),
        ),
    };
    submissionVideo = {
      onUploadAssetCreated: jest.fn().mockResolvedValue(undefined),
      syncAssetState: jest.fn().mockResolvedValue(undefined),
      onAssetReady: jest.fn().mockResolvedValue(undefined),
      onAssetErrored: jest.fn().mockResolvedValue(undefined),
      onUploadFailed: jest.fn().mockResolvedValue(undefined),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CinemaService,
        { provide: getRepositoryToken(CinemaTitle), useValue: titles },
        { provide: MuxService, useValue: mux },
        { provide: CinemaCaptionAttachService, useValue: captions },
        { provide: ModAuditService, useValue: modAudit },
        { provide: DataSource, useValue: dataSource },
        { provide: CinemaSubmissionVideoService, useValue: submissionVideo },
      ],
    }).compile();
    service = module.get(CinemaService);
  });

  describe('requestUpload', () => {
    it('mints an upload for a draft and moves it to awaiting_upload', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.Draft,
          publishedAt: null,
          muxUploadId: null,
          muxAssetId: null,
          muxPlaybackId: null,
        }),
      );
      const result = await service.requestUpload('staff-1', 'title-1');
      expect(mux.createDirectUpload).toHaveBeenCalledWith('title-1');
      expect(result).toEqual({
        uploadId: 'up-new',
        uploadUrl: 'https://storage.mux.com/put',
      });
      const saved = savedTitle();
      expect(saved.status).toBe(TitleStatus.AwaitingUpload);
      expect(saved.muxUploadId).toBe('up-new');
    });

    it('cleans up the orphaned asset when retrying a failed title', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.Failed,
          publishedAt: null,
          muxAssetId: 'as-old',
          errorMessage: 'bad codec',
        }),
      );
      await service.requestUpload('staff-1', 'title-1');
      expect(mux.deleteAsset).toHaveBeenCalledWith('as-old');
      const saved = savedTitle();
      expect(saved.status).toBe(TitleStatus.AwaitingUpload);
      expect(saved.muxAssetId).toBeNull();
      expect(saved.errorMessage).toBeNull();
    });

    it('stages a replacement upload for a ready title without touching the live asset', async () => {
      titles.findOne.mockResolvedValue(makeTitle());
      await service.requestUpload('staff-1', 'title-1');
      const saved = savedTitle();
      expect(saved.pendingMuxUploadId).toBe('up-new');
      expect(saved.status).toBe(TitleStatus.Ready);
      expect(saved.muxUploadId).toBe('up-1');
      expect(saved.muxAssetId).toBe('as-1');
      expect(mux.deleteAsset).not.toHaveBeenCalled();
    });

    it('drops a superseded pending asset before staging another replacement', async () => {
      // A prior replacement already produced a pending asset; re-uploading must
      // delete it at Mux so the abandoned asset is not billed forever.
      titles.findOne.mockResolvedValue(
        makeTitle({
          pendingMuxUploadId: 'up-old',
          pendingMuxAssetId: 'as-old',
        }),
      );
      await service.requestUpload('staff-1', 'title-1');
      expect(mux.deleteAsset).toHaveBeenCalledWith('as-old');
      const saved = savedTitle();
      expect(saved.pendingMuxUploadId).toBe('up-new');
      expect(saved.pendingMuxAssetId).toBeNull();
      expect(saved.muxAssetId).toBe('as-1'); // live asset untouched
      expect(saved.status).toBe(TitleStatus.Ready);
    });

    it('answers cinema_upload_already_processing and cinema_mux_unavailable', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({ status: TitleStatus.Processing, publishedAt: null }),
      );
      await expect(
        service.requestUpload('staff-1', 'title-1'),
      ).rejects.toMatchObject({
        response: { code: 'cinema_upload_already_processing', statusCode: 409 },
      });
      expect(mux.createDirectUpload).not.toHaveBeenCalled();

      titles.findOne.mockResolvedValue(
        makeTitle({ status: TitleStatus.Draft, publishedAt: null }),
      );
      mux.createDirectUpload.mockRejectedValue(new Error('mux down'));
      await expect(
        service.requestUpload('staff-1', 'title-1'),
      ).rejects.toMatchObject({
        response: { code: 'cinema_mux_unavailable', statusCode: 502 },
      });
      expect(manager.save).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('answers cinema_title_not_found for an unknown title', async () => {
      titles.findOne.mockResolvedValue(null);
      await expect(
        service.requestUpload('staff-1', 'nope'),
      ).rejects.toMatchObject({
        response: { code: 'cinema_title_not_found', statusCode: 404 },
      });
      expect(mux.createDirectUpload).not.toHaveBeenCalled();
    });

    it('audits an upload request in the save transaction', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.Draft,
          publishedAt: null,
          muxUploadId: null,
          muxAssetId: null,
          muxPlaybackId: null,
        }),
      );
      await service.requestUpload('staff-1', 'title-1');
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(manager.save).toHaveBeenCalledWith(
        CinemaTitle,
        expect.objectContaining({
          id: 'title-1',
          muxUploadId: 'up-new',
          status: TitleStatus.AwaitingUpload,
        }),
      );
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'staff-1',
        'cinema_title_upload_requested',
        undefined,
        'title-1',
        undefined,
        manager,
        null,
      );
      // The Mux mint runs before the transaction opens.
      expect(mux.createDirectUpload.mock.invocationCallOrder[0]).toBeLessThan(
        dataSource.transaction.mock.invocationCallOrder[0]!,
      );
    });
  });

  describe('deleteMuxAssetsBestEffort', () => {
    it('deletes the live and the pending Mux asset', async () => {
      await service.deleteMuxAssetsBestEffort({
        id: 'title-1',
        muxAssetId: 'as-1',
        pendingMuxAssetId: 'as-2',
      });
      expect(mux.deleteAsset).toHaveBeenCalledWith('as-1');
      expect(mux.deleteAsset).toHaveBeenCalledWith('as-2');
    });

    it('swallows a Mux failure', async () => {
      mux.deleteAsset.mockRejectedValue(new Error('mux down'));
      await expect(
        service.deleteMuxAssetsBestEffort({
          id: 'title-1',
          muxAssetId: 'as-1',
          pendingMuxAssetId: null,
        }),
      ).resolves.toBeUndefined();
      expect(mux.deleteAsset).toHaveBeenCalledTimes(1);
    });

    it('logs only the failure name and the title id', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      mux.deleteAsset.mockRejectedValue(
        Object.assign(new Error('https://api.mux.example/as-1?token=secret'), {
          status: 503,
        }),
      );
      await service.deleteMuxAssetsBestEffort({
        id: 'title-1',
        muxAssetId: 'as-1',
        pendingMuxAssetId: null,
      });
      expect(warn).toHaveBeenCalledWith(
        'Could not delete a Mux asset of title title-1: Error status 503',
      );
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(
        /as-1|https:\/\/|secret/,
      );
      warn.mockRestore();
    });
  });

  // Provider-payload → domain mapping relocated here from the webhook
  // controller: the malformed-`data.id` reject, the event `switch`, duration
  // `Math.round`, `playback_ids[0]?.id ?? null`, error-message joining, and
  // event → transition routing. Spy on the (idempotent) transition methods to
  // assert dispatch + mapping without re-running each transition.
  describe('handleWebhookEvent (dispatch + payload mapping)', () => {
    it('rejects a payload missing data.id before any dispatch', async () => {
      const onAssetReady = jest.spyOn(service, 'onAssetReady');
      await expect(
        service.handleWebhookEvent({
          type: 'video.asset.ready',
          data: { playback_ids: [{ id: 'pb-1' }] },
        } as unknown as MuxWebhookEvent),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(onAssetReady).not.toHaveBeenCalled();
    });

    it('dispatches video.upload.asset_created and polls the linked asset', async () => {
      const onUploadAssetCreated = jest
        .spyOn(service, 'onUploadAssetCreated')
        .mockResolvedValue(undefined);
      const syncAssetState = jest
        .spyOn(service, 'syncAssetState')
        .mockResolvedValue(undefined);
      await service.handleWebhookEvent({
        type: 'video.upload.asset_created',
        data: { id: 'up-1', asset_id: 'as-1' },
      });
      expect(onUploadAssetCreated).toHaveBeenCalledWith('up-1', 'as-1');
      // Out-of-order heal: after linking, poll the asset once so an early
      // asset.ready that was dropped as "unknown" is applied immediately.
      expect(syncAssetState).toHaveBeenCalledWith('as-1');
    });

    it('does not dispatch or poll when asset_created has no asset_id', async () => {
      const onUploadAssetCreated = jest
        .spyOn(service, 'onUploadAssetCreated')
        .mockResolvedValue(undefined);
      const syncAssetState = jest
        .spyOn(service, 'syncAssetState')
        .mockResolvedValue(undefined);
      await service.handleWebhookEvent({
        type: 'video.upload.asset_created',
        data: { id: 'up-1' },
      });
      expect(onUploadAssetCreated).not.toHaveBeenCalled();
      expect(syncAssetState).not.toHaveBeenCalled();
    });

    it('maps video.asset.ready metadata: rounds duration, takes playback_ids[0].id', async () => {
      const onAssetReady = jest
        .spyOn(service, 'onAssetReady')
        .mockResolvedValue(undefined);
      await service.handleWebhookEvent({
        type: 'video.asset.ready',
        data: {
          id: 'as-1',
          playback_ids: [{ id: 'pb-1', policy: 'signed' }],
          duration: 7199.62,
          aspect_ratio: '16:9',
        },
      });
      expect(onAssetReady).toHaveBeenCalledWith('as-1', {
        playbackId: 'pb-1',
        durationSeconds: 7200,
        aspectRatio: '16:9',
        hasVideoTrack: null,
      });
    });

    it('maps missing video.asset.ready fields to nulls', async () => {
      const onAssetReady = jest
        .spyOn(service, 'onAssetReady')
        .mockResolvedValue(undefined);
      await service.handleWebhookEvent({
        type: 'video.asset.ready',
        data: { id: 'as-1' },
      });
      expect(onAssetReady).toHaveBeenCalledWith('as-1', {
        playbackId: null,
        durationSeconds: null,
        aspectRatio: null,
        hasVideoTrack: null,
      });
    });

    it('reads hasVideoTrack from the video.asset.ready track list', async () => {
      const onAssetReady = jest
        .spyOn(service, 'onAssetReady')
        .mockResolvedValue(undefined);
      await service.handleWebhookEvent({
        type: 'video.asset.ready',
        data: {
          id: 'as-1',
          tracks: [{ type: 'video' }, { type: 'audio' }],
        },
      });
      expect(onAssetReady).toHaveBeenLastCalledWith(
        'as-1',
        expect.objectContaining({ hasVideoTrack: true }),
      );
      await service.handleWebhookEvent({
        type: 'video.asset.ready',
        data: { id: 'as-2', tracks: [{ type: 'audio' }] },
      });
      expect(onAssetReady).toHaveBeenLastCalledWith(
        'as-2',
        expect.objectContaining({ hasVideoTrack: false }),
      );
      await service.handleWebhookEvent({
        type: 'video.asset.ready',
        data: { id: 'as-3', tracks: [] },
      });
      expect(onAssetReady).toHaveBeenLastCalledWith(
        'as-3',
        expect.objectContaining({ hasVideoTrack: false }),
      );
    });

    it('dispatches video.asset.errored with joined messages', async () => {
      const onAssetErrored = jest
        .spyOn(service, 'onAssetErrored')
        .mockResolvedValue(undefined);
      await service.handleWebhookEvent({
        type: 'video.asset.errored',
        data: {
          id: 'as-1',
          errors: {
            type: 'invalid_input',
            messages: ['bad codec', 'no audio'],
          },
        },
      });
      expect(onAssetErrored).toHaveBeenCalledWith(
        'as-1',
        'bad codec; no audio',
      );
    });

    it('falls back to a default message when asset.errored carries none', async () => {
      const onAssetErrored = jest
        .spyOn(service, 'onAssetErrored')
        .mockResolvedValue(undefined);
      await service.handleWebhookEvent({
        type: 'video.asset.errored',
        data: { id: 'as-1' },
      });
      expect(onAssetErrored).toHaveBeenCalledWith('as-1', 'Asset errored');
    });

    it('routes upload.errored and upload.cancelled to onUploadFailed with the event type', async () => {
      const onUploadFailed = jest
        .spyOn(service, 'onUploadFailed')
        .mockResolvedValue(undefined);
      await service.handleWebhookEvent({
        type: 'video.upload.errored',
        data: { id: 'up-1' },
      });
      expect(onUploadFailed).toHaveBeenCalledWith(
        'up-1',
        'video.upload.errored',
      );

      await service.handleWebhookEvent({
        type: 'video.upload.cancelled',
        data: { id: 'up-2' },
      });
      expect(onUploadFailed).toHaveBeenCalledWith(
        'up-2',
        'video.upload.cancelled',
      );
    });

    it('routes text track events and ignores non-text ones', async () => {
      await service.handleWebhookEvent({
        type: 'video.asset.track.ready',
        data: { id: 'trk-1', type: 'text' },
      });
      expect(captions.onTrackReady).toHaveBeenCalledWith('trk-1');
      await service.handleWebhookEvent({
        type: 'video.asset.track.ready',
        data: { id: 'trk-2', type: 'audio' },
      });
      expect(captions.onTrackReady).toHaveBeenCalledTimes(1);

      await service.handleWebhookEvent({
        type: 'video.asset.track.errored',
        data: {
          id: 'trk-3',
          type: 'text',
          errors: { messages: ['bad cue', 'no header'] },
        },
      });
      expect(captions.onTrackErrored).toHaveBeenCalledWith(
        'trk-3',
        'bad cue; no header',
      );
      await service.handleWebhookEvent({
        type: 'video.asset.track.errored',
        data: { id: 'trk-4', type: 'text' },
      });
      expect(captions.onTrackErrored).toHaveBeenCalledWith(
        'trk-4',
        'Mux reported this caption track as errored',
      );
      await service.handleWebhookEvent({
        type: 'video.asset.track.errored',
        data: { id: 'trk-5', type: 'video' },
      });
      expect(captions.onTrackErrored).toHaveBeenCalledTimes(2);
    });

    it('acknowledges unknown event types without dispatching', async () => {
      const onUploadAssetCreated = jest
        .spyOn(service, 'onUploadAssetCreated')
        .mockResolvedValue(undefined);
      const onAssetReady = jest
        .spyOn(service, 'onAssetReady')
        .mockResolvedValue(undefined);
      const onAssetErrored = jest
        .spyOn(service, 'onAssetErrored')
        .mockResolvedValue(undefined);
      const onUploadFailed = jest
        .spyOn(service, 'onUploadFailed')
        .mockResolvedValue(undefined);
      await expect(
        service.handleWebhookEvent({
          type: 'video.asset.created',
          data: { id: 'as-1' },
        }),
      ).resolves.toBeUndefined();
      expect(onUploadAssetCreated).not.toHaveBeenCalled();
      expect(onAssetReady).not.toHaveBeenCalled();
      expect(onAssetErrored).not.toHaveBeenCalled();
      expect(onUploadFailed).not.toHaveBeenCalled();
    });
  });

  describe('webhook state transitions', () => {
    it('onUploadAssetCreated moves the main upload to processing', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.AwaitingUpload,
          publishedAt: null,
          muxUploadId: 'up-1',
          muxAssetId: null,
          muxPlaybackId: null,
        }),
      );
      await service.onUploadAssetCreated('up-1', 'as-new');
      const saved = savedTitle();
      expect(saved.muxAssetId).toBe('as-new');
      expect(saved.status).toBe(TitleStatus.Processing);
    });

    it('onUploadAssetCreated records the pending asset without touching status', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({ pendingMuxUploadId: 'up-2' }),
      );
      await service.onUploadAssetCreated('up-2', 'as-2');
      const saved = savedTitle();
      expect(saved.pendingMuxAssetId).toBe('as-2');
      expect(saved.status).toBe(TitleStatus.Ready);
      expect(saved.muxAssetId).toBe('as-1');
    });

    it('onUploadAssetCreated ignores unknown uploads', async () => {
      titles.findOne.mockResolvedValue(null);
      await service.onUploadAssetCreated('up-unknown', 'as-x');
      expect(titles.save).not.toHaveBeenCalled();
    });

    it('onAssetReady stores playback metadata and readies the title', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.Processing,
          publishedAt: null,
          muxAssetId: 'as-1',
          muxPlaybackId: null,
          durationSeconds: null,
        }),
      );
      await service.onAssetReady('as-1', {
        playbackId: 'pb-new',
        durationSeconds: 5400,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(updateCriteria()).toEqual({
        id: 'title-1',
        muxAssetId: 'as-1',
        status: Not(TitleStatus.Ready),
      });
      const saved = updatedTitle();
      expect(saved.status).toBe(TitleStatus.Ready);
      expect(saved.muxPlaybackId).toBe('pb-new');
      expect(saved.durationSeconds).toBe(5400);
      expect(titles.save).not.toHaveBeenCalled();
    });

    it('attaches captions on a first ready', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.Processing,
          publishedAt: null,
          muxAssetId: 'as-1',
          muxPlaybackId: null,
        }),
      );
      await service.onAssetReady('as-1', {
        playbackId: 'pb-new',
        durationSeconds: 5400,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(captions.attachAllForReadyAsset).toHaveBeenCalledWith(
        'title-1',
        'as-1',
        { isReplacement: false, tracks: captionTrackRows },
      );
      expect(captions.loadTitleTracks.mock.invocationCallOrder[0]).toBeLessThan(
        titles.update.mock.invocationCallOrder[0]!,
      );
      expect(titles.update.mock.invocationCallOrder[0]).toBeLessThan(
        captions.attachAllForReadyAsset.mock.invocationCallOrder[0]!,
      );
    });

    it('does not attach captions when a concurrent ready already claimed the title', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.Processing,
          publishedAt: null,
          muxAssetId: 'as-1',
          muxPlaybackId: null,
        }),
      );
      titles.update.mockResolvedValue({ affected: 0 });
      await service.onAssetReady('as-1', {
        playbackId: 'pb-new',
        durationSeconds: 5400,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(captions.attachAllForReadyAsset).not.toHaveBeenCalled();
    });

    it('lets a failed caption load throw before claiming, so the ready is retried', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.Processing,
          publishedAt: null,
          muxAssetId: 'as-1',
          muxPlaybackId: null,
        }),
      );
      captions.loadTitleTracks.mockRejectedValue(new Error('db down'));
      await expect(
        service.onAssetReady('as-1', {
          playbackId: 'pb-new',
          durationSeconds: 5400,
          aspectRatio: '16:9',
          hasVideoTrack: true,
        }),
      ).rejects.toThrow('db down');
      expect(titles.update).not.toHaveBeenCalled();
      expect(captions.attachAllForReadyAsset).not.toHaveBeenCalled();
    });

    it('onAssetReady is a no-op on replay', async () => {
      titles.findOne.mockResolvedValue(makeTitle()); // already ready with pb-1
      await service.onAssetReady('as-1', {
        playbackId: 'pb-1',
        durationSeconds: 7200,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(titles.save).not.toHaveBeenCalled();
      expect(titles.update).not.toHaveBeenCalled();
      expect(captions.attachAllForReadyAsset).not.toHaveBeenCalled();
    });

    it('onAssetReady swaps a pending replacement and deletes the old asset', async () => {
      const publishedAt = new Date('2026-07-01T00:00:00Z');
      titles.findOne.mockResolvedValue(
        makeTitle({
          publishedAt,
          pendingMuxUploadId: 'up-2',
          pendingMuxAssetId: 'as-2',
        }),
      );
      await service.onAssetReady('as-2', {
        playbackId: 'pb-2',
        durationSeconds: 6000,
        aspectRatio: '4:3',
        hasVideoTrack: true,
      });
      expect(updateCriteria()).toEqual({
        id: 'title-1',
        pendingMuxAssetId: 'as-2',
      });
      const saved = updatedTitle();
      expect(saved.muxAssetId).toBe('as-2');
      expect(saved.muxUploadId).toBe('up-2');
      expect(saved.muxPlaybackId).toBe('pb-2');
      expect(saved.durationSeconds).toBe(6000);
      expect(saved.pendingMuxAssetId).toBeNull();
      expect(saved.pendingMuxUploadId).toBeNull();
      expect(saved.status).toBe(TitleStatus.Ready);
      // Publish state stays as stored: the claim never writes publishedAt.
      expect(saved).not.toHaveProperty('publishedAt');
      expect(mux.deleteAsset).toHaveBeenCalledWith('as-1');
    });

    it('re-attaches captions on a replacement swap before deleting the old asset', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          muxAssetId: 'as-old',
          pendingMuxUploadId: 'up-2',
          pendingMuxAssetId: 'as-new',
        }),
      );
      await service.onAssetReady('as-new', {
        playbackId: 'pb-2',
        durationSeconds: 6000,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(captions.attachAllForReadyAsset).toHaveBeenCalledWith(
        'title-1',
        'as-new',
        { isReplacement: true, tracks: captionTrackRows },
      );
      expect(mux.deleteAsset).toHaveBeenCalledWith('as-old');
      const saveOrder = titles.update.mock.invocationCallOrder[0];
      const attachOrder =
        captions.attachAllForReadyAsset.mock.invocationCallOrder[0]!;
      const deleteOrder = mux.deleteAsset.mock.invocationCallOrder[0]!;
      expect(saveOrder).toBeLessThan(attachOrder);
      expect(attachOrder).toBeLessThan(deleteOrder);
    });

    it('does not re-attach or delete when a concurrent swap already won', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          muxAssetId: 'as-old',
          pendingMuxUploadId: 'up-2',
          pendingMuxAssetId: 'as-new',
        }),
      );
      titles.update.mockResolvedValue({ affected: 0 });
      await service.onAssetReady('as-new', {
        playbackId: 'pb-2',
        durationSeconds: 6000,
        aspectRatio: '16:9',
        hasVideoTrack: true,
      });
      expect(captions.attachAllForReadyAsset).not.toHaveBeenCalled();
      expect(mux.deleteAsset).not.toHaveBeenCalled();
    });

    it('keeps the old asset when the caption tracks cannot be loaded for a swap', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          muxAssetId: 'as-old',
          pendingMuxUploadId: 'up-2',
          pendingMuxAssetId: 'as-new',
        }),
      );
      captions.loadTitleTracks.mockRejectedValue(new Error('db down'));
      await expect(
        service.onAssetReady('as-new', {
          playbackId: 'pb-2',
          durationSeconds: 6000,
          aspectRatio: '16:9',
          hasVideoTrack: true,
        }),
      ).rejects.toThrow('db down');
      expect(titles.update).not.toHaveBeenCalled();
      expect(captions.attachAllForReadyAsset).not.toHaveBeenCalled();
      expect(mux.deleteAsset).not.toHaveBeenCalled();
    });

    it('onAssetErrored fails the main asset with the message', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({ status: TitleStatus.Processing, publishedAt: null }),
      );
      await service.onAssetErrored('as-1', 'bad codec');
      const saved = savedTitle();
      expect(saved.status).toBe(TitleStatus.Failed);
      expect(saved.errorMessage).toBe('bad codec');
    });

    it('onAssetErrored on a pending replacement keeps the live title intact', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({ pendingMuxUploadId: 'up-2', pendingMuxAssetId: 'as-2' }),
      );
      await service.onAssetErrored('as-2', 'bad codec');
      const saved = savedTitle();
      expect(saved.status).toBe(TitleStatus.Ready);
      expect(saved.muxAssetId).toBe('as-1');
      expect(saved.pendingMuxAssetId).toBeNull();
      expect(saved.pendingMuxUploadId).toBeNull();
      expect(saved.errorMessage).toContain('bad codec');
    });

    it('onUploadFailed fails the main upload', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.AwaitingUpload,
          publishedAt: null,
          muxUploadId: 'up-1',
        }),
      );
      await service.onUploadFailed('up-1', 'video.upload.errored');
      const saved = savedTitle();
      expect(saved.status).toBe(TitleStatus.Failed);
      expect(saved.errorMessage).toBe('video.upload.errored');
    });

    it('onUploadFailed on a pending replacement clears only the pending ids', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({ pendingMuxUploadId: 'up-2' }),
      );
      await service.onUploadFailed('up-2', 'video.upload.cancelled');
      const saved = savedTitle();
      expect(saved.status).toBe(TitleStatus.Ready);
      expect(saved.pendingMuxUploadId).toBeNull();
    });

    it('rejects an on* transition with an empty provider id', async () => {
      await expect(
        service.onAssetReady('', {
          playbackId: 'pb',
          durationSeconds: 1,
          aspectRatio: null,
          hasVideoTrack: true,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(titles.findOne).not.toHaveBeenCalled();
    });

    it('ignores a late asset.errored on a Ready/published title', async () => {
      // Main asset (as-1) errors after the title is already Ready. A stale or
      // replayed event must not yank a live title back to Failed.
      titles.findOne.mockResolvedValue(makeTitle()); // Ready, published, as-1
      await service.onAssetErrored('as-1', 'transient blip');
      expect(titles.save).not.toHaveBeenCalled();
    });

    it('ignores a late upload failure on a Ready/published title', async () => {
      titles.findOne.mockResolvedValue(makeTitle()); // Ready, published, up-1
      await service.onUploadFailed('up-1', 'video.upload.errored');
      expect(titles.save).not.toHaveBeenCalled();
    });
  });

  describe('syncAssetState (out-of-order heal)', () => {
    it('applies a ready asset that arrived before asset_created linked it', async () => {
      // asset_created just linked as-1 (title Processing); the earlier
      // asset.ready was dropped as "unknown". Polling now heals it.
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.Processing,
          publishedAt: null,
          muxAssetId: 'as-1',
          muxPlaybackId: null,
          durationSeconds: null,
        }),
      );
      mux.getAsset.mockResolvedValue({
        status: 'ready',
        playbackId: 'pb-late',
        durationSeconds: 4800,
        aspectRatio: '16:9',
        errorMessage: null,
        hasVideoTrack: true,
      });
      await service.syncAssetState('as-1');
      expect(mux.getAsset).toHaveBeenCalledWith('as-1');
      const saved = updatedTitle();
      expect(saved.status).toBe(TitleStatus.Ready);
      expect(saved.muxPlaybackId).toBe('pb-late');
      expect(saved.durationSeconds).toBe(4800);
    });

    it('fails the title when the polled asset already errored', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          status: TitleStatus.Processing,
          publishedAt: null,
          muxAssetId: 'as-1',
          muxPlaybackId: null,
        }),
      );
      mux.getAsset.mockResolvedValue({
        status: 'errored',
        playbackId: null,
        durationSeconds: null,
        aspectRatio: null,
        errorMessage: 'bad codec',
        hasVideoTrack: false,
      });
      await service.syncAssetState('as-1');
      const saved = savedTitle();
      expect(saved.status).toBe(TitleStatus.Failed);
      expect(saved.errorMessage).toBe('bad codec');
    });

    it('does not poll a main asset that is already Ready', async () => {
      titles.findOne.mockResolvedValue(makeTitle()); // Ready, muxAssetId as-1
      await service.syncAssetState('as-1');
      expect(mux.getAsset).not.toHaveBeenCalled();
      expect(titles.save).not.toHaveBeenCalled();
    });

    it('ignores an unknown asset without polling', async () => {
      titles.findOne.mockResolvedValue(null);
      await service.syncAssetState('as-x');
      expect(mux.getAsset).not.toHaveBeenCalled();
    });
  });

  // C8.1: every title event keeps its v1 path; only an id no title holds
  // reaches the submission film file service.
  describe('submission routing (C8.1)', () => {
    it('routes a title upload event to the title and never to submissions', async () => {
      titles.findOne.mockResolvedValue(
        makeTitle({
          muxUploadId: 'upload-1',
          muxAssetId: null,
          status: TitleStatus.AwaitingUpload,
        }),
      );
      mux.getAsset.mockResolvedValue({
        status: 'preparing',
        playbackId: null,
        durationSeconds: null,
        aspectRatio: null,
        errorMessage: null,
        hasVideoTrack: false,
      });
      await service.handleWebhookEvent({
        type: 'video.upload.asset_created',
        data: { id: 'upload-1', asset_id: 'asset-1' },
      });
      expect(savedTitle().muxAssetId).toBe('asset-1');
      expect(submissionVideo.onUploadAssetCreated).not.toHaveBeenCalled();
      expect(submissionVideo.syncAssetState).not.toHaveBeenCalled();
    });

    type DelegatedMethod =
      | 'onUploadAssetCreated'
      | 'onAssetReady'
      | 'onAssetErrored'
      | 'onUploadFailed';
    it.each<[string, MuxWebhookEvent['data'], DelegatedMethod]>([
      [
        'video.upload.asset_created',
        { id: 'upload-9', asset_id: 'asset-9' },
        'onUploadAssetCreated',
      ],
      [
        'video.asset.ready',
        {
          id: 'asset-9',
          playback_ids: [{ id: 'playback-9' }],
          duration: 600.4,
          aspect_ratio: '16:9',
        },
        'onAssetReady',
      ],
      ['video.asset.errored', { id: 'asset-9' }, 'onAssetErrored'],
      ['video.upload.errored', { id: 'upload-9' }, 'onUploadFailed'],
      ['video.upload.cancelled', { id: 'upload-9' }, 'onUploadFailed'],
    ])(
      'delegates only when no title matches: %s',
      async (type, data, method) => {
        titles.findOne.mockResolvedValue(null);
        await service.handleWebhookEvent({ type, data });
        expect(submissionVideo[method]).toHaveBeenCalled();
      },
    );

    it('hands the submission service the mapped payload without the message', async () => {
      titles.findOne.mockResolvedValue(null);
      await service.handleWebhookEvent({
        type: 'video.upload.asset_created',
        data: { id: 'upload-9', asset_id: 'asset-9' },
      });
      expect(submissionVideo.onUploadAssetCreated).toHaveBeenCalledWith(
        'upload-9',
        'asset-9',
      );
      // The out-of-order heal reaches submissions through the title poll.
      expect(submissionVideo.syncAssetState).toHaveBeenCalledWith('asset-9');
      await service.handleWebhookEvent({
        type: 'video.asset.ready',
        data: {
          id: 'asset-9',
          playback_ids: [{ id: 'playback-9' }],
          duration: 600.4,
          aspect_ratio: '16:9',
        },
      });
      expect(submissionVideo.onAssetReady).toHaveBeenCalledWith('asset-9', {
        playbackId: 'playback-9',
        durationSeconds: 600,
        aspectRatio: '16:9',
        hasVideoTrack: null,
      });
      await service.handleWebhookEvent({
        type: 'video.asset.errored',
        data: { id: 'asset-9', errors: { messages: ['bad codec'] } },
      });
      expect(submissionVideo.onAssetErrored).toHaveBeenCalledWith('asset-9');
      await service.handleWebhookEvent({
        type: 'video.upload.cancelled',
        data: { id: 'upload-9' },
      });
      expect(submissionVideo.onUploadFailed).toHaveBeenCalledWith('upload-9');
    });

    it.each<[string, MuxWebhookEvent['data']]>([
      ['video.asset.ready', { id: 'asset-1', playback_ids: [{ id: 'pb-2' }] }],
      ['video.asset.errored', { id: 'asset-1' }],
      ['video.upload.cancelled', { id: 'up-1' }],
    ])('keeps a matched title event on the title: %s', async (type, data) => {
      titles.findOne.mockResolvedValue(
        makeTitle({ status: TitleStatus.Processing, muxAssetId: 'asset-1' }),
      );
      await service.handleWebhookEvent({ type, data });
      expect(submissionVideo.onAssetReady).not.toHaveBeenCalled();
      expect(submissionVideo.onAssetErrored).not.toHaveBeenCalled();
      expect(submissionVideo.onUploadFailed).not.toHaveBeenCalled();
    });

    it('keeps caption track events off the submission service', async () => {
      titles.findOne.mockResolvedValue(null);
      await service.handleWebhookEvent({
        type: 'video.asset.track.ready',
        data: { id: 'track-1', type: 'text' },
      });
      await service.handleWebhookEvent({
        type: 'video.asset.track.errored',
        data: { id: 'track-2', type: 'text' },
      });
      expect(captions.onTrackReady).toHaveBeenCalledWith('track-1');
      expect(captions.onTrackErrored).toHaveBeenCalledTimes(1);
      for (const method of Object.values(submissionVideo)) {
        expect(method).not.toHaveBeenCalled();
      }
    });
  });

  describe('releaseWithdrawnTitleAssets (D6)', () => {
    const withdrawnTitle = (overrides: Partial<CinemaTitle> = {}) =>
      makeTitle({
        removedAt: new Date('2026-12-01T00:00:00Z'),
        removedReasonCode: 'filmmaker_withdrawn',
        muxAssetId: 'asset-live',
        pendingMuxUploadId: 'upload-pending',
        pendingMuxAssetId: 'asset-pending',
        ...overrides,
      });

    it("releases a withdrawn title's assets and nulls its ids when Mux confirms", async () => {
      titles.findOne.mockResolvedValue(withdrawnTitle());
      await expect(
        service.releaseWithdrawnTitleAssets('title-1'),
      ).resolves.toBe(true);
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-live');
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-pending');
      expect(mux.deleteAsset).toHaveBeenCalledTimes(2);
      expect(updateCriteria()).toEqual({
        id: 'title-1',
        removedReasonCode: 'filmmaker_withdrawn',
        muxAssetId: 'asset-live',
        pendingMuxAssetId: 'asset-pending',
        pendingMuxUploadId: 'upload-pending',
      });
      expect(updatedTitle()).toEqual({
        muxAssetId: null,
        muxPlaybackId: null,
        pendingMuxAssetId: null,
        pendingMuxUploadId: null,
      });
    });

    it('cancels the replacement upload before nulling its id', async () => {
      titles.findOne.mockResolvedValue(
        withdrawnTitle({ pendingMuxAssetId: null }),
      );
      await expect(
        service.releaseWithdrawnTitleAssets('title-1'),
      ).resolves.toBe(true);
      expect(mux.cancelDirectUpload).toHaveBeenCalledWith('upload-pending');
      expect(mux.cancelDirectUpload.mock.invocationCallOrder[0]).toBeLessThan(
        titles.update.mock.invocationCallOrder[0]!,
      );
      expect(updatedTitle()).toMatchObject({ pendingMuxUploadId: null });
    });

    it('keeps every id when the upload cannot be cancelled and answers false', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      titles.findOne.mockResolvedValue(withdrawnTitle());
      mux.cancelDirectUpload.mockRejectedValue(
        Object.assign(new Error('https://storage.mux.example/upload?sig=1'), {
          status: 500,
        }),
      );
      await expect(
        service.releaseWithdrawnTitleAssets('title-1'),
      ).resolves.toBe(false);
      expect(titles.update).not.toHaveBeenCalled();
      expect(mux.deleteAsset).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain('https://');
      expect(JSON.stringify(warn.mock.calls)).toContain('title-1');
      warn.mockRestore();
    });

    it('deletes an asset the replacement upload already produced', async () => {
      titles.findOne.mockResolvedValue(
        withdrawnTitle({ pendingMuxAssetId: null }),
      );
      mux.getUpload.mockResolvedValue({
        status: 'asset_created',
        assetId: 'asset-unlinked',
      });
      await expect(
        service.releaseWithdrawnTitleAssets('title-1'),
      ).resolves.toBe(true);
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-unlinked');
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-live');
    });

    it('keeps every id when the produced asset cannot be deleted', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      titles.findOne.mockResolvedValue(
        withdrawnTitle({ pendingMuxAssetId: null }),
      );
      mux.getUpload.mockResolvedValue({
        status: 'asset_created',
        assetId: 'asset-unlinked',
      });
      mux.deleteAsset.mockRejectedValueOnce(
        Object.assign(new Error('mux down'), { status: 503 }),
      );
      await expect(
        service.releaseWithdrawnTitleAssets('title-1'),
      ).resolves.toBe(false);
      expect(titles.update).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("keeps a withdrawn title's ids when a delete fails and answers false", async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      titles.findOne.mockResolvedValue(withdrawnTitle());
      mux.deleteAsset.mockResolvedValueOnce(undefined).mockRejectedValueOnce(
        Object.assign(new Error('https://api.mux.example/assets?x=1'), {
          status: 503,
        }),
      );
      await expect(
        service.releaseWithdrawnTitleAssets('title-1'),
      ).resolves.toBe(false);
      expect(titles.update).not.toHaveBeenCalled();
      expect(JSON.stringify(warn.mock.calls)).not.toContain('https://');
      expect(JSON.stringify(warn.mock.calls)).toContain('status 503');
      warn.mockRestore();
    });

    it('releases nothing on a title taken down for another reason', async () => {
      titles.findOne.mockResolvedValue(
        withdrawnTitle({ removedReasonCode: 'rights_claim' }),
      );
      await expect(
        service.releaseWithdrawnTitleAssets('title-1'),
      ).resolves.toBe(false);
      expect(mux.deleteAsset).not.toHaveBeenCalled();
      expect(titles.update).not.toHaveBeenCalled();
    });

    it('never throws when the title read fails', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      titles.findOne.mockRejectedValue(new Error('db down'));
      await expect(
        service.releaseWithdrawnTitleAssets('title-1'),
      ).resolves.toBe(false);
      warn.mockRestore();
    });
  });
});
