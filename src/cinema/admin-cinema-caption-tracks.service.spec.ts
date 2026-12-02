import type { DataSource } from 'typeorm';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import type { ModAuditService } from '../moderation/mod-audit.service';
import type { StorageService } from '../storage/storage.service';
import { AdminCinemaCaptionTracksService } from './admin-cinema-caption-tracks.service';
import type {
  AdminCinemaTitle,
  AdminCinemaTitleReader,
} from './admin-cinema-title-reader.service';
import { cinemaError } from './cinema.constants';
import type { CinemaCaptionAttachService } from './cinema-caption-attach.service';
import { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import { CinemaTitle } from './entities/cinema-title.entity';

const USER_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_USER_ID = '99999999-2222-4333-8444-555555555555';
const UUID_ONE = '66666666-7777-4888-9999-000000000000';
const UUID_TWO = '66666666-7777-4888-9999-000000000001';
const VTT_KEY = `cinema-captions/${USER_ID}/${UUID_ONE}.vtt`;
const NEW_VTT_KEY = `cinema-captions/${USER_ID}/${UUID_TWO}.vtt`;
const TITLE_ID = 'title-1';
const EDITOR_TITLE = { id: TITLE_ID } as AdminCinemaTitle;
const staff = { userId: USER_ID, role: 'moderator' } as CurrentUserData;
const WEBVTT_BYTES = new TextEncoder().encode(
  'WEBVTT\n\n00:00.000 --> 00:01.000\nHi',
);
const SRT_BYTES = new TextEncoder().encode(
  '1\n00:00:01,000 --> 00:00:02,000\nHi',
);

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: TITLE_ID,
    status: 'ready',
    muxAssetId: 'as-1',
    firstPublishedAt: null,
    ...overrides,
  } as CinemaTitle;
}

function makeTrack(
  overrides: Partial<CinemaCaptionTrack> = {},
): CinemaCaptionTrack {
  return {
    id: 'track-1',
    titleId: TITLE_ID,
    language: 'pt',
    label: 'Português',
    isClosedCaptions: false,
    vttKey: VTT_KEY,
    muxAssetId: 'as-1',
    muxTrackId: 'old-trk',
    status: 'ready',
    errorMessage: null,
    attachRequestedAt: new Date('2026-11-01T10:00:00.000Z'),
    ...overrides,
  } as CinemaCaptionTrack;
}

