import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { DataSource } from 'typeorm';
import { ROLES_KEY } from '../auth/decorators/roles.decorator';
import { STAFF_ROLES_KEY } from '../auth/decorators/staff-roles.decorator';
import type { CinemaTakedownReportService } from '../moderation/cinema-takedown-report.service';
import type { ModAuditService } from '../moderation/mod-audit.service';
import type { StorageService } from '../storage/storage.service';
import { UserRole } from '../users/entities/user.entity';
import { AdminCinemaTakedownService } from './admin-cinema-takedown.service';
import type { AdminCinemaTitleReader } from './admin-cinema-title-reader.service';
import { AdminCinemaTitlesController } from './admin-cinema-titles.controller';
import { writeCinemaAudit, type CinemaAuditInput } from './cinema-audit';
import { claimCreditNoticesWithin } from './cinema-credit-notices';
import { revokeRemovedTitlePlayback } from './cinema-playback-revocation';
import { stampTitleRemovedWithin } from './cinema-title-removal';
import type { CinemaService } from './cinema.service';
import type { MuxService } from './mux.service';
import { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import {
  CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';

jest.mock('./cinema-audit', () => ({
  writeCinemaAudit: jest.fn().mockResolvedValue('audit-1'),
}));
jest.mock('./cinema-credit-notices', () => ({
  claimCreditNoticesWithin: jest.fn(),
}));
jest.mock('./cinema-title-removal', () => ({
  stampTitleRemovedWithin: jest.fn().mockResolvedValue('stamped'),
}));
jest.mock('./cinema-playback-revocation', () => ({
  revokeRemovedTitlePlayback: jest.fn().mockResolvedValue('revoked'),
}));

const NOW = new Date('2026-11-30T10:00:00.000Z');
const EARLIER = new Date('2026-10-01T10:00:00.000Z');
const VTT_KEY =
  'cinema-captions/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.vtt';

function makeTitle(overrides: Partial<CinemaTitle> = {}): CinemaTitle {
  return {
    id: 'title-1',
    slug: 'noite',
    kind: TitleKind.Film,
    title: 'Noite',
    format: 'narrative',
    status: TitleStatus.Ready,
    muxAssetId: 'asset-1',
    pendingMuxAssetId: null,
    muxUploadId: null,
    pendingMuxUploadId: null,
    muxPlaybackId: 'playback-1',
    publishedAt: EARLIER,
    removedAt: null,
    removedReasonCode: null,
    removedNote: null,
    removedById: null,
    firstPublishedAt: null,
    ...overrides,
  } as CinemaTitle;
}

describe('AdminCinemaTakedownService', () => {
  const notices = claimCreditNoticesWithin as jest.Mock;
  const auditWriter = writeCinemaAudit as jest.Mock;
  const stampRemoved = stampTitleRemovedWithin as jest.Mock;
  const revokePlayback = revokeRemovedTitlePlayback as jest.Mock;
  let transactionManager: {
    save: jest.Mock;
    find: jest.Mock;
    delete: jest.Mock;
  };
  let dataSource: { transaction: jest.Mock };
  let reader: { getTitle: jest.Mock; loadTitleForUpdate: jest.Mock };
  let takedownReports: {
    resolveWithin: jest.Mock;
    notifyReportersBestEffort: jest.Mock;
  };
  let cinema: { deleteMuxAssetsBestEffort: jest.Mock };
  let storage: { deleteObjectByReference: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let mux: { cancelDirectUpload: jest.Mock; createSignedPlaybackId: jest.Mock };
  let lockedTitle: CinemaTitle;
  let service: AdminCinemaTakedownService;

  function audit(): CinemaAuditInput {
    const calls = auditWriter.mock.calls;
    const lastCall = calls[calls.length - 1] as [
      unknown,
      unknown,
      CinemaAuditInput,
    ];
    expect(lastCall[1]).toBe(transactionManager);
    return lastCall[2];
  }

  beforeEach(() => {
    auditWriter.mockClear();
    stampRemoved.mockClear();
    revokePlayback.mockReset().mockResolvedValue('revoked');
    notices.mockReset().mockResolvedValue([]);
    lockedTitle = makeTitle();
    transactionManager = {
      save: jest.fn((entity: unknown) => Promise.resolve(entity)),
      find: jest.fn().mockResolvedValue([{ id: 'track-1', vttKey: VTT_KEY }]),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    dataSource = {
      transaction: jest.fn(
        (work: (manager: typeof transactionManager) => unknown) =>
          work(transactionManager),
      ),
    };
    reader = {
      getTitle: jest.fn().mockResolvedValue({ id: 'title-1' }),
      loadTitleForUpdate: jest.fn(() => Promise.resolve(lockedTitle)),
    };
    takedownReports = {
      resolveWithin: jest
        .fn()
        .mockResolvedValue({ kind: 'resolved', reports: [{ id: 'report-1' }] }),
      notifyReportersBestEffort: jest.fn().mockResolvedValue(undefined),
    };
    cinema = {
      deleteMuxAssetsBestEffort: jest.fn().mockResolvedValue(undefined),
    };
    storage = { deleteObjectByReference: jest.fn().mockResolvedValue(true) };
    eventEmitter = { emit: jest.fn() };
    mux = {
      cancelDirectUpload: jest.fn().mockResolvedValue(undefined),
      createSignedPlaybackId: jest.fn().mockResolvedValue('playback-2'),
    };
    service = new AdminCinemaTakedownService(
      dataSource as unknown as DataSource,
      reader as unknown as AdminCinemaTitleReader,
      {} as ModAuditService,
      takedownReports as unknown as CinemaTakedownReportService,
      cinema as unknown as CinemaService,
      storage as unknown as StorageService,
      eventEmitter as unknown as EventEmitter2,
      mux as unknown as MuxService,
    );
  });

  it('takes a title down, resolving its reports, and keeps the asset', async () => {
    await service.takeDown('staff-1', 'title-1', {
      reasonCode: 'report_upheld',
      note: 'Upheld after review',
      reportId: 'report-1',
    });
    expect(takedownReports.resolveWithin).toHaveBeenCalledWith(
      transactionManager,
      {
        titleId: 'title-1',
        actorId: 'staff-1',
        reasonCode: 'report_upheld',
        note: 'Upheld after review',
        reportId: 'report-1',
      },
    );
    expect(stampRemoved).toHaveBeenCalledWith(transactionManager, lockedTitle, {
      reasonCode: 'report_upheld',
      note: 'Upheld after review',
      removedById: 'staff-1',
    });
    expect(audit()).toMatchObject({
      action: 'cinema_title_taken_down',
      subjectId: 'title-1',
      reasonCode: 'report_upheld',
      reportId: 'report-1',
      detail: 'Upheld after review',
    });
    expect(takedownReports.notifyReportersBestEffort).toHaveBeenCalledWith(
      [{ id: 'report-1' }],
      'staff-1',
    );
    expect(cinema.deleteMuxAssetsBestEffort).not.toHaveBeenCalled();
    expect(transactionManager.delete).not.toHaveBeenCalled();
    expect(lockedTitle.muxAssetId).toBe('asset-1');
    expect(lockedTitle.publishedAt).toEqual(EARLIER);
  });

  it('deletes the Mux playback id after the take down commits (SEC-127)', async () => {
    await service.takeDown('staff-1', 'title-1', {
      reasonCode: 'rights_claim',
    });
    expect(revokePlayback).toHaveBeenCalledWith(dataSource, mux, 'title-1');
    const commitOrder = auditWriter.mock.invocationCallOrder[0]!;
    const revokeOrder = revokePlayback.mock.invocationCallOrder[0]!;
    expect(commitOrder).toBeLessThan(revokeOrder);
  });

  it('keeps the take down when Mux does not confirm the playback id deletion', async () => {
    revokePlayback.mockRejectedValue(
      Object.assign(new Error('mux down'), { status: 503 }),
    );
    await expect(
      service.takeDown('staff-1', 'title-1', { reasonCode: 'rights_claim' }),
    ).resolves.toEqual({ id: 'title-1' });
    expect(stampRemoved).toHaveBeenCalledTimes(1);
  });

  it('never revokes when the take down is refused', async () => {
    lockedTitle = makeTitle({
      removedAt: NOW,
      removedReasonCode: 'staff_decision',
    });
    await expect(
      service.takeDown('staff-1', 'title-1', { reasonCode: 'rights_claim' }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_already_removed' },
    });
    expect(revokePlayback).not.toHaveBeenCalled();
  });

  it('mints a fresh signed playback id when restoring a revoked title', async () => {
    lockedTitle = makeTitle({
      removedAt: NOW,
      removedReasonCode: 'rights_claim',
      muxPlaybackId: null,
    });
    await service.restore('staff-1', 'title-1');
    expect(mux.createSignedPlaybackId).toHaveBeenCalledWith('asset-1');
    expect(lockedTitle).toMatchObject({
      removedAt: null,
      muxPlaybackId: 'playback-2',
    });
    expect(transactionManager.save).toHaveBeenCalledWith(lockedTitle);
  });

  it('keeps a playback id the take down could not revoke', async () => {
    lockedTitle = makeTitle({
      removedAt: NOW,
      removedReasonCode: 'rights_claim',
    });
    await service.restore('staff-1', 'title-1');
    expect(mux.createSignedPlaybackId).not.toHaveBeenCalled();
    expect(lockedTitle.muxPlaybackId).toBe('playback-1');
  });

  it('mints nothing for a restored title whose asset is not ready', async () => {
    lockedTitle = makeTitle({
      removedAt: NOW,
      removedReasonCode: 'rights_claim',
      status: TitleStatus.Processing,
      muxPlaybackId: null,
    });
    await service.restore('staff-1', 'title-1');
    expect(mux.createSignedPlaybackId).not.toHaveBeenCalled();
    expect(lockedTitle.removedAt).toBeNull();
  });

  it('answers 502 cinema_mux_unavailable and stays taken down when Mux refuses the mint', async () => {
    lockedTitle = makeTitle({
      removedAt: NOW,
      removedReasonCode: 'rights_claim',
      muxPlaybackId: null,
    });
    mux.createSignedPlaybackId.mockRejectedValue(
      Object.assign(new Error('mux down'), { status: 503 }),
    );
    await expect(service.restore('staff-1', 'title-1')).rejects.toMatchObject({
      response: { code: 'cinema_mux_unavailable', statusCode: 502 },
    });
    expect(lockedTitle.removedAt).toEqual(NOW);
    expect(transactionManager.save).not.toHaveBeenCalled();
    expect(auditWriter).not.toHaveBeenCalled();
  });

  it('refuses a second takedown with 409 cinema_title_already_removed', async () => {
    lockedTitle = makeTitle({
      removedAt: NOW,
      removedReasonCode: 'staff_decision',
    });
    await expect(
      service.takeDown('staff-1', 'title-1', { reasonCode: 'rights_claim' }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_already_removed', statusCode: 409 },
    });
    expect(takedownReports.resolveWithin).not.toHaveBeenCalled();
    expect(stampRemoved).not.toHaveBeenCalled();
  });

  it('refuses a mismatched named report with 409 and changes nothing', async () => {
    takedownReports.resolveWithin.mockResolvedValue({ kind: 'mismatch' });
    await expect(
      service.takeDown('staff-1', 'title-1', {
        reasonCode: 'staff_decision',
        reportId: 'report-1',
      }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_takedown_report_mismatch', statusCode: 409 },
    });
    expect(stampRemoved).not.toHaveBeenCalled();
    expect(auditWriter).not.toHaveBeenCalled();
    expect(takedownReports.notifyReportersBestEffort).not.toHaveBeenCalled();
  });

  it('refuses a named report that is already resolved with 409 cinema_takedown_report_not_open', async () => {
    takedownReports.resolveWithin.mockResolvedValue({ kind: 'not_open' });
    await expect(
      service.takeDown('staff-1', 'title-1', {
        reasonCode: 'report_upheld',
        reportId: 'report-1',
      }),
    ).rejects.toMatchObject({
      response: { code: 'cinema_takedown_report_not_open', statusCode: 409 },
    });
    expect(stampRemoved).not.toHaveBeenCalled();
  });

  it('refuses to restore a filmmaker withdrawal', async () => {
    lockedTitle = makeTitle({
      removedAt: NOW,
      removedReasonCode: 'filmmaker_withdrawn',
    });
    await expect(service.restore('staff-1', 'title-1')).rejects.toMatchObject({
      response: { code: 'cinema_restore_filmmaker_withdrawn', statusCode: 409 },
    });
  });

  it('refuses to restore a live title with 409 cinema_title_not_removed', async () => {
    await expect(service.restore('staff-1', 'title-1')).rejects.toMatchObject({
      response: { code: 'cinema_title_not_removed', statusCode: 409 },
    });
  });

  it('restores and sends no notice for credits already notified', async () => {
    lockedTitle = makeTitle({
      removedAt: NOW,
      removedReasonCode: 'report_upheld',
      removedNote: 'Upheld',
      removedById: 'staff-2',
    });
    notices.mockResolvedValue([]);
    await service.restore('staff-1', 'title-1');
    expect(lockedTitle).toMatchObject({
      removedAt: null,
      removedReasonCode: null,
      removedNote: null,
      removedById: null,
      publishedAt: EARLIER,
    });
    expect(audit()).toMatchObject({ action: 'cinema_title_restored' });
    expect(notices).toHaveBeenCalledWith(transactionManager, {
      titleId: 'title-1',
    });
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('restores and announces a credit never notified', async () => {
    lockedTitle = makeTitle({
      removedAt: NOW,
      removedReasonCode: 'staff_decision',
    });
    notices.mockResolvedValue(['credit-2']);
    await service.restore('staff-1', 'title-1');
    expect(eventEmitter.emit).toHaveBeenCalledWith('cinema.credits.visible', {
      creditIds: ['credit-2'],
    });
  });

  it('deletes the row with an audit, then Mux assets and VTT objects best effort', async () => {
    cinema.deleteMuxAssetsBestEffort.mockRejectedValue(new Error('mux down'));
    storage.deleteObjectByReference.mockRejectedValue(new Error('s3 down'));
    await expect(
      service.deleteTitle('admin-1', 'title-1'),
    ).resolves.toBeUndefined();
    expect(transactionManager.find).toHaveBeenCalledWith(CinemaCaptionTrack, {
      where: { titleId: 'title-1' },
      select: { id: true, vttKey: true },
    });
    expect(transactionManager.delete).toHaveBeenCalledWith(CinemaTitle, {
      id: 'title-1',
    });
    expect(audit()).toMatchObject({
      action: 'cinema_title_deleted',
      subjectId: 'title-1',
      detail: 'Noite',
    });
    expect(cinema.deleteMuxAssetsBestEffort).toHaveBeenCalledWith(lockedTitle);
    expect(storage.deleteObjectByReference).toHaveBeenCalledWith(VTT_KEY);
    const deleteOrder = transactionManager.delete.mock.invocationCallOrder[0];
    const muxOrder =
      cinema.deleteMuxAssetsBestEffort.mock.invocationCallOrder[0];
    expect(deleteOrder).toBeLessThan(muxOrder ?? 0);
  });

  it('cancels waiting direct uploads after the delete commits, best effort', async () => {
    lockedTitle = makeTitle({
      muxUploadId: 'upload-1',
      pendingMuxUploadId: 'upload-2',
    });
    mux.cancelDirectUpload
      .mockRejectedValueOnce(new Error('mux down'))
      .mockResolvedValueOnce(undefined);
    await expect(
      service.deleteTitle('admin-1', 'title-1'),
    ).resolves.toBeUndefined();
    expect(mux.cancelDirectUpload).toHaveBeenNthCalledWith(1, 'upload-1');
    expect(mux.cancelDirectUpload).toHaveBeenNthCalledWith(2, 'upload-2');
    expect(cinema.deleteMuxAssetsBestEffort).toHaveBeenCalledWith(lockedTitle);
    const deleteOrder = transactionManager.delete.mock.invocationCallOrder[0];
    const cancelOrder = mux.cancelDirectUpload.mock.invocationCallOrder[0];
    expect(deleteOrder).toBeLessThan(cancelOrder ?? 0);
  });

  it('cancels nothing when the title has no upload in flight', async () => {
    await service.deleteTitle('admin-1', 'title-1');
    expect(mux.cancelDirectUpload).not.toHaveBeenCalled();
  });

  it('answers cinema_title_not_found for a missing title and deletes nothing', async () => {
    reader.loadTitleForUpdate.mockRejectedValue(
      Object.assign(new Error('missing'), {
        response: { code: 'cinema_title_not_found', statusCode: 404 },
      }),
    );
    await expect(
      service.deleteTitle('admin-1', 'title-1'),
    ).rejects.toMatchObject({
      response: { code: 'cinema_title_not_found', statusCode: 404 },
    });
    expect(cinema.deleteMuxAssetsBestEffort).not.toHaveBeenCalled();
  });
});

describe('AdminCinemaTitlesController metadata', () => {
  // Read through a record so the handler is never pulled off as a bound
  // method (the metadata lives on the function object itself).
  const removeHandler = (
    AdminCinemaTitlesController.prototype as unknown as Record<string, object>
  )['remove'];

  it('narrows DELETE to Admin with an empty StaffRoles', () => {
    expect(Reflect.getMetadata(ROLES_KEY, removeHandler as object)).toEqual([
      UserRole.Admin,
    ]);
    expect(
      Reflect.getMetadata(STAFF_ROLES_KEY, removeHandler as object),
    ).toEqual([]);
  });

  it('keeps the Maintainer rule on the class', () => {
    expect(Reflect.getMetadata(ROLES_KEY, AdminCinemaTitlesController)).toEqual(
      [UserRole.Moderator, UserRole.Admin],
    );
    expect(
      Reflect.getMetadata(STAFF_ROLES_KEY, AdminCinemaTitlesController),
    ).toEqual(['editorial']);
  });
});
