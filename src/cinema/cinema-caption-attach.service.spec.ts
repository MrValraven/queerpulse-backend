import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { LessThan } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { CinemaCaptionAttachService } from './cinema-caption-attach.service';
import { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import { TitleStatus } from './entities/cinema-title.entity';
import { MuxService } from './mux.service';

function makeTrack(
  overrides: Partial<CinemaCaptionTrack> = {},
): CinemaCaptionTrack {
  return {
    id: 'cap-1',
    titleId: 'title-1',
    language: 'pt-BR',
    label: 'Português (Brasil)',
    isClosedCaptions: false,
    vttKey: 'cinema-captions/abc/def.vtt',
    muxAssetId: null,
    muxTrackId: null,
    status: 'pending',
    errorMessage: null,
    attachRequestedAt: null,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-01T00:00:00Z'),
    ...overrides,
  };
}

const pendingTrack = (overrides: Partial<CinemaCaptionTrack> = {}) =>
  makeTrack({ status: 'pending', ...overrides });
const readyTrack = (overrides: Partial<CinemaCaptionTrack> = {}) =>
  makeTrack({
    id: 'cap-2',
    language: 'en',
    label: 'English',
    status: 'ready',
    ...overrides,
  });
const erroredTrack = (overrides: Partial<CinemaCaptionTrack> = {}) =>
  makeTrack({
    id: 'cap-3',
    language: 'fr',
    label: 'Français',
    status: 'errored',
    errorMessage: 'bad cue',
    ...overrides,
  });

describe('CinemaCaptionAttachService', () => {
  let service: CinemaCaptionAttachService;
  let tracks: { find: jest.Mock; findOne: jest.Mock; update: jest.Mock };
  let mux: {
    createTextTrack: jest.Mock;
    deleteTrack: jest.Mock;
    listTextTracks: jest.Mock;
  };
  let storage: { createPresignedCaptionDownload: jest.Mock };
  const track = makeTrack();

  // Every write is a conditional update; each stored row is recorded as its
  // criteria merged with its changes.
  let savedSnapshots: Record<string, unknown>[];
  const savedTracks = (): Record<string, unknown>[] => savedSnapshots;
  const sweepWhere = (): unknown =>
    (tracks.find.mock.calls as [{ where?: unknown }][])[0]![0].where;

  beforeEach(async () => {
    savedSnapshots = [];
    tracks = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      update: jest
        .fn()
        .mockImplementation(
          (
            criteria: Record<string, unknown>,
            changes: Record<string, unknown>,
          ) => {
            savedSnapshots.push({ ...criteria, ...changes });
            return Promise.resolve({ affected: 1 });
          },
        ),
    };
    mux = {
      createTextTrack: jest.fn().mockResolvedValue({ trackId: 'trk-new' }),
      deleteTrack: jest.fn().mockResolvedValue(undefined),
      listTextTracks: jest.fn().mockResolvedValue([]),
    };
    storage = {
      createPresignedCaptionDownload: jest
        .fn()
        .mockResolvedValue('https://bucket/signed'),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CinemaCaptionAttachService,
        { provide: getRepositoryToken(CinemaCaptionTrack), useValue: tracks },
        { provide: MuxService, useValue: mux },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();
    service = module.get(CinemaCaptionAttachService);
  });

  describe('canAttachNow', () => {
    it('needs a ready title with an asset', () => {
      expect(
        service.canAttachNow({ status: TitleStatus.Ready, muxAssetId: 'as-1' }),
      ).toBe(true);
      expect(
        service.canAttachNow({ status: TitleStatus.Ready, muxAssetId: null }),
      ).toBe(false);
      expect(
        service.canAttachNow({
          status: TitleStatus.Processing,
          muxAssetId: 'as-1',
        }),
      ).toBe(false);
    });
  });

  describe('attachToAsset', () => {
    it('attaches with a one-hour signed GET and the caption id as passthrough', async () => {
      storage.createPresignedCaptionDownload.mockResolvedValue(
        'https://bucket/signed',
      );
      mux.createTextTrack.mockResolvedValue({ trackId: 'trk-1' });
      await expect(service.attachToAsset('as-1', track)).resolves.toBe('trk-1');
      expect(storage.createPresignedCaptionDownload).toHaveBeenCalledWith(
        track.vttKey,
        3600,
      );
      expect(mux.createTextTrack).toHaveBeenCalledWith('as-1', {
        url: 'https://bucket/signed',
        languageCode: 'pt-BR',
        name: 'Português (Brasil)',
        isClosedCaptions: false,
        passthrough: track.id,
      });
    });

    it('maps a Mux failure to 502 cinema_mux_unavailable', async () => {
      mux.createTextTrack.mockRejectedValue(new Error('boom'));
      await expect(service.attachToAsset('as-1', track)).rejects.toMatchObject({
        response: { code: 'cinema_mux_unavailable', statusCode: 502 },
      });
    });
  });

  describe('detachBestEffort', () => {
    it('deletes the Mux track and swallows a failure', async () => {
      mux.deleteTrack.mockRejectedValue(new Error('mux down'));
      await expect(
        service.detachBestEffort('as-1', 'trk-1', 'cap-1'),
      ).resolves.toBeUndefined();
      expect(mux.deleteTrack).toHaveBeenCalledWith('as-1', 'trk-1');
    });

    it('does nothing for a track never attached', async () => {
      await service.detachBestEffort(null, null, 'cap-1');
      expect(mux.deleteTrack).not.toHaveBeenCalled();
    });
  });

  describe('attachAllForReadyAsset', () => {
    it('on first ready attaches only tracks without a Mux id', async () => {
      tracks.find.mockResolvedValue([
        pendingTrack({ muxTrackId: null }),
        readyTrack({ muxTrackId: 'trk-old', muxAssetId: 'as-1' }),
      ]);
      await service.attachAllForReadyAsset('title-1', 'as-1', {
        isReplacement: false,
      });
      expect(mux.createTextTrack).toHaveBeenCalledTimes(1);
      expect(mux.createTextTrack).toHaveBeenCalledWith(
        'as-1',
        expect.objectContaining({ passthrough: 'cap-1' }),
      );
    });

    it('on a replacement re-attaches every track to the new asset as pending', async () => {
      tracks.find.mockResolvedValue([
        readyTrack({ muxTrackId: 'trk-old', muxAssetId: 'as-old' }),
        erroredTrack({ muxTrackId: null }),
      ]);
      mux.createTextTrack
        .mockResolvedValueOnce({ trackId: 'trk-new-1' })
        .mockResolvedValueOnce({ trackId: 'trk-new-2' });
      await service.attachAllForReadyAsset('title-1', 'as-new', {
        isReplacement: true,
      });
      expect(savedTracks()).toEqual([
        expect.objectContaining({
          muxAssetId: 'as-new',
          muxTrackId: 'trk-new-1',
          status: 'pending',
          errorMessage: null,
          attachRequestedAt: expect.any(Date) as unknown,
        }),
        expect.objectContaining({
          muxAssetId: 'as-new',
          muxTrackId: 'trk-new-2',
          status: 'pending',
        }),
      ]);
    });

    it('uses the tracks the caller already loaded', async () => {
      await service.attachAllForReadyAsset('title-1', 'as-1', {
        isReplacement: false,
        tracks: [pendingTrack({ muxTrackId: null })],
      });
      expect(tracks.find).not.toHaveBeenCalled();
      expect(tracks.update).toHaveBeenCalledWith(
        { id: 'cap-1', vttKey: 'cinema-captions/abc/def.vtt' },
        expect.objectContaining({
          muxAssetId: 'as-1',
          muxTrackId: 'trk-new',
          status: 'pending',
        }),
      );
    });

    it('detaches the new Mux track when the row changed during the attach', async () => {
      tracks.update.mockResolvedValue({ affected: 0 });
      await service.attachAllForReadyAsset('title-1', 'as-1', {
        isReplacement: false,
        tracks: [pendingTrack({ muxTrackId: null })],
      });
      expect(mux.deleteTrack).toHaveBeenCalledWith('as-1', 'trk-new');
    });

    it('marks a track errored with the cause when the webhook-time attach fails', async () => {
      tracks.find.mockResolvedValue([pendingTrack({ muxTrackId: null })]);
      mux.createTextTrack.mockRejectedValue(new Error('timeout'));
      await service.attachAllForReadyAsset('title-1', 'as-1', {
        isReplacement: false,
      });
      expect(savedTracks()[0]).toMatchObject({
        status: 'errored',
        errorMessage: 'Mux did not accept this caption file: timeout',
      });
    });

    it('never throws, even when the tracks cannot be loaded', async () => {
      tracks.find.mockRejectedValue(new Error('db down'));
      await expect(
        service.attachAllForReadyAsset('title-1', 'as-1', {
          isReplacement: false,
        }),
      ).resolves.toBeUndefined();
      expect(mux.createTextTrack).not.toHaveBeenCalled();
    });
  });

  describe('track webhook transitions', () => {
    it('moves pending to ready and clears the error', async () => {
      tracks.findOne.mockResolvedValue(
        pendingTrack({ muxTrackId: 'trk-1', errorMessage: 'stale' }),
      );
      await service.onTrackReady('trk-1');
      expect(tracks.findOne).toHaveBeenCalledWith({
        where: { muxTrackId: 'trk-1' },
      });
      // Conditional: a row that moved on since the read is left alone.
      expect(tracks.update).toHaveBeenCalledWith(
        { id: 'cap-1', status: 'pending', muxTrackId: 'trk-1' },
        { status: 'ready', errorMessage: null },
      );
      expect(savedTracks()[0]).toMatchObject({
        status: 'ready',
        errorMessage: null,
      });
    });

    it('moves pending to errored with the message', async () => {
      tracks.findOne.mockResolvedValue(pendingTrack({ muxTrackId: 'trk-1' }));
      await service.onTrackErrored('trk-1', 'bad cue');
      expect(savedTracks()[0]).toMatchObject({
        status: 'errored',
        errorMessage: 'bad cue',
      });
    });

    it('keeps ready as ready on a late errored event', async () => {
      tracks.findOne.mockResolvedValue(readyTrack({ muxTrackId: 'trk-1' }));
      await service.onTrackErrored('trk-1', 'bad cue');
      expect(tracks.update).not.toHaveBeenCalled();
    });

    it('never revives an errored track on a stray ready event', async () => {
      tracks.findOne.mockResolvedValue(erroredTrack({ muxTrackId: 'trk-1' }));
      await service.onTrackReady('trk-1');
      expect(tracks.update).not.toHaveBeenCalled();
    });

    it('ignores the old asset track id after a swap', async () => {
      tracks.findOne.mockResolvedValue(null);
      await service.onTrackReady('trk-old');
      expect(tracks.update).not.toHaveBeenCalled();
    });

    it('never queries with an empty track id', async () => {
      await service.onTrackReady('');
      expect(tracks.findOne).not.toHaveBeenCalled();
    });
  });

  describe('sweepPendingTracks', () => {
    const now = new Date('2026-11-30T12:00:00Z');

    it('sweeps tracks pending over 30 minutes through the asset track list', async () => {
      tracks.find.mockResolvedValue([
        pendingTrack({
          muxTrackId: 'trk-1',
          muxAssetId: 'as-1',
          attachRequestedAt: new Date('2026-11-30T11:00:00Z'),
        }),
      ]);
      mux.listTextTracks.mockResolvedValue([
        { trackId: 'trk-1', status: 'ready', passthrough: 'cap-1' },
      ]);
      await service.sweepPendingTracks(now);
      expect(savedTracks()[0]).toMatchObject({ status: 'ready' });
      expect(sweepWhere()).toEqual({
        status: 'pending',
        attachRequestedAt: LessThan(new Date('2026-11-30T11:30:00Z')),
      });
    });

    it('lists each asset once for all its pending tracks', async () => {
      tracks.find.mockResolvedValue([
        pendingTrack({
          id: 'cap-1',
          muxTrackId: 'trk-1',
          muxAssetId: 'as-1',
          attachRequestedAt: new Date('2026-11-30T11:00:00Z'),
        }),
        pendingTrack({
          id: 'cap-2',
          muxTrackId: 'trk-2',
          muxAssetId: 'as-1',
          attachRequestedAt: new Date('2026-11-30T11:00:00Z'),
        }),
      ]);
      mux.listTextTracks.mockResolvedValue([
        { trackId: 'trk-1', status: 'ready', passthrough: 'cap-1' },
        { trackId: 'trk-2', status: 'errored', passthrough: 'cap-2' },
      ]);
      await service.sweepPendingTracks(now);
      expect(mux.listTextTracks).toHaveBeenCalledTimes(1);
      expect(savedTracks()).toEqual([
        expect.objectContaining({ id: 'cap-1', status: 'ready' }),
        expect.objectContaining({
          id: 'cap-2',
          status: 'errored',
          errorMessage: 'Mux reported this caption track as errored',
        }),
      ]);
    });

    it('gives up on a track pending over 24 hours', async () => {
      tracks.find.mockResolvedValue([
        pendingTrack({
          muxTrackId: 'trk-1',
          muxAssetId: 'as-1',
          attachRequestedAt: new Date('2026-11-29T11:59:59Z'),
        }),
      ]);
      mux.listTextTracks.mockResolvedValue([
        { trackId: 'trk-1', status: 'preparing', passthrough: 'cap-1' },
      ]);
      await service.sweepPendingTracks(now);
      expect(savedTracks()[0]).toMatchObject({
        status: 'errored',
        errorMessage: 'Mux never reported this caption track as ready',
      });
    });

    it('leaves a track still preparing inside 24 hours alone', async () => {
      tracks.find.mockResolvedValue([
        pendingTrack({
          muxTrackId: 'trk-1',
          muxAssetId: 'as-1',
          attachRequestedAt: new Date('2026-11-30T09:00:00Z'),
        }),
      ]);
      mux.listTextTracks.mockResolvedValue([
        { trackId: 'trk-1', status: 'preparing', passthrough: 'cap-1' },
      ]);
      await service.sweepPendingTracks(now);
      expect(tracks.update).not.toHaveBeenCalled();
    });

    it('marks a swept track errored when Mux no longer lists it', async () => {
      tracks.find.mockResolvedValue([
        pendingTrack({
          muxTrackId: 'trk-1',
          muxAssetId: 'as-1',
          attachRequestedAt: new Date('2026-11-30T11:00:00Z'),
        }),
      ]);
      mux.listTextTracks.mockResolvedValue([
        { trackId: 'trk-other', status: 'ready', passthrough: 'cap-9' },
      ]);
      await service.sweepPendingTracks(now);
      expect(savedTracks()[0]).toMatchObject({
        status: 'errored',
        errorMessage: 'Mux no longer lists this caption track',
      });
    });

    it('treats an asset Mux answers 404 for as no longer listing its tracks', async () => {
      tracks.find.mockResolvedValue([
        pendingTrack({
          muxTrackId: 'trk-1',
          muxAssetId: 'as-gone',
          attachRequestedAt: new Date('2026-11-30T11:00:00Z'),
        }),
      ]);
      mux.listTextTracks.mockRejectedValue(
        Object.assign(new Error('Not Found'), { status: 404 }),
      );
      await service.sweepPendingTracks(now);
      expect(savedTracks()[0]).toMatchObject({
        status: 'errored',
        errorMessage: 'Mux no longer lists this caption track',
      });
    });

    it('skips an asset that fails to answer and continues with the next', async () => {
      tracks.find.mockResolvedValue([
        pendingTrack({
          id: 'cap-1',
          muxTrackId: 'trk-1',
          muxAssetId: 'as-down',
          attachRequestedAt: new Date('2026-11-30T11:00:00Z'),
        }),
        pendingTrack({
          id: 'cap-2',
          muxTrackId: 'trk-2',
          muxAssetId: 'as-up',
          attachRequestedAt: new Date('2026-11-30T11:00:00Z'),
        }),
      ]);
      mux.listTextTracks
        .mockRejectedValueOnce(new Error('mux down'))
        .mockResolvedValueOnce([
          { trackId: 'trk-2', status: 'ready', passthrough: 'cap-2' },
        ]);
      await expect(service.sweepPendingTracks(now)).resolves.toBeUndefined();
      expect(savedTracks()).toEqual([
        expect.objectContaining({ id: 'cap-2', status: 'ready' }),
      ]);
    });
  });
});