describe('AdminCinemaCaptionTracksService', () => {
  let manager: {
    count: jest.Mock;
    exists: jest.Mock;
    findOne: jest.Mock;
    insert: jest.Mock;
    save: jest.Mock;
    delete: jest.Mock;
  };
  let dataSource: {
    transaction: jest.Mock;
    manager: { findOne: jest.Mock; exists: jest.Mock; count: jest.Mock };
  };
  let reader: { loadTitleForUpdate: jest.Mock; getTitle: jest.Mock };
  let modAudit: { writeAuditLog: jest.Mock };
  let captions: {
    canAttachNow: jest.Mock;
    attachToAsset: jest.Mock;
    detachBestEffort: jest.Mock;
  };
  let storage: {
    readObjectPrefixBytes: jest.Mock;
    deleteObjectByReference: jest.Mock;
  };
  let storedTitle: CinemaTitle;
  let storedTrack: CinemaCaptionTrack;
  let trackCount: number;
  let isTypeTaken: boolean;
  let isKeyReferenced: boolean;
  let service: AdminCinemaCaptionTracksService;

  const insertedTrack = (): CinemaCaptionTrack =>
    (manager.insert.mock.calls[0] as [unknown, CinemaCaptionTrack])[1];
  const savedTrack = (): CinemaCaptionTrack =>
    (manager.save.mock.calls[0] as [unknown, CinemaCaptionTrack])[1];
  const orderOf = (mock: jest.Mock): number =>
    mock.mock.invocationCallOrder[0] ?? 0;

  const missingObjectError = (): Error =>
    Object.assign(new Error('gone'), { name: 'NoSuchKey' });

  beforeEach(() => {
    storedTitle = makeTitle();
    storedTrack = makeTrack();
    trackCount = 1;
    isTypeTaken = false;
    isKeyReferenced = false;
    const findOne = jest.fn((entity: unknown) =>
      Promise.resolve(entity === CinemaTitle ? storedTitle : storedTrack),
    );
    manager = {
      count: jest.fn(() => Promise.resolve(trackCount)),
      exists: jest.fn(() => Promise.resolve(isTypeTaken)),
      findOne,
      insert: jest.fn().mockResolvedValue(undefined),
      save: jest.fn((_entity: unknown, values: object) =>
        Promise.resolve(values),
      ),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    dataSource = {
      transaction: jest.fn((work: (entityManager: unknown) => unknown) =>
        work(manager),
      ),
      manager: {
        findOne,
        count: manager.count,
        exists: jest.fn((_entity: unknown, options: { where: object }) =>
          'vttKey' in options.where
            ? Promise.resolve(isKeyReferenced)
            : Promise.resolve(isTypeTaken),
        ),
      },
    };
    reader = {
      loadTitleForUpdate: jest.fn(() => Promise.resolve(storedTitle)),
      getTitle: jest.fn().mockResolvedValue(EDITOR_TITLE),
    };
    modAudit = { writeAuditLog: jest.fn().mockResolvedValue('audit-1') };
    captions = {
      canAttachNow: jest.fn().mockReturnValue(true),
      attachToAsset: jest.fn().mockResolvedValue('new-trk'),
      detachBestEffort: jest.fn().mockResolvedValue(undefined),
    };
    storage = {
      readObjectPrefixBytes: jest.fn().mockResolvedValue(WEBVTT_BYTES),
      deleteObjectByReference: jest.fn().mockResolvedValue(true),
    };
    service = new AdminCinemaCaptionTracksService(
      dataSource as unknown as DataSource,
      reader as unknown as AdminCinemaTitleReader,
      modAudit as unknown as ModAuditService,
      captions as unknown as CinemaCaptionAttachService,
      storage as unknown as StorageService,
    );
  });

  describe('createTrack', () => {
    const body = {
      language: 'pt-BR',
      label: 'Português (Brasil)',
      isClosedCaptions: false,
      vttKey: VTT_KEY,
    };

    it('attaches to a live asset before inserting, with the caption id as passthrough', async () => {
      const result = await service.createTrack(staff, TITLE_ID, body);
      expect(result).toBe(EDITOR_TITLE);
      expect(captions.attachToAsset).toHaveBeenCalledWith(
        'as-1',
        expect.objectContaining({ id: insertedTrack().id, vttKey: VTT_KEY }),
      );
      expect(insertedTrack()).toMatchObject({
        titleId: TITLE_ID,
        language: 'pt-BR',
        status: 'pending',
        muxAssetId: 'as-1',
        muxTrackId: 'new-trk',
      });
      expect(insertedTrack().attachRequestedAt).toBeInstanceOf(Date);
      expect(orderOf(captions.attachToAsset)).toBeLessThan(
        orderOf(dataSource.transaction),
      );
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        USER_ID,
        'cinema_caption_track_added',
        undefined,
        expect.stringContaining('language=pt-BR'),
        undefined,
        manager,
        null,
      );
    });

    it('stores a pending track with no Mux ids while the title has no ready asset', async () => {
      captions.canAttachNow.mockReturnValue(false);
      await service.createTrack(staff, TITLE_ID, body);
      expect(captions.attachToAsset).not.toHaveBeenCalled();
      expect(insertedTrack()).toMatchObject({
        status: 'pending',
        muxAssetId: null,
        muxTrackId: null,
        attachRequestedAt: null,
      });
    });

    it('answers 502 instead of storing a pending row when the title became attachable under the lock', async () => {
      captions.canAttachNow.mockReturnValueOnce(false).mockReturnValue(true);
      await expect(
        service.createTrack(staff, TITLE_ID, body),
      ).rejects.toMatchObject({
        response: { code: 'cinema_mux_unavailable', statusCode: 502 },
      });
      expect(captions.attachToAsset).not.toHaveBeenCalled();
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it('stores nothing and answers 502 when Mux refuses', async () => {
      captions.attachToAsset.mockRejectedValue(
        cinemaError('cinema_mux_unavailable'),
      );
      await expect(
        service.createTrack(staff, TITLE_ID, body),
      ).rejects.toMatchObject({
        response: { code: 'cinema_mux_unavailable', statusCode: 502 },
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it('removes the new Mux track when the insert fails after the attach', async () => {
      manager.insert.mockRejectedValue(new Error('insert failed'));
      await expect(service.createTrack(staff, TITLE_ID, body)).rejects.toThrow(
        'insert failed',
      );
      expect(captions.detachBestEffort).toHaveBeenCalledWith(
        'as-1',
        'new-trk',
        expect.any(String),
      );
    });

    it('answers 502 and removes the new Mux track when a replacement swapped the asset meanwhile', async () => {
      reader.loadTitleForUpdate.mockResolvedValue(
        makeTitle({ muxAssetId: 'as-2' }),
      );
      await expect(
        service.createTrack(staff, TITLE_ID, body),
      ).rejects.toMatchObject({
        response: { code: 'cinema_mux_unavailable', statusCode: 502 },
      });
      expect(manager.insert).not.toHaveBeenCalled();
      expect(captions.detachBestEffort).toHaveBeenCalledWith(
        'as-1',
        'new-trk',
        expect.any(String),
      );
    });

    it('answers 404 cinema_title_not_found for an unknown title', async () => {
      storedTitle = null as unknown as CinemaTitle;
      await expect(
        service.createTrack(staff, TITLE_ID, body),
      ).rejects.toMatchObject({
        response: { code: 'cinema_title_not_found', statusCode: 404 },
      });
    });

    it('answers 409 cinema_caption_track_limit for a 21st track', async () => {
      trackCount = 20;
      await expect(
        service.createTrack(staff, TITLE_ID, body),
      ).rejects.toMatchObject({
        response: { code: 'cinema_caption_track_limit', statusCode: 409 },
      });
      expect(captions.attachToAsset).not.toHaveBeenCalled();
    });

    it('answers 409 cinema_caption_track_exists for a second pt captions track', async () => {
      isTypeTaken = true;
      await expect(
        service.createTrack(staff, TITLE_ID, { ...body, language: 'pt' }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_caption_track_exists', statusCode: 409 },
      });
      expect(captions.attachToAsset).not.toHaveBeenCalled();
    });

    it('answers 422 cinema_captions_not_webvtt for an SRT file', async () => {
      storage.readObjectPrefixBytes.mockResolvedValue(SRT_BYTES);
      await expect(
        service.createTrack(staff, TITLE_ID, body),
      ).rejects.toMatchObject({
        response: { code: 'cinema_captions_not_webvtt', statusCode: 422 },
      });
      expect(captions.attachToAsset).not.toHaveBeenCalled();
    });

    it('answers 422 cinema_captions_not_webvtt for an empty object', async () => {
      storage.readObjectPrefixBytes.mockResolvedValue(new Uint8Array(0));
      await expect(
        service.createTrack(staff, TITLE_ID, body),
      ).rejects.toMatchObject({
        response: { code: 'cinema_captions_not_webvtt' },
      });
    });

    it('answers 422 cinema_captions_file_missing for an object that never landed', async () => {
      storage.readObjectPrefixBytes.mockRejectedValue(missingObjectError());
      await expect(
        service.createTrack(staff, TITLE_ID, body),
      ).rejects.toMatchObject({
        response: { code: 'cinema_captions_file_missing', statusCode: 422 },
      });
      expect(manager.insert).not.toHaveBeenCalled();
    });

    it('answers 503 naming the storage cause when the bucket read fails otherwise', async () => {
      storage.readObjectPrefixBytes.mockRejectedValue(new Error('timeout'));
      await expect(
        service.createTrack(staff, TITLE_ID, body),
      ).rejects.toMatchObject({
        response: { code: 'cinema_storage_unavailable', statusCode: 503 },
      });
    });

    it('answers 422 cinema_upload_wrong_kind for a poster key in vttKey', async () => {
      await expect(
        service.createTrack(staff, TITLE_ID, {
          ...body,
          vttKey: `cinema-posters/${USER_ID}/${UUID_ONE}.webp`,
        }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_upload_wrong_kind', statusCode: 422 },
      });
      expect(storage.readObjectPrefixBytes).not.toHaveBeenCalled();
    });

    it('refuses a caption upload that another member introduced', async () => {
      await expect(
        service.createTrack(staff, TITLE_ID, {
          ...body,
          vttKey: `cinema-captions/${OTHER_USER_ID}/${UUID_ONE}.vtt`,
        }),
      ).rejects.toMatchObject({ status: 403 });
      expect(storage.readObjectPrefixBytes).not.toHaveBeenCalled();
    });
  });

  describe('replaceFile', () => {
    it('answers 502 instead of leaving a pending row with null Mux ids when the title became attachable under the lock', async () => {
      captions.canAttachNow.mockReturnValueOnce(false).mockReturnValue(true);
      await expect(
        service.replaceFile(staff, 'track-1', { vttKey: NEW_VTT_KEY }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_mux_unavailable', statusCode: 502 },
      });
      expect(captions.attachToAsset).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('replaces a file: new track first, old track and object removed after commit', async () => {
      await service.replaceFile(staff, 'track-1', { vttKey: NEW_VTT_KEY });
      expect(captions.attachToAsset).toHaveBeenCalledWith(
        'as-1',
        expect.objectContaining({ id: 'track-1', vttKey: NEW_VTT_KEY }),
      );
      expect(savedTrack()).toMatchObject({
        vttKey: NEW_VTT_KEY,
        status: 'pending',
        errorMessage: null,
        muxAssetId: 'as-1',
        muxTrackId: 'new-trk',
      });
      expect(captions.detachBestEffort).toHaveBeenCalledWith(
        'as-1',
        'old-trk',
        'track-1',
      );
      expect(storage.deleteObjectByReference).toHaveBeenCalledWith(VTT_KEY);
      expect(orderOf(captions.attachToAsset)).toBeLessThan(
        orderOf(dataSource.transaction),
      );
      expect(orderOf(dataSource.transaction)).toBeLessThan(
        orderOf(captions.detachBestEffort),
      );
      expect(orderOf(captions.detachBestEffort)).toBeLessThan(
        orderOf(storage.deleteObjectByReference),
      );
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        USER_ID,
        'cinema_caption_track_replaced',
        undefined,
        expect.any(String),
        undefined,
        manager,
        null,
      );
    });

    it('clears the error and the Mux ids without a live asset', async () => {
      captions.canAttachNow.mockReturnValue(false);
      storedTrack = makeTrack({ status: 'errored', errorMessage: 'bad cue' });
      await service.replaceFile(staff, 'track-1', { vttKey: NEW_VTT_KEY });
      expect(captions.attachToAsset).not.toHaveBeenCalled();
      expect(savedTrack()).toMatchObject({
        status: 'pending',
        errorMessage: null,
        muxAssetId: null,
        muxTrackId: null,
        attachRequestedAt: null,
      });
    });

    it('keeps the stored object when the same key is sent again', async () => {
      await service.replaceFile(staff, 'track-1', { vttKey: VTT_KEY });
      expect(storage.deleteObjectByReference).not.toHaveBeenCalled();
      expect(captions.detachBestEffort).toHaveBeenCalledTimes(1);
    });

    it('keeps the old object while another track row still points at it', async () => {
      isKeyReferenced = true;
      await service.replaceFile(staff, 'track-1', { vttKey: NEW_VTT_KEY });
      expect(storage.deleteObjectByReference).not.toHaveBeenCalled();
    });

    it('stores nothing and keeps the old file when Mux refuses', async () => {
      captions.attachToAsset.mockRejectedValue(new Error('mux'));
      await expect(
        service.replaceFile(staff, 'track-1', { vttKey: NEW_VTT_KEY }),
      ).rejects.toBeDefined();
      expect(manager.save).not.toHaveBeenCalled();
      expect(storage.deleteObjectByReference).not.toHaveBeenCalled();
      expect(captions.detachBestEffort).not.toHaveBeenCalled();
    });

    it('answers 404 cinema_caption_track_not_found for an unknown track', async () => {
      storedTrack = null as unknown as CinemaCaptionTrack;
      await expect(
        service.replaceFile(staff, 'missing', { vttKey: NEW_VTT_KEY }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_caption_track_not_found', statusCode: 404 },
      });
    });

    it('allows the foreign key already stored on the track but no other', async () => {
      const foreignKey = `cinema-captions/${OTHER_USER_ID}/${UUID_ONE}.vtt`;
      storedTrack = makeTrack({ vttKey: foreignKey });
      await expect(
        service.replaceFile(staff, 'track-1', { vttKey: foreignKey }),
      ).resolves.toBe(EDITOR_TITLE);
      await expect(
        service.replaceFile(staff, 'track-1', {
          vttKey: `cinema-captions/${OTHER_USER_ID}/${UUID_TWO}.vtt`,
        }),
      ).rejects.toMatchObject({ status: 403 });
    });
  });

  describe('updateTrack', () => {
    it('re-attaches when the label of an attached track changes', async () => {
      await service.updateTrack('staff-1', 'track-1', {
        label: 'Português PT',
      });
      expect(captions.attachToAsset).toHaveBeenCalledWith(
        'as-1',
        expect.objectContaining({
          id: 'track-1',
          vttKey: VTT_KEY,
          label: 'Português PT',
        }),
      );
      expect(savedTrack()).toMatchObject({
        label: 'Português PT',
        vttKey: VTT_KEY,
        status: 'pending',
        muxTrackId: 'new-trk',
      });
      expect(captions.detachBestEffort).toHaveBeenCalledWith(
        'as-1',
        'old-trk',
        'track-1',
      );
      expect(storage.deleteObjectByReference).not.toHaveBeenCalled();
    });

    it('only edits the row when the track is not attached to Mux', async () => {
      storedTrack = makeTrack({
        muxAssetId: null,
        muxTrackId: null,
        status: 'pending',
      });
      await service.updateTrack('staff-1', 'track-1', { label: 'Novo' });
      expect(captions.attachToAsset).not.toHaveBeenCalled();
      expect(captions.detachBestEffort).not.toHaveBeenCalled();
      expect(savedTrack()).toMatchObject({ label: 'Novo', status: 'pending' });
    });

    it('answers 409 cinema_caption_track_exists when the new caption flag collides', async () => {
      isTypeTaken = true;
      await expect(
        service.updateTrack('staff-1', 'track-1', { isClosedCaptions: true }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_caption_track_exists', statusCode: 409 },
      });
      expect(captions.attachToAsset).not.toHaveBeenCalled();
    });

    it('writes nothing when label and flag are unchanged', async () => {
      const result = await service.updateTrack('staff-1', 'track-1', {
        label: 'Português',
        isClosedCaptions: false,
      });
      expect(result).toBe(EDITOR_TITLE);
      expect(manager.save).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('audits the changed fields', async () => {
      await service.updateTrack('staff-1', 'track-1', { label: 'Novo' });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'staff-1',
        'cinema_caption_track_updated',
        undefined,
        expect.stringContaining('fields=label'),
        undefined,
        manager,
        null,
      );
    });
  });

  describe('removeTrack', () => {
    it('deletes the row, then removes the Mux track and the object after commit', async () => {
      await service.removeTrack('staff-1', 'track-1');
      expect(manager.delete).toHaveBeenCalledWith(CinemaCaptionTrack, {
        id: 'track-1',
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'staff-1',
        'cinema_caption_track_removed',
        undefined,
        expect.any(String),
        undefined,
        manager,
        null,
      );
      expect(captions.detachBestEffort).toHaveBeenCalledWith(
        'as-1',
        'old-trk',
        'track-1',
      );
      expect(storage.deleteObjectByReference).toHaveBeenCalledWith(VTT_KEY);
      expect(orderOf(dataSource.transaction)).toBeLessThan(
        orderOf(storage.deleteObjectByReference),
      );
    });

    it('still answers the film when the object delete fails', async () => {
      storage.deleteObjectByReference.mockRejectedValue(new Error('s3 down'));
      await expect(service.removeTrack('staff-1', 'track-1')).resolves.toBe(
        EDITOR_TITLE,
      );
    });

    it('answers 404 cinema_caption_track_not_found for an unknown track', async () => {
      storedTrack = null as unknown as CinemaCaptionTrack;
      await expect(
        service.removeTrack('staff-1', 'missing'),
      ).rejects.toMatchObject({
        response: { code: 'cinema_caption_track_not_found', statusCode: 404 },
      });
      expect(storage.deleteObjectByReference).not.toHaveBeenCalled();
    });
  });
});
