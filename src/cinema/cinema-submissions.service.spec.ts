import { BadRequestException, Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { DataSource, Repository } from 'typeorm';
import type { ModAuditService } from '../moderation/mod-audit.service';
import {
  SUBMISSION_JOIN_SQL,
  type SubmissionJoinSqlRow,
} from './cinema-submission-response';
import type { CinemaSubmissionVideoService } from './cinema-submission-video.service';
import {
  CINEMA_LOCK_SUBMITTER_SQL,
  CINEMA_OPEN_SUBMISSION_COUNT_SQL,
  CINEMA_PERSONA_OWNER_SQL,
  CinemaSubmissionsService,
} from './cinema-submissions.service';
import { stampTitleRemovedWithin } from './cinema-title-removal';
import type { CinemaService } from './cinema.service';
import {
  CinemaSubmissionVideoUploadDto,
  CreateCinemaSubmissionDto,
  UpdateCinemaSubmissionScreenerDto,
} from './dto/cinema-submission.dto';
import { CinemaOpenCall } from './entities/cinema-open-call.entity';
import { CinemaSubmission } from './entities/cinema-submission.entity';
import { CinemaTitle } from './entities/cinema-title.entity';
import type { MuxService } from './mux.service';

jest.mock('./cinema-title-removal', () => ({
  stampTitleRemovedWithin: jest.fn(),
}));

const NOW = new Date('2026-12-01T10:00:00.000Z');
const CREATED_AT = new Date('2026-11-30T09:00:00.000Z');
const PERSONA_ID = '0b1f3d2e-2d4a-4a54-9d0e-6f1d2c3b4a51';
const OPEN_CALL_ID = '5c1f3d2e-2d4a-4a54-9d0e-6f1d2c3b4a52';
const USER_ID = 'member-1';
const SUBMISSION_ID = 'sub-1';
const SIGNED_UPLOAD_URL = 'https://storage.mux.example/upload?sig=secret';
const VALID_UPLOAD_BODY: CinemaSubmissionVideoUploadDto = {
  byteSize: 10,
  contentType: 'video/mp4',
};

const validBody = {
  personaId: PERSONA_ID,
  title: 'Lavender Hours',
  directorName: 'Ines Rocha',
  runtimeMinutes: 14,
  format: 'narrative',
  synopsis: 'Two neighbours share a night shift.',
  captionAvailability: 'have',
  captionLanguages: ['en', 'pt'],
  screenerUrl: 'https://vimeo.com/123456',
  rightsConfirmed: true,
  termsVersion: 'cinema-screening-2026-11',
} as unknown as CreateCinemaSubmissionDto;

function buildJoinRow(submissionId: string): SubmissionJoinSqlRow {
  return {
    submission_id: submissionId,
    open_call_id: null,
    open_call_slug: null,
    open_call_title: null,
    persona_id: null,
    persona_handle: null,
    persona_display_name: null,
    persona_kind: null,
    persona_avatar_url: null,
    submitter_id: 'member-1',
    submitter_slug: 'ines',
    submitter_display_name: 'Ines Rocha',
    submitter_avatar_url: null,
    decided_by_name: null,
    created_title_slug: null,
    created_title_title: null,
  };
}

function buildSubmission(
  overrides: Partial<CinemaSubmission> = {},
): CinemaSubmission {
  return {
    id: 'sub-1',
    submitterUserId: 'member-1',
    personaId: null,
    openCallId: null,
    status: 'received',
    title: 'Lavender Hours',
    originalTitle: null,
    directorName: 'Ines Rocha',
    year: null,
    runtimeMinutes: 14,
    country: null,
    language: null,
    format: 'narrative',
    synopsis: 'Two neighbours share a night shift.',
    statement: null,
    contentNotes: [],
    captionAvailability: 'have',
    captionLanguages: [],
    posterKey: null,
    screenerUrl: 'https://vimeo.com/123456',
    videoStatus: 'none',
    videoFailureReason: null,
    muxUploadId: null,
    muxAssetId: null,
    muxPlaybackId: null,
    replacedMuxAssetId: null,
    videoDurationSeconds: null,
    videoAspectRatio: null,
    videoLastEventAt: null,
    notes: null,
    rightsConfirmedAt: CREATED_AT,
    termsVersion: 'cinema-screening-2026-11',
    decidedById: null,
    decidedAt: null,
    decisionNote: null,
    createdTitleId: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

describe('CinemaSubmissionsService', () => {
  const stamp = jest.mocked(stampTitleRemovedWithin);
  let manager: {
    query: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
  };
  let dataSource: { transaction: jest.Mock; query: jest.Mock };
  let submissions: { find: jest.Mock; findOne: jest.Mock };
  let openCalls: { findOne: jest.Mock };
  let modAudit: { writeAuditLog: jest.Mock };
  let mux: {
    createDirectUpload: jest.Mock;
    cancelDirectUpload: jest.Mock;
    deleteAsset: jest.Mock;
  };
  let submissionVideo: {
    releaseClosedSubmissionVideo: jest.Mock;
    cancelUploadAndDeleteItsAsset: jest.Mock;
  };
  let cinema: { releaseWithdrawnTitleAssets: jest.Mock };
  let transactionCommitted: jest.Mock;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;
  let service: CinemaSubmissionsService;
  let isPersonaOwner: boolean;
  let personaKind: string;

  beforeEach(() => {
    personaKind = 'filmmaker';
    stamp.mockReset();
    stamp.mockResolvedValue('stamped');
    isPersonaOwner = true;
    manager = {
      query: jest.fn((sql: string) => {
        if (sql === CINEMA_LOCK_SUBMITTER_SQL) {
          return Promise.resolve([{ id: 'member-1' }]);
        }
        if (sql === CINEMA_OPEN_SUBMISSION_COUNT_SQL) {
          return Promise.resolve([{ count: 0 }]);
        }
        return Promise.resolve([]);
      }),
      create: jest.fn((_entity: unknown, values: object) => ({ ...values })),
      save: jest.fn((entity: object) =>
        Promise.resolve({ id: 'sub-new', ...entity }),
      ),
      findOne: jest.fn(),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    transactionCommitted = jest.fn();
    dataSource = {
      transaction: jest.fn(
        async (work: (entityManager: unknown) => Promise<unknown>) => {
          const result = await work(manager);
          transactionCommitted();
          return result;
        },
      ),
      query: jest.fn((sql: string, parameters?: unknown[]) => {
        if (sql === CINEMA_PERSONA_OWNER_SQL) {
          return Promise.resolve(isPersonaOwner ? [{ kind: personaKind }] : []);
        }
        if (sql === SUBMISSION_JOIN_SQL) {
          const ids = (parameters?.[0] ?? []) as string[];
          return Promise.resolve(ids.map((id) => buildJoinRow(id)));
        }
        return Promise.resolve([]);
      }),
    };
    submissions = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(buildSubmission({ id: 'sub-new' })),
    };
    openCalls = { findOne: jest.fn() };
    modAudit = { writeAuditLog: jest.fn().mockResolvedValue('audit-1') };
    mux = {
      createDirectUpload: jest.fn().mockResolvedValue({
        uploadId: 'upload-2',
        uploadUrl: SIGNED_UPLOAD_URL,
      }),
      cancelDirectUpload: jest.fn().mockResolvedValue(undefined),
      deleteAsset: jest.fn().mockResolvedValue(undefined),
    };
    submissionVideo = {
      releaseClosedSubmissionVideo: jest.fn().mockResolvedValue(undefined),
      cancelUploadAndDeleteItsAsset: jest.fn().mockResolvedValue(true),
    };
    cinema = { releaseWithdrawnTitleAssets: jest.fn().mockResolvedValue(true) };
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    service = new CinemaSubmissionsService(
      dataSource as unknown as DataSource,
      submissions as unknown as Repository<CinemaSubmission>,
      openCalls as unknown as Repository<CinemaOpenCall>,
      modAudit as unknown as ModAuditService,
      mux as unknown as MuxService,
      submissionVideo as unknown as CinemaSubmissionVideoService,
      cinema as unknown as CinemaService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function insertedSubmission(): Partial<CinemaSubmission> {
    const [entity] = manager.save.mock.calls[0] as [Partial<CinemaSubmission>];
    return entity;
  }

  function savedSubmission(): Partial<CinemaSubmission> {
    const saveCalls = manager.save.mock.calls as [Partial<CinemaSubmission>][];
    const lastCall = saveCalls[saveCalls.length - 1];
    if (!lastCall) {
      throw new Error('expected manager.save to have been called');
    }
    return lastCall[0];
  }

  /** The unlocked read and the locked re-read both answer this row. */
  function rowIs(overrides: Partial<CinemaSubmission>): void {
    submissions.findOne.mockResolvedValue(buildSubmission(overrides));
    manager.findOne.mockImplementation((entity: unknown) =>
      Promise.resolve(
        entity === CinemaSubmission ? buildSubmission(overrides) : null,
      ),
    );
  }

  function transactionFails(): void {
    dataSource.transaction.mockRejectedValueOnce(new Error('connection reset'));
  }

  function callOrder(mock: jest.Mock): number {
    return mock.mock.invocationCallOrder[0] ?? -1;
  }

  it('serves the current terms', () =>
    expect(service.getTerms()).toEqual({
      version: 'cinema-screening-2026-11',
      text: expect.stringContaining('our team accepts it'),
      effectiveFrom: '2026-11-29',
    }));

  it('answers 422 cinema_rights_not_confirmed when rightsConfirmed is missing or false', async () => {
    for (const rightsConfirmed of [undefined, false]) {
      await expect(
        service.create('member-1', { ...validBody, rightsConfirmed }, NOW),
      ).rejects.toMatchObject({
        response: { code: 'cinema_rights_not_confirmed', statusCode: 422 },
      });
    }
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('answers 409 cinema_terms_version_outdated for an old version', async () => {
    await expect(
      service.create(
        'member-1',
        { ...validBody, termsVersion: 'cinema-screening-2025-01' },
        NOW,
      ),
    ).rejects.toMatchObject({
      response: { code: 'cinema_terms_version_outdated', statusCode: 409 },
    });
  });

  it('refuses an http screener URL on write', async () => {
    const insecureBody = {
      ...validBody,
      screenerUrl: 'http://vimeo.com/1',
    };
    expect(
      (
        await validate(plainToInstance(CreateCinemaSubmissionDto, insecureBody))
      ).map((error) => error.property),
    ).toEqual(['screenerUrl']);
    await expect(
      service.create('member-1', insecureBody),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('accepts a valid body at the DTO layer', async () => {
    const errors = await validate(
      plainToInstance(CreateCinemaSubmissionDto, {
        ...validBody,
        contentNotes: [{ topic: 'Grief', startSeconds: 10, endSeconds: 40 }],
      }),
    );
    expect(errors).toEqual([]);
  });

  it('refuses a content note that ends before it starts at the DTO layer', async () => {
    const errors = await validate(
      plainToInstance(CreateCinemaSubmissionDto, {
        ...validBody,
        contentNotes: [{ topic: 'Grief', startSeconds: 40, endSeconds: 10 }],
      }),
    );
    expect(errors.map((error) => error.property)).toEqual(['contentNotes']);
  });

  it('answers 422 cinema_submission_persona_required without a persona, before any database read', async () => {
    for (const personaId of [undefined, null, '']) {
      await expect(
        service.create('member-1', { ...validBody, personaId }, NOW),
      ).rejects.toMatchObject({
        response: {
          code: 'cinema_submission_persona_required',
          statusCode: 422,
        },
      });
    }
    expect(dataSource.query).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('accepts a body without a persona at the DTO layer so the service names the cause', async () => {
    const errors = await validate(
      plainToInstance(CreateCinemaSubmissionDto, {
        ...validBody,
        personaId: undefined,
      }),
    );
    expect(errors).toEqual([]);
  });

  it('stores the credited persona after checking the caller owns it', async () => {
    await service.create('member-1', validBody, NOW);
    expect(dataSource.query).toHaveBeenCalledWith(CINEMA_PERSONA_OWNER_SQL, [
      PERSONA_ID,
      'member-1',
    ]);
    expect(insertedSubmission()).toMatchObject({ personaId: PERSONA_ID });
  });

  it('answers 403 cinema_not_persona_owner for a persona the caller does not run', async () => {
    isPersonaOwner = false;
    await expect(
      service.create('member-1', { ...validBody, personaId: PERSONA_ID }, NOW),
    ).rejects.toMatchObject({
      response: { code: 'cinema_not_persona_owner', statusCode: 403 },
    });
    expect(dataSource.query).toHaveBeenCalledWith(CINEMA_PERSONA_OWNER_SQL, [
      PERSONA_ID,
      'member-1',
    ]);
  });

  it('answers 422 cinema_submission_persona_kind for a persona that makes no films or videos', async () => {
    personaKind = 'poet';
    await expect(
      service.create('member-1', { ...validBody, personaId: PERSONA_ID }, NOW),
    ).rejects.toMatchObject({
      response: { code: 'cinema_submission_persona_kind', statusCode: 422 },
    });
  });

  it('answers 409 cinema_open_call_closed after the deadline and 404 for a draft call', async () => {
    const body = { ...validBody, openCallId: OPEN_CALL_ID };
    openCalls.findOne.mockResolvedValueOnce({
      id: OPEN_CALL_ID,
      status: 'published',
      deadlineAt: new Date('2026-12-01T10:00:00.000Z'),
    });
    await expect(service.create('member-1', body, NOW)).rejects.toMatchObject({
      response: { code: 'cinema_open_call_closed', statusCode: 409 },
    });
    openCalls.findOne.mockResolvedValueOnce({
      id: OPEN_CALL_ID,
      status: 'draft',
      deadlineAt: new Date('2027-01-01T00:00:00.000Z'),
    });
    await expect(service.create('member-1', body, NOW)).rejects.toMatchObject({
      response: { code: 'cinema_open_call_not_found', statusCode: 404 },
    });
    openCalls.findOne.mockResolvedValueOnce(null);
    await expect(service.create('member-1', body, NOW)).rejects.toMatchObject({
      response: { code: 'cinema_open_call_not_found', statusCode: 404 },
    });
  });

  it('answers 422 cinema_upload_wrong_kind for a poster key of another upload kind', async () => {
    await expect(
      service.create(
        'member-1',
        { ...validBody, posterKey: 'https://example.com/poster.jpg' },
        NOW,
      ),
    ).rejects.toMatchObject({
      response: { code: 'cinema_upload_wrong_kind', statusCode: 422 },
    });
  });

  it('answers 409 cinema_submission_limit for a sixth open submission under the member row lock', async () => {
    manager.query
      .mockResolvedValueOnce([{ id: 'member-1' }])
      .mockResolvedValueOnce([{ count: 5 }]);
    await expect(
      service.create('member-1', validBody, NOW),
    ).rejects.toMatchObject({
      response: { code: 'cinema_submission_limit', statusCode: 409 },
    });
    expect(manager.query.mock.calls[0]).toEqual([
      CINEMA_LOCK_SUBMITTER_SQL,
      ['member-1'],
    ]);
    expect(manager.save).not.toHaveBeenCalled();
  });

  it('counts only received and in_review submissions', async () => {
    await service.create('member-1', validBody, NOW);
    expect(manager.query).toHaveBeenCalledWith(
      CINEMA_OPEN_SUBMISSION_COUNT_SQL,
      ['member-1', ['received', 'in_review']],
    );
  });

  it('stores the rights evidence', async () => {
    await service.create('member-1', validBody, NOW);
    expect(insertedSubmission()).toMatchObject({
      status: 'received',
      rightsConfirmedAt: NOW,
      termsVersion: 'cinema-screening-2026-11',
      submitterUserId: 'member-1',
    });
  });

  it('answers with the member shape and never the screener URL or notes', async () => {
    const result = await service.create('member-1', validBody, NOW);
    expect(result).toMatchObject({ id: 'sub-new', status: 'received' });
    expect(JSON.stringify(result)).not.toContain('vimeo');
    expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
  });

  it('reads a missing filmDelivery as link and requires a screener link', async () => {
    await expect(
      service.create(USER_ID, { ...validBody, screenerUrl: undefined }, NOW),
    ).rejects.toMatchObject({
      response: { code: 'cinema_screener_url_required', statusCode: 422 },
    });
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('creates a link submission with no file to wait for', async () => {
    await service.create(USER_ID, { ...validBody, filmDelivery: 'link' }, NOW);
    expect(savedSubmission()).toMatchObject({
      videoStatus: 'none',
      videoLastEventAt: null,
      screenerUrl: 'https://vimeo.com/123456',
    });
  });

  it('creates an upload submission waiting for its file, with no Mux call', async () => {
    await service.create(
      USER_ID,
      { ...validBody, filmDelivery: 'upload', screenerUrl: undefined },
      NOW,
    );
    expect(savedSubmission()).toMatchObject({
      videoStatus: 'awaiting_upload',
      videoLastEventAt: NOW,
      screenerUrl: null,
    });
    expect(mux.createDirectUpload).not.toHaveBeenCalled();
  });

  it('stores a screener link sent with an upload submission and still refuses http', async () => {
    await service.create(
      USER_ID,
      { ...validBody, filmDelivery: 'upload' },
      NOW,
    );
    expect(savedSubmission()).toMatchObject({
      videoStatus: 'awaiting_upload',
      screenerUrl: 'https://vimeo.com/123456',
    });
    await expect(
      service.create(
        USER_ID,
        {
          ...validBody,
          filmDelivery: 'upload',
          screenerUrl: 'http://vimeo.com/1',
        },
        NOW,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts a body without a screener link and refuses an unknown delivery at the DTO layer', async () => {
    expect(
      await validate(
        plainToInstance(CreateCinemaSubmissionDto, {
          ...validBody,
          filmDelivery: 'upload',
          screenerUrl: undefined,
        }),
      ),
    ).toEqual([]);
    const errors = await validate(
      plainToInstance(CreateCinemaSubmissionDto, {
        ...validBody,
        filmDelivery: 'courier',
      }),
    );
    expect(errors.map((error) => error.property)).toEqual(['filmDelivery']);
  });

  it('validates the upload and screener bodies at the DTO layer', async () => {
    expect(
      await validate(
        plainToInstance(CinemaSubmissionVideoUploadDto, {
          byteSize: '21474836480',
          contentType: 'video/mp4',
        }),
      ),
    ).toEqual([]);
    const uploadErrors = await validate(
      plainToInstance(CinemaSubmissionVideoUploadDto, {
        byteSize: 0,
        contentType: 'x'.repeat(101),
      }),
    );
    expect(uploadErrors.map((error) => error.property)).toEqual([
      'byteSize',
      'contentType',
    ]);
    const screenerErrors = await validate(
      plainToInstance(UpdateCinemaSubmissionScreenerDto, {}),
    );
    expect(screenerErrors.map((error) => error.property)).toEqual([
      'screenerUrl',
    ]);
    expect(
      await validate(
        plainToInstance(UpdateCinemaSubmissionScreenerDto, {
          screenerUrl: '  https://vimeo.com/2  ',
        }),
      ),
    ).toEqual([]);
  });

  it('lists the caller submissions newest first, capped at 200', async () => {
    submissions.find.mockResolvedValueOnce([
      buildSubmission({ id: 'sub-2' }),
      buildSubmission({ id: 'sub-1' }),
    ]);
    const result = await service.listMine('member-1');
    expect(submissions.find).toHaveBeenCalledWith({
      where: { submitterUserId: 'member-1' },
      order: { createdAt: 'DESC', id: 'DESC' },
      take: 200,
    });
    expect(result.map((item) => item.id)).toEqual(['sub-2', 'sub-1']);
  });

  describe('withdraw', () => {
    const title = { id: 'title-1', removedAt: null } as unknown as CinemaTitle;

    function lockRows(submission: CinemaSubmission | null): void {
      manager.findOne.mockImplementation((entity: unknown) => {
        if (entity === CinemaSubmission) return Promise.resolve(submission);
        if (entity === CinemaTitle) return Promise.resolve(title);
        return Promise.resolve(null);
      });
    }

    it('withdrawing an accepted submission takes its title down at once with the submitter as actor', async () => {
      lockRows(
        buildSubmission({ status: 'accepted', createdTitleId: 'title-1' }),
      );
      await service.withdraw('member-1', 'sub-1');
      expect(manager.findOne).toHaveBeenCalledWith(CinemaSubmission, {
        where: { id: 'sub-1' },
        lock: { mode: 'pessimistic_write' },
      });
      expect(stamp).toHaveBeenCalledWith(manager, title, {
        reasonCode: 'filmmaker_withdrawn',
        note: null,
        removedById: null,
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'member-1',
        'cinema_title_taken_down',
        'filmmaker_withdrawn',
        'title-1: via=submission_withdrawn',
        undefined,
        manager,
        null,
      );
    });

    it('marks the submission withdrawn', async () => {
      const submission = buildSubmission({ status: 'in_review' });
      lockRows(submission);
      await service.withdraw('member-1', 'sub-1');
      expect(submission.status).toBe('withdrawn');
      expect(manager.save).toHaveBeenCalledWith(submission);
      expect(stamp).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('writes no audit row when the title was already down for the same reason', async () => {
      lockRows(
        buildSubmission({ status: 'accepted', createdTitleId: 'title-1' }),
      );
      stamp.mockResolvedValueOnce('unchanged');
      await service.withdraw('member-1', 'sub-1');
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('audits a reason change on a title that was already taken down', async () => {
      lockRows(
        buildSubmission({ status: 'accepted', createdTitleId: 'title-1' }),
      );
      stamp.mockResolvedValueOnce('reason_changed');
      await service.withdraw('member-1', 'sub-1');
      expect(modAudit.writeAuditLog).toHaveBeenCalledTimes(1);
    });

    it('answers 409 cinema_submission_not_withdrawable for a declined submission', async () => {
      for (const status of ['declined', 'withdrawn'] as const) {
        lockRows(buildSubmission({ status }));
        await expect(
          service.withdraw('member-1', 'sub-1'),
        ).rejects.toMatchObject({
          response: {
            code: 'cinema_submission_not_withdrawable',
            statusCode: 409,
          },
        });
      }
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('releases the file after a withdraw commits', async () => {
      lockRows(buildSubmission({ status: 'in_review', muxAssetId: 'asset-1' }));
      await service.withdraw(USER_ID, SUBMISSION_ID);
      expect(submissionVideo.releaseClosedSubmissionVideo).toHaveBeenCalledWith(
        SUBMISSION_ID,
      );
      expect(
        callOrder(submissionVideo.releaseClosedSubmissionVideo),
      ).toBeGreaterThan(callOrder(transactionCommitted));
      expect(cinema.releaseWithdrawnTitleAssets).not.toHaveBeenCalled();
    });

    it('takes the film down and releases its assets when an accepted submission is withdrawn', async () => {
      lockRows(
        buildSubmission({ status: 'accepted', createdTitleId: 'title-1' }),
      );
      await service.withdraw(USER_ID, SUBMISSION_ID);
      expect(stamp).toHaveBeenCalled();
      expect(cinema.releaseWithdrawnTitleAssets).toHaveBeenCalledWith(
        'title-1',
      );
      expect(callOrder(cinema.releaseWithdrawnTitleAssets)).toBeGreaterThan(
        callOrder(transactionCommitted),
      );
      expect(
        submissionVideo.releaseClosedSubmissionVideo,
      ).not.toHaveBeenCalled();
    });

    it('releases nothing when the withdraw is refused', async () => {
      lockRows(buildSubmission({ status: 'declined' }));
      await expect(
        service.withdraw(USER_ID, SUBMISSION_ID),
      ).rejects.toMatchObject({
        response: { code: 'cinema_submission_not_withdrawable' },
      });
      expect(
        submissionVideo.releaseClosedSubmissionVideo,
      ).not.toHaveBeenCalled();
      expect(cinema.releaseWithdrawnTitleAssets).not.toHaveBeenCalled();
    });

    it('answers 404 cinema_submission_not_found for another member submission', async () => {
      lockRows(buildSubmission({ submitterUserId: 'someone-else' }));
      await expect(service.withdraw('member-1', 'sub-1')).rejects.toMatchObject(
        {
          response: { code: 'cinema_submission_not_found', statusCode: 404 },
        },
      );
      lockRows(null);
      await expect(
        service.withdraw('member-1', 'missing'),
      ).rejects.toMatchObject({
        response: { code: 'cinema_submission_not_found', statusCode: 404 },
      });
      expect(stamp).not.toHaveBeenCalled();
    });
  });

  describe('requestVideoUpload', () => {
    beforeEach(() => {
      rowIs({ status: 'received', videoStatus: 'awaiting_upload' });
    });

    it.each([
      [
        "someone else's submission",
        { submitterUserId: 'other' },
        {},
        'cinema_submission_not_found',
        404,
      ],
      [
        'a declined submission',
        { status: 'declined' },
        {},
        'cinema_submission_video_locked',
        409,
      ],
      [
        'a non-video file',
        {},
        { contentType: 'application/pdf' },
        'cinema_video_wrong_type',
        422,
      ],
      [
        'a file over 20 GB',
        {},
        { byteSize: 21474836481 },
        'cinema_video_too_large',
        422,
      ],
      [
        'a file still processing',
        { videoStatus: 'processing' },
        {},
        'cinema_upload_already_processing',
        409,
      ],
    ] as const)(
      'refuses an upload for %s',
      async (_case, row, body, code, statusCode) => {
        rowIs(row);
        await expect(
          service.requestVideoUpload(USER_ID, SUBMISSION_ID, {
            ...VALID_UPLOAD_BODY,
            ...body,
          }),
        ).rejects.toMatchObject({ response: { code, statusCode } });
        expect(mux.createDirectUpload).not.toHaveBeenCalled();
        expect(dataSource.transaction).not.toHaveBeenCalled();
      },
    );

    it('answers 404 for a missing submission', async () => {
      submissions.findOne.mockResolvedValue(null);
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).rejects.toMatchObject({
        response: { code: 'cinema_submission_not_found', statusCode: 404 },
      });
    });

    it('checks the owner before the status and the status before the file', async () => {
      rowIs({ submitterUserId: 'other', status: 'declined' });
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, {
          byteSize: 21474836481,
          contentType: 'application/pdf',
        }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_submission_not_found' },
      });
      rowIs({ status: 'accepted' });
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, {
          byteSize: 21474836481,
          contentType: 'application/pdf',
        }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_submission_video_locked' },
      });
    });

    it('accepts a file of exactly 20 GB', async () => {
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, {
          byteSize: 21474836480,
          contentType: 'video/quicktime',
        }),
      ).resolves.toEqual({
        uploadId: 'upload-2',
        uploadUrl: SIGNED_UPLOAD_URL,
      });
    });

    it('cancels the waiting upload before minting a new one', async () => {
      rowIs({ videoStatus: 'awaiting_upload', muxUploadId: 'upload-1' });
      await service.requestVideoUpload(
        USER_ID,
        SUBMISSION_ID,
        VALID_UPLOAD_BODY,
      );
      expect(
        submissionVideo.cancelUploadAndDeleteItsAsset,
      ).toHaveBeenCalledWith(SUBMISSION_ID, 'upload-1', [null, null]);
      expect(
        callOrder(submissionVideo.cancelUploadAndDeleteItsAsset),
      ).toBeLessThan(callOrder(mux.createDirectUpload));
      expect(callOrder(mux.createDirectUpload)).toBeLessThan(
        callOrder(dataSource.transaction),
      );
      expect(savedSubmission()).toMatchObject({
        muxUploadId: 'upload-2',
        videoStatus: 'awaiting_upload',
      });
    });

    it('answers 502 without minting when Mux will not confirm the waiting upload cancelled', async () => {
      rowIs({
        videoStatus: 'awaiting_upload',
        muxUploadId: 'upload-1',
        replacedMuxAssetId: 'asset-old',
      });
      submissionVideo.cancelUploadAndDeleteItsAsset.mockResolvedValueOnce(
        false,
      );
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).rejects.toMatchObject({
        response: { code: 'cinema_mux_unavailable', statusCode: 502 },
      });
      expect(
        submissionVideo.cancelUploadAndDeleteItsAsset,
      ).toHaveBeenCalledWith(SUBMISSION_ID, 'upload-1', [null, 'asset-old']);
      expect(mux.createDirectUpload).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
      expect(manager.update).not.toHaveBeenCalled();
    });

    it('mints a 24 hour upload and parks the ready file as replaced', async () => {
      rowIs({
        videoStatus: 'ready',
        muxAssetId: 'asset-old',
        muxPlaybackId: 'playback-old',
        videoDurationSeconds: 840,
        videoAspectRatio: '16:9',
        replacedMuxAssetId: 'asset-older',
      });
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).resolves.toEqual({
        uploadId: 'upload-2',
        uploadUrl: SIGNED_UPLOAD_URL,
      });
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-older');
      expect(mux.createDirectUpload).toHaveBeenCalledWith(
        `submission:${SUBMISSION_ID}`,
        { timeoutSeconds: 86400 },
      );
      expect(manager.findOne).toHaveBeenCalledWith(CinemaSubmission, {
        where: { id: SUBMISSION_ID },
        lock: { mode: 'pessimistic_write' },
      });
      expect(savedSubmission()).toMatchObject({
        muxUploadId: 'upload-2',
        muxAssetId: null,
        muxPlaybackId: null,
        videoDurationSeconds: null,
        videoAspectRatio: null,
        replacedMuxAssetId: 'asset-old',
        videoStatus: 'awaiting_upload',
        videoFailureReason: null,
      });
      expect(savedSubmission().videoLastEventAt).toBeInstanceOf(Date);
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('answers 502 without minting when Mux will not delete the earlier replaced file', async () => {
      rowIs({
        videoStatus: 'ready',
        muxAssetId: 'asset-old',
        replacedMuxAssetId: 'asset-older',
      });
      mux.deleteAsset.mockRejectedValueOnce(
        Object.assign(new Error('mux down'), { status: 503 }),
      );
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).rejects.toMatchObject({
        response: { code: 'cinema_mux_unavailable', statusCode: 502 },
      });
      expect(mux.createDirectUpload).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('nulls a failed row leftover asset once Mux deleted it', async () => {
      rowIs({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_processing_failed',
        muxAssetId: 'asset-broken',
      });
      await service.requestVideoUpload(
        USER_ID,
        SUBMISSION_ID,
        VALID_UPLOAD_BODY,
      );
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-broken');
      expect(savedSubmission()).toMatchObject({
        muxAssetId: null,
        muxUploadId: 'upload-2',
        videoStatus: 'awaiting_upload',
        videoFailureReason: null,
      });
    });

    it('answers 502 without minting when Mux will not delete a failed row leftover file', async () => {
      rowIs({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_processing_failed',
        muxAssetId: 'asset-broken',
      });
      mux.deleteAsset.mockRejectedValueOnce(
        Object.assign(new Error('mux down'), { status: 503 }),
      );
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).rejects.toMatchObject({
        response: { code: 'cinema_mux_unavailable', statusCode: 502 },
      });
      expect(mux.deleteAsset).toHaveBeenCalledWith('asset-broken');
      expect(mux.createDirectUpload).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('mints over a row the cancelled earlier upload moved to failed meanwhile', async () => {
      submissions.findOne.mockResolvedValue(
        buildSubmission({
          videoStatus: 'awaiting_upload',
          muxUploadId: 'upload-1',
        }),
      );
      manager.findOne.mockResolvedValue(
        buildSubmission({
          videoStatus: 'failed',
          videoFailureReason: 'cinema_video_upload_failed',
          muxUploadId: 'upload-1',
        }),
      );
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).resolves.toEqual({
        uploadId: 'upload-2',
        uploadUrl: SIGNED_UPLOAD_URL,
      });
      expect(savedSubmission()).toMatchObject({
        muxUploadId: 'upload-2',
        muxAssetId: null,
        videoStatus: 'awaiting_upload',
        videoFailureReason: null,
      });
      expect(
        submissionVideo.cancelUploadAndDeleteItsAsset,
      ).toHaveBeenCalledWith(SUBMISSION_ID, 'upload-1', [null, null]);
      expect(mux.cancelDirectUpload).not.toHaveBeenCalledWith('upload-2');
    });

    it('refuses a concurrent mint that finds another upload under the lock and cancels its own', async () => {
      submissions.findOne.mockResolvedValue(
        buildSubmission({
          videoStatus: 'awaiting_upload',
          muxUploadId: 'upload-1',
        }),
      );
      manager.findOne.mockResolvedValue(
        buildSubmission({
          videoStatus: 'awaiting_upload',
          muxUploadId: 'upload-from-another-request',
        }),
      );
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).rejects.toMatchObject({
        response: { code: 'cinema_upload_already_processing', statusCode: 409 },
      });
      expect(mux.cancelDirectUpload).toHaveBeenLastCalledWith('upload-2');
      expect(mux.cancelDirectUpload).not.toHaveBeenCalledWith(
        'upload-from-another-request',
      );
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('accepts an upper-case video content type', async () => {
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, {
          byteSize: 10,
          contentType: 'Video/MP4',
        }),
      ).resolves.toEqual({
        uploadId: 'upload-2',
        uploadUrl: SIGNED_UPLOAD_URL,
      });
    });

    it('answers 502 cinema_mux_unavailable when Mux refuses', async () => {
      mux.createDirectUpload.mockRejectedValueOnce(
        Object.assign(new Error(`refused ${SIGNED_UPLOAD_URL}`), {
          status: 500,
        }),
      );
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).rejects.toMatchObject({
        response: { code: 'cinema_mux_unavailable', statusCode: 502 },
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        `Mux refused a direct upload for submission ${SUBMISSION_ID}: Error status 500`,
      );
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(
        'storage.mux.example',
      );
    });

    it('cancels the minted upload and answers the same code when the row changed meanwhile', async () => {
      submissions.findOne.mockResolvedValue(
        buildSubmission({ videoStatus: 'awaiting_upload' }),
      );
      manager.findOne.mockResolvedValue(
        buildSubmission({ videoStatus: 'processing' }),
      );
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).rejects.toMatchObject({
        response: { code: 'cinema_upload_already_processing', statusCode: 409 },
      });
      expect(mux.cancelDirectUpload).toHaveBeenCalledWith('upload-2');
      expect(callOrder(mux.cancelDirectUpload)).toBeGreaterThan(
        callOrder(dataSource.transaction),
      );
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('answers 409 locked when the submission was decided while the upload was minted', async () => {
      submissions.findOne.mockResolvedValue(buildSubmission());
      manager.findOne.mockResolvedValue(
        buildSubmission({ status: 'declined' }),
      );
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).rejects.toMatchObject({
        response: { code: 'cinema_submission_video_locked', statusCode: 409 },
      });
      expect(mux.cancelDirectUpload).toHaveBeenCalledWith('upload-2');
    });

    it('never logs the upload URL, even when the transaction fails after the mint', async () => {
      mux.cancelDirectUpload.mockRejectedValue(
        Object.assign(new Error(`cannot cancel ${SIGNED_UPLOAD_URL}`), {
          status: 500,
        }),
      );
      transactionFails();
      await expect(
        service.requestVideoUpload(USER_ID, SUBMISSION_ID, VALID_UPLOAD_BODY),
      ).rejects.toBeDefined();
      const everyLogCall = JSON.stringify([
        warnSpy.mock.calls,
        errorSpy.mock.calls,
        logSpy.mock.calls,
      ]);
      expect(everyLogCall).not.toContain('storage.mux.example');
      expect(everyLogCall).not.toContain('upload-2');
      expect(mux.cancelDirectUpload).toHaveBeenCalledWith('upload-2');
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });
  });

  describe('updateScreener', () => {
    it('replaces the screener link on an open submission and leaves the file alone', async () => {
      rowIs({
        status: 'in_review',
        videoStatus: 'ready',
        muxAssetId: 'asset-1',
      });
      const result = await service.updateScreener(USER_ID, SUBMISSION_ID, {
        screenerUrl: 'https://vimeo.com/999',
      });
      expect(manager.findOne).toHaveBeenCalledWith(CinemaSubmission, {
        where: { id: SUBMISSION_ID },
        lock: { mode: 'pessimistic_write' },
      });
      expect(manager.update).toHaveBeenCalledWith(
        CinemaSubmission,
        { id: SUBMISSION_ID },
        { screenerUrl: 'https://vimeo.com/999' },
      );
      expect(manager.save).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain('vimeo');
      expect(mux.deleteAsset).not.toHaveBeenCalled();
    });

    it('refuses a screener change once the submission is decided', async () => {
      for (const status of ['accepted', 'declined', 'withdrawn'] as const) {
        rowIs({ status });
        await expect(
          service.updateScreener(USER_ID, SUBMISSION_ID, {
            screenerUrl: 'https://vimeo.com/999',
          }),
        ).rejects.toMatchObject({
          response: {
            code: 'cinema_submission_video_locked',
            statusCode: 409,
          },
        });
      }
      expect(manager.update).not.toHaveBeenCalled();
    });

    it('answers 404 for someone else and refuses an http link', async () => {
      rowIs({ submitterUserId: 'other' });
      await expect(
        service.updateScreener(USER_ID, SUBMISSION_ID, {
          screenerUrl: 'https://vimeo.com/999',
        }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_submission_not_found', statusCode: 404 },
      });
      rowIs({});
      await expect(
        service.updateScreener(USER_ID, SUBMISSION_ID, {
          screenerUrl: 'http://vimeo.com/999',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(manager.update).not.toHaveBeenCalled();
    });
  });
});
