import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { DataSource } from 'typeorm';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import type { ModAuditService } from '../moderation/mod-audit.service';
import type { StorageService } from '../storage/storage.service';
import type { CinemaSubmissionVideoService } from './cinema-submission-video.service';
import type { MuxService } from './mux.service';
import {
  AdminCinemaSubmissionsService,
  CINEMA_TITLE_SLUG_LOCK_SQL,
} from './admin-cinema-submissions.service';
import type { CinemaSubmissionStatus } from './cinema.constants';
import { CINEMA_SUBMISSION_DECIDED } from './cinema.events';
import { LINKABLE_PERSONA_SQL } from './cinema-persona-checks';
import {
  SUBMISSION_JOIN_SQL,
  type SubmissionJoinSqlRow,
} from './cinema-submission-response';
import {
  AcceptCinemaSubmissionDto,
  DeclineCinemaSubmissionDto,
  SetCinemaSubmissionStatusDto,
} from './dto/admin-cinema-submission.dto';
import { CinemaContentNote } from './entities/cinema-content-note.entity';
import { CinemaSubmission } from './entities/cinema-submission.entity';
import { CinemaTitleCredit } from './entities/cinema-title-credit.entity';
import { CinemaTitle, TitleStatus } from './entities/cinema-title.entity';

const SUBMISSION_ID = 'c1000000-0000-4000-8000-000000000001';
const SUBMITTER_ID = 'c1000000-0000-4000-8000-000000000002';
const STAFF_ID = 'c1000000-0000-4000-8000-000000000003';
const PERSONA_ID = 'c1000000-0000-4000-8000-000000000004';
const TITLE_ID = 'c1000000-0000-4000-8000-000000000005';
const UUID = 'c1000000-0000-4000-8000-000000000006';
const SUBMITTER_POSTER_KEY = `cinema-posters/${SUBMITTER_ID}/${UUID}.jpg`;
const COPIED_POSTER_KEY = `cinema-posters/${STAFF_ID}/${UUID}.jpg`;
const SCREENER_URL = 'https://vimeo.com/123456?pw:secret';
const SUBMISSION_NOTES = 'pw: hunter2 for the screener';

const staff = { userId: STAFF_ID, role: 'moderator' } as CurrentUserData;

function buildSubmission(
  overrides: Partial<CinemaSubmission> = {},
): CinemaSubmission {
  return {
    id: SUBMISSION_ID,
    submitterUserId: SUBMITTER_ID,
    personaId: PERSONA_ID,
    openCallId: null,
    status: 'received',
    title: 'Night',
    originalTitle: null,
    directorName: 'Ana Lima',
    year: 2024,
    runtimeMinutes: 12,
    country: 'PT',
    language: 'pt',
    format: 'narrative',
    synopsis: 'Synopsis',
    statement: 'Statement',
    contentNotes: [
      { topic: 'Strobing', detail: null, startSeconds: 10, endSeconds: 20 },
      { topic: 'Slurs', detail: 'Brief', startSeconds: null, endSeconds: null },
    ],
    captionAvailability: 'have',
    captionLanguages: ['pt'],
    posterKey: SUBMITTER_POSTER_KEY,
    screenerUrl: SCREENER_URL,
    videoStatus: 'none',
    videoFailureReason: null,
    muxUploadId: null,
    muxAssetId: null,
    muxPlaybackId: null,
    replacedMuxAssetId: null,
    videoDurationSeconds: null,
    videoAspectRatio: null,
    videoLastEventAt: null,
    notes: SUBMISSION_NOTES,
    rightsConfirmedAt: new Date('2026-11-01T10:00:00.000Z'),
    termsVersion: '2026-11',
    decidedById: null,
    decidedAt: null,
    decisionNote: null,
    createdTitleId: null,
    createdAt: new Date('2026-11-02T10:00:00.000Z'),
    updatedAt: new Date('2026-11-02T10:00:00.000Z'),
    ...overrides,
  };
}

function joinRow(): SubmissionJoinSqlRow {
  return {
    submission_id: SUBMISSION_ID,
    open_call_id: null,
    open_call_slug: null,
    open_call_title: null,
    persona_id: null,
    persona_handle: null,
    persona_display_name: null,
    persona_kind: null,
    persona_avatar_url: null,
    submitter_id: SUBMITTER_ID,
    submitter_slug: 'bruno',
    submitter_display_name: 'Bruno Reis',
    submitter_avatar_url: null,
    decided_by_name: null,
    created_title_slug: null,
    created_title_title: null,
  };
}

async function errorCodeOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    const response = (error as { response?: { code?: string } }).response;
    return [(error as { status?: number }).status, response?.code];
  }
  return 'resolved';
}

describe('AdminCinemaSubmissionsService', () => {
  let submission: CinemaSubmission | null;
  let isPersonaLinkable: boolean;
  let manager: {
    findOne: jest.Mock;
    findAndCount: jest.Mock;
    exists: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    query: jest.Mock;
  };
  let dataSource: {
    manager: typeof manager;
    transaction: jest.Mock;
    query: jest.Mock;
  };
  let modAudit: { writeAuditLog: jest.Mock };
  let storage: {
    copyObjectToOwner: jest.Mock;
    deleteObjectByReference: jest.Mock;
  };
  let eventEmitter: { emit: jest.Mock };
  let mux: { signPlaybackTokens: jest.Mock };
  let submissionVideo: {
    releaseClosedSubmissionVideo: jest.Mock;
    cancelUploadAndDeleteItsAsset: jest.Mock;
  };
  let service: AdminCinemaSubmissionsService;

  function rowIs(overrides: Partial<CinemaSubmission>): void {
    submission = buildSubmission(overrides);
  }

  function savedOf<Entity>(entity: new () => Entity): Entity[] {
    return manager.save.mock.calls
      .filter((call: unknown[]) => call[0] === entity)
      .flatMap((call: unknown[]) => call[1] as Entity | Entity[]);
  }
  const insertedTitle = (): CinemaTitle => {
    const [title] = savedOf(CinemaTitle);
    expect(title).toBeDefined();
    return title as CinemaTitle;
  };
  const insertedCredits = (): CinemaTitleCredit[] => savedOf(CinemaTitleCredit);
  const insertedNotes = (): CinemaContentNote[] => savedOf(CinemaContentNote);
  const savedSubmission = (): CinemaSubmission =>
    savedOf(CinemaSubmission).at(-1) as CinemaSubmission;

  beforeEach(() => {
    submission = buildSubmission();
    isPersonaLinkable = true;
    manager = {
      findOne: jest.fn(() => Promise.resolve(submission)),
      findAndCount: jest.fn(() =>
        Promise.resolve([submission ? [submission] : [], 1]),
      ),
      exists: jest.fn().mockResolvedValue(false),
      create: jest.fn((_entity: unknown, data: object) => ({ ...data })),
      save: jest.fn((entity: unknown, data: unknown) => {
        if (entity === CinemaTitle) {
          (data as CinemaTitle).id = TITLE_ID;
        }
        return Promise.resolve(data);
      }),
      query: jest.fn((sql: string) => {
        if (sql === LINKABLE_PERSONA_SQL) {
          return Promise.resolve(
            isPersonaLinkable
              ? [
                  {
                    id: PERSONA_ID,
                    handle: 'ana',
                    display_name: 'Ana Lima',
                    kind: 'creator',
                    avatar_url: null,
                  },
                ]
              : [],
          );
        }
        return Promise.resolve([]);
      }),
    };
    dataSource = {
      manager,
      transaction: jest.fn(
        (work: (inner: typeof manager) => Promise<unknown>) => work(manager),
      ),
      query: jest.fn((sql: string) =>
        Promise.resolve(sql === SUBMISSION_JOIN_SQL ? [joinRow()] : []),
      ),
    };
    modAudit = { writeAuditLog: jest.fn().mockResolvedValue('audit-1') };
    storage = {
      copyObjectToOwner: jest.fn().mockResolvedValue(COPIED_POSTER_KEY),
      deleteObjectByReference: jest.fn().mockResolvedValue(true),
    };
    eventEmitter = { emit: jest.fn() };
    mux = {
      signPlaybackTokens: jest.fn().mockResolvedValue({
        hlsUrl: 'https://stream.mux.com/playback-1.m3u8?token=video',
        posterUrl: 'https://image.mux.com/playback-1/thumbnail.webp?token=t',
        storyboardUrl:
          'https://image.mux.com/playback-1/storyboard.vtt?token=s',
        expiresAt: new Date('2026-12-02T12:00:00.000Z'),
      }),
    };
    submissionVideo = {
      releaseClosedSubmissionVideo: jest.fn().mockResolvedValue(undefined),
      cancelUploadAndDeleteItsAsset: jest.fn().mockResolvedValue(true),
    };
    service = new AdminCinemaSubmissionsService(
      dataSource as unknown as DataSource,
      modAudit as unknown as ModAuditService,
      storage as unknown as StorageService,
      eventEmitter as unknown as EventEmitter2,
      mux as unknown as MuxService,
      submissionVideo as unknown as CinemaSubmissionVideoService,
    );
    // The admin mappers resolve the poster key to a URL, which needs the base
    // that bootstrap wires in production.
    setImageUrlBase('https://api.test');
  });

  afterEach(() => {
    resetImageUrlBaseForTesting();
  });

  describe('list and get', () => {
    it('lists open statuses oldest first and the rest newest first', async () => {
      await service.list({ status: 'received' });
      await service.list({ status: 'in_review' });
      await service.list({ status: 'declined' });
      await service.list({});
      const orders = manager.findAndCount.mock.calls.map(
        (call: unknown[]) => (call[1] as { order: unknown }).order,
      );
      expect(orders).toEqual([
        { createdAt: 'ASC', id: 'ASC' },
        { createdAt: 'ASC', id: 'ASC' },
        { createdAt: 'DESC', id: 'DESC' },
        { createdAt: 'DESC', id: 'DESC' },
      ]);
    });

    it('pages 20 at a time and filters by status only when asked', async () => {
      const page = await service.list({ page: 3 });
      expect(manager.findAndCount).toHaveBeenCalledWith(
        CinemaSubmission,
        expect.objectContaining({ where: {}, skip: 40, take: 20 }),
      );
      expect(page).toMatchObject({ page: 3, pageSize: 20, total: 1 });
      expect(page.items[0]).toMatchObject({
        id: SUBMISSION_ID,
        submitter: { displayName: 'Bruno Reis' },
      });
    });

    it('answers 404 cinema_submission_not_found for an unknown or malformed id', async () => {
      submission = null;
      expect(await errorCodeOf(service.get(SUBMISSION_ID))).toEqual([
        404,
        'cinema_submission_not_found',
      ]);
      expect(await errorCodeOf(service.get('not-a-uuid'))).toEqual([
        404,
        'cinema_submission_not_found',
      ]);
    });
  });

  describe('setStatus', () => {
    it('moves an open submission and audits the status', async () => {
      const result = await service.setStatus(STAFF_ID, SUBMISSION_ID, {
        status: 'in_review',
      });
      expect(savedSubmission().status).toBe('in_review');
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        STAFF_ID,
        'cinema_submission_status_changed',
        undefined,
        `${SUBMISSION_ID}: status=in_review`,
        undefined,
        manager,
        null,
      );
      expect(result.id).toBe(SUBMISSION_ID);
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('writes nothing when the status is already that one', async () => {
      await service.setStatus(STAFF_ID, SUBMISSION_ID, { status: 'received' });
      expect(manager.save).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('locks the row for the transaction', async () => {
      await service.setStatus(STAFF_ID, SUBMISSION_ID, { status: 'in_review' });
      expect(manager.findOne).toHaveBeenCalledWith(
        CinemaSubmission,
        expect.objectContaining({ lock: { mode: 'pessimistic_write' } }),
      );
    });
  });

  describe('not open', () => {
    it('answers 409 cinema_submission_not_open for a decision on a withdrawn submission', async () => {
      submission = buildSubmission({ status: 'withdrawn' });
      expect(
        await errorCodeOf(
          service.accept(staff, SUBMISSION_ID, { createDraftTitle: false }),
        ),
      ).toEqual([409, 'cinema_submission_not_open']);
      expect(
        await errorCodeOf(
          service.decline(STAFF_ID, SUBMISSION_ID, { decisionNote: 'No' }),
        ),
      ).toEqual([409, 'cinema_submission_not_open']);
      expect(
        await errorCodeOf(
          service.setStatus(STAFF_ID, SUBMISSION_ID, { status: 'in_review' }),
        ),
      ).toEqual([409, 'cinema_submission_not_open']);
      expect(storage.copyObjectToOwner).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('answers the same for an already accepted or declined submission', async () => {
      submission = buildSubmission({ status: 'accepted' });
      expect(
        await errorCodeOf(
          service.decline(STAFF_ID, SUBMISSION_ID, { decisionNote: 'No' }),
        ),
      ).toEqual([409, 'cinema_submission_not_open']);
    });
  });

  describe('self review', () => {
    const submitterAsEditorial = {
      userId: SUBMITTER_ID,
      role: 'member',
    } as CurrentUserData;
    const submitterAsAdmin = {
      userId: SUBMITTER_ID,
      role: 'admin',
    } as CurrentUserData;

    it('answers 403 cinema_submission_self_review when the submitter accepts their own film, whatever their role', async () => {
      for (const actor of [submitterAsEditorial, submitterAsAdmin]) {
        expect(
          await errorCodeOf(
            service.accept(actor, SUBMISSION_ID, {
              createDraftTitle: true,
              kind: 'short',
            }),
          ),
        ).toEqual([403, 'cinema_submission_self_review']);
      }
      expect(storage.copyObjectToOwner).not.toHaveBeenCalled();
      expect(
        submissionVideo.cancelUploadAndDeleteItsAsset,
      ).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('refuses before releasing a pending upload', async () => {
      rowIs({ muxUploadId: 'upload-1', videoStatus: 'awaiting_upload' });
      expect(
        await errorCodeOf(
          service.accept(submitterAsEditorial, SUBMISSION_ID, {
            createDraftTitle: false,
          }),
        ),
      ).toEqual([403, 'cinema_submission_self_review']);
      expect(
        submissionVideo.cancelUploadAndDeleteItsAsset,
      ).not.toHaveBeenCalled();
    });

    it('answers 403 cinema_submission_self_review when the submitter declines their own film', async () => {
      expect(
        await errorCodeOf(
          service.decline(SUBMITTER_ID, SUBMISSION_ID, { decisionNote: 'No' }),
        ),
      ).toEqual([403, 'cinema_submission_self_review']);
      expect(savedOf(CinemaSubmission)).toEqual([]);
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
      expect(
        submissionVideo.releaseClosedSubmissionVideo,
      ).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('still lets another staff member decide', async () => {
      await service.decline(STAFF_ID, SUBMISSION_ID, { decisionNote: 'No' });
      expect(savedSubmission()).toMatchObject({
        status: 'declined',
        decidedById: STAFF_ID,
      });
    });
  });

  describe('accept', () => {
    it('accepts with a prefilled draft title and a copied poster under the accepting staff member', async () => {
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'short',
        decisionNote: 'Welcome',
      });
      expect(storage.copyObjectToOwner).toHaveBeenCalledWith(
        SUBMITTER_POSTER_KEY,
        STAFF_ID,
      );
      expect(insertedTitle()).toMatchObject({
        status: 'draft',
        kind: 'short',
        title: 'Night',
        slug: 'night',
        format: 'narrative',
        year: 2024,
        description: 'Synopsis',
        directorStatement: 'Statement',
        countries: ['PT'],
        spokenLanguages: ['pt'],
        coverImageUrl: COPIED_POSTER_KEY,
        sourceSubmissionId: SUBMISSION_ID,
        createdBy: { id: STAFF_ID },
      });
      // A draft title stays unpublished: accept never sets the column.
      expect(insertedTitle().publishedAt).toBeUndefined();
      expect(insertedNotes()).toEqual([
        expect.objectContaining({
          titleId: TITLE_ID,
          topic: 'Strobing',
          startSeconds: 10,
          endSeconds: 20,
          position: 0,
        }),
        expect.objectContaining({
          topic: 'Slurs',
          detail: 'Brief',
          position: 1,
        }),
      ]);
      expect(insertedCredits()).toEqual([
        expect.objectContaining({
          role: 'director',
          displayName: 'Ana Lima',
          personaId: PERSONA_ID,
          position: 0,
        }),
      ]);
      expect(savedSubmission()).toMatchObject({
        status: 'accepted',
        decidedById: STAFF_ID,
        decisionNote: 'Welcome',
        createdTitleId: insertedTitle().id,
      });
      expect(savedSubmission().decidedAt).toBeInstanceOf(Date);
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CINEMA_SUBMISSION_DECIDED,
        { submissionId: SUBMISSION_ID },
      );
    });

    it('audits the title and the acceptance in the transaction and fires the event after it', async () => {
      const order: string[] = [];
      dataSource.transaction.mockImplementation(
        async (work: (inner: typeof manager) => Promise<unknown>) => {
          const result = await work(manager);
          order.push('commit');
          return result;
        },
      );
      eventEmitter.emit.mockImplementation(() => order.push('emit'));
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'film',
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        STAFF_ID,
        'cinema_title_created',
        undefined,
        `${TITLE_ID}: via=submission_accepted`,
        undefined,
        manager,
        null,
      );
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        STAFF_ID,
        'cinema_submission_accepted',
        undefined,
        `${SUBMISSION_ID}: title=${TITLE_ID}`,
        undefined,
        manager,
        null,
      );
      expect(order).toEqual(['commit', 'emit']);
      expect(manager.query).toHaveBeenCalledWith(CINEMA_TITLE_SLUG_LOCK_SQL);
    });

    it('allocates the next free slug', async () => {
      manager.exists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'film',
      });
      expect(insertedTitle().slug).toBe('night-2');
    });

    it('accepts without a title: no copy, no title, no credit, no title audit', async () => {
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: false,
        decisionNote: '  ',
      });
      expect(storage.copyObjectToOwner).not.toHaveBeenCalled();
      expect(savedOf(CinemaTitle)).toEqual([]);
      expect(insertedCredits()).toEqual([]);
      expect(savedSubmission()).toMatchObject({
        status: 'accepted',
        decisionNote: null,
        createdTitleId: null,
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledTimes(1);
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        STAFF_ID,
        'cinema_submission_accepted',
        undefined,
        SUBMISSION_ID,
        undefined,
        manager,
        null,
      );
    });

    it('makes a draft title with no cover when the submission has no poster', async () => {
      submission = buildSubmission({ posterKey: null });
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'film',
      });
      expect(storage.copyObjectToOwner).not.toHaveBeenCalled();
      expect(insertedTitle().coverImageUrl).toBeNull();
    });

    it('accepts with no cover and an audit note when the poster copy fails', async () => {
      storage.copyObjectToOwner.mockRejectedValue(new Error('NoSuchKey'));
      const warn = jest
        .spyOn(
          (service as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'film',
        decisionNote: 'Secret decision words',
      });
      expect(insertedTitle().coverImageUrl).toBeNull();
      expect(savedSubmission()).toMatchObject({
        status: 'accepted',
        createdTitleId: TITLE_ID,
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        STAFF_ID,
        'cinema_title_created',
        undefined,
        `${TITLE_ID}: via=submission_accepted; poster not copied`,
        undefined,
        manager,
        null,
      );
      expect(storage.deleteObjectByReference).not.toHaveBeenCalled();
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CINEMA_SUBMISSION_DECIDED,
        { submissionId: SUBMISSION_ID },
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(
        /vimeo|pw:|hunter2|Secret/,
      );
    });

    it('leaves the director credit unlinked when the submission persona is not listenable', async () => {
      isPersonaLinkable = false;
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'film',
      });
      expect(insertedCredits()).toEqual([
        expect.objectContaining({
          role: 'director',
          displayName: 'Ana Lima',
          personaId: null,
        }),
      ]);
    });

    it('leaves the credit unlinked when the submission has no persona', async () => {
      submission = buildSubmission({ personaId: null });
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'film',
      });
      expect(insertedCredits()[0]).toMatchObject({ personaId: null });
      expect(manager.query).not.toHaveBeenCalledWith(
        LINKABLE_PERSONA_SQL,
        expect.anything(),
      );
    });

    it('requires kind when createDraftTitle is true (400)', async () => {
      expect(
        await errorCodeOf(
          service.accept(staff, SUBMISSION_ID, { createDraftTitle: true }),
        ),
      ).toEqual([400, undefined]);
      expect(storage.copyObjectToOwner).not.toHaveBeenCalled();

      const missingKind = plainToInstance(AcceptCinemaSubmissionDto, {
        createDraftTitle: true,
      });
      const problems = await validate(missingKind);
      expect(problems.map((problem) => problem.property)).toEqual(['kind']);
      const noDraft = plainToInstance(AcceptCinemaSubmissionDto, {
        createDraftTitle: false,
      });
      expect(await validate(noDraft)).toEqual([]);
    });

    it('removes the copied poster when the transaction fails and still throws', async () => {
      manager.save.mockImplementation((entity: unknown, data: unknown) =>
        entity === CinemaTitleCredit
          ? Promise.reject(new Error('insert failed'))
          : Promise.resolve(data),
      );
      await expect(
        service.accept(staff, SUBMISSION_ID, {
          createDraftTitle: true,
          kind: 'film',
        }),
      ).rejects.toThrow('insert failed');
      expect(storage.deleteObjectByReference).toHaveBeenCalledWith(
        COPIED_POSTER_KEY,
      );
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('removes the copy and answers not open when the row was decided after the first read', async () => {
      manager.findOne
        .mockResolvedValueOnce(buildSubmission())
        .mockResolvedValueOnce(buildSubmission({ status: 'declined' }));
      expect(
        await errorCodeOf(
          service.accept(staff, SUBMISSION_ID, {
            createDraftTitle: true,
            kind: 'film',
          }),
        ),
      ).toEqual([409, 'cinema_submission_not_open']);
      expect(storage.deleteObjectByReference).toHaveBeenCalledWith(
        COPIED_POSTER_KEY,
      );
    });

    it('does not mask the original error when the cleanup fails too', async () => {
      storage.deleteObjectByReference.mockRejectedValue(
        new Error('bucket down'),
      );
      manager.save.mockRejectedValue(new Error('insert failed'));
      await expect(
        service.accept(staff, SUBMISSION_ID, {
          createDraftTitle: true,
          kind: 'film',
        }),
      ).rejects.toThrow('insert failed');
    });
  });

  describe('accept with a film file', () => {
    it.each([
      [{ videoStatus: 'processing' }, 'cinema_submission_video_processing'],
      [
        {
          videoStatus: 'awaiting_upload',
          muxUploadId: 'upload-1',
          screenerUrl: null,
        },
        'cinema_submission_video_processing',
      ],
      [
        {
          videoStatus: 'ready',
          muxAssetId: 'asset-1',
          muxPlaybackId: 'playback-1',
        },
        'cinema_submission_file_needs_draft',
      ],
      [
        {
          videoStatus: 'ready',
          muxAssetId: 'asset-1',
          muxPlaybackId: null,
          screenerUrl: null,
        },
        'cinema_submission_video_processing',
      ],
      [
        { videoStatus: 'ready', muxAssetId: 'asset-1', muxPlaybackId: null },
        'cinema_submission_video_processing',
      ],
      [{ videoStatus: 'none', screenerUrl: null }, 'cinema_submission_no_film'],
      [
        {
          videoStatus: 'awaiting_upload',
          muxUploadId: null,
          screenerUrl: null,
        },
        'cinema_submission_no_film',
      ],
    ] as Array<[Partial<CinemaSubmission>, string]>)(
      'refuses to accept %o with %s',
      async (row, code) => {
        rowIs(row);
        expect(
          await errorCodeOf(
            service.accept(staff, SUBMISSION_ID, { createDraftTitle: false }),
          ),
        ).toEqual([409, code]);
        expect(manager.save).not.toHaveBeenCalled();
        expect(storage.copyObjectToOwner).not.toHaveBeenCalled();
        expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
        expect(eventEmitter.emit).not.toHaveBeenCalled();
      },
    );

    it('refuses a draft accept while the file is processing, before the poster copy', async () => {
      rowIs({ videoStatus: 'processing', muxAssetId: 'asset-1' });
      expect(
        await errorCodeOf(
          service.accept(staff, SUBMISSION_ID, {
            createDraftTitle: true,
            kind: 'film',
          }),
        ),
      ).toEqual([409, 'cinema_submission_video_processing']);
      expect(storage.copyObjectToOwner).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('refuses on the locked row and removes the poster copy when the file started processing meanwhile', async () => {
      manager.findOne
        .mockResolvedValueOnce(buildSubmission())
        .mockResolvedValueOnce(buildSubmission({ videoStatus: 'processing' }));
      expect(
        await errorCodeOf(
          service.accept(staff, SUBMISSION_ID, {
            createDraftTitle: true,
            kind: 'film',
          }),
        ),
      ).toEqual([409, 'cinema_submission_video_processing']);
      expect(manager.save).not.toHaveBeenCalled();
      expect(storage.deleteObjectByReference).toHaveBeenCalledWith(
        COPIED_POSTER_KEY,
      );
    });

    it('accepts a ready file by moving it to the draft film', async () => {
      rowIs({
        videoStatus: 'ready',
        muxUploadId: 'upload-1',
        muxAssetId: 'asset-1',
        muxPlaybackId: 'playback-1',
        videoDurationSeconds: 840,
        videoAspectRatio: '16:9',
      });
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'short',
      });
      expect(insertedTitle()).toMatchObject({
        status: TitleStatus.Ready,
        muxUploadId: 'upload-1',
        muxAssetId: 'asset-1',
        muxPlaybackId: 'playback-1',
        durationSeconds: 840,
        aspectRatio: '16:9',
        lastIngestEventAt: expect.any(Date) as Date,
      });
      expect(insertedTitle().publishedAt ?? null).toBeNull();
      expect(savedSubmission()).toMatchObject({
        status: 'accepted',
        videoStatus: 'ready',
        muxUploadId: null,
        muxAssetId: null,
        muxPlaybackId: null,
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        STAFF_ID,
        'cinema_submission_accepted',
        undefined,
        `${SUBMISSION_ID}: title=${insertedTitle().id}; video=moved`,
        undefined,
        manager,
        null,
      );
    });

    it('makes no Mux call while accepting', async () => {
      rowIs({
        videoStatus: 'ready',
        muxAssetId: 'asset-1',
        muxPlaybackId: 'playback-1',
      });
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'film',
      });
      expect(mux.signPlaybackTokens).not.toHaveBeenCalled();
      expect(
        submissionVideo.releaseClosedSubmissionVideo,
      ).not.toHaveBeenCalled();
      expect(
        submissionVideo.cancelUploadAndDeleteItsAsset,
      ).not.toHaveBeenCalled();
    });

    it('releases a pending upload before the transaction, then accepts on the screener link', async () => {
      rowIs({
        videoStatus: 'awaiting_upload',
        muxUploadId: 'upload-1',
        replacedMuxAssetId: 'asset-old',
      });
      const order: string[] = [];
      dataSource.transaction.mockImplementation(
        async (work: (inner: typeof manager) => Promise<unknown>) => {
          order.push('transaction');
          const result = await work(manager);
          order.push('commit');
          return result;
        },
      );
      submissionVideo.cancelUploadAndDeleteItsAsset.mockImplementation(() => {
        order.push('release');
        return Promise.resolve(true);
      });
      eventEmitter.emit.mockImplementation(() => order.push('emit'));
      await service.accept(staff, SUBMISSION_ID, { createDraftTitle: false });
      expect(savedSubmission()).toMatchObject({
        status: 'accepted',
        muxUploadId: null,
        videoStatus: 'none',
        replacedMuxAssetId: 'asset-old',
      });
      expect(
        submissionVideo.cancelUploadAndDeleteItsAsset,
      ).toHaveBeenCalledTimes(1);
      expect(
        submissionVideo.cancelUploadAndDeleteItsAsset,
      ).toHaveBeenCalledWith(SUBMISSION_ID, 'upload-1', [null, 'asset-old']);
      expect(order).toEqual(['release', 'transaction', 'commit', 'emit']);
    });

    it('answers 502 and accepts nothing when Mux will not confirm the pending upload released', async () => {
      rowIs({ videoStatus: 'awaiting_upload', muxUploadId: 'upload-1' });
      submissionVideo.cancelUploadAndDeleteItsAsset.mockResolvedValue(false);
      expect(
        await errorCodeOf(
          service.accept(staff, SUBMISSION_ID, {
            createDraftTitle: true,
            kind: 'film',
          }),
        ),
      ).toEqual([502, 'cinema_mux_unavailable']);
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(storage.copyObjectToOwner).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it.each([['upload-1'], [null]] as Array<[string | null]>)(
      'shows no stopped upload when our own cancel failed the row first (upload id %s)',
      async (lockedUploadId) => {
        manager.findOne
          .mockResolvedValueOnce(
            buildSubmission({
              videoStatus: 'awaiting_upload',
              muxUploadId: 'upload-1',
            }),
          )
          .mockResolvedValueOnce(
            buildSubmission({
              videoStatus: 'failed',
              videoFailureReason: 'cinema_video_upload_failed',
              muxUploadId: lockedUploadId,
            }),
          );
        await service.accept(staff, SUBMISSION_ID, {
          createDraftTitle: false,
        });
        expect(savedSubmission()).toMatchObject({
          status: 'accepted',
          muxUploadId: null,
          videoStatus: 'none',
          videoFailureReason: null,
        });
      },
    );

    it('keeps a failed upload reason when no upload was released', async () => {
      rowIs({
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_upload_failed',
        muxUploadId: null,
      });
      await service.accept(staff, SUBMISSION_ID, { createDraftTitle: false });
      expect(savedSubmission()).toMatchObject({
        status: 'accepted',
        videoStatus: 'failed',
        videoFailureReason: 'cinema_video_upload_failed',
      });
      expect(
        submissionVideo.cancelUploadAndDeleteItsAsset,
      ).not.toHaveBeenCalled();
    });

    it('refuses when the locked row holds a different pending upload than the one released', async () => {
      manager.findOne
        .mockResolvedValueOnce(
          buildSubmission({
            videoStatus: 'awaiting_upload',
            muxUploadId: 'upload-1',
          }),
        )
        .mockResolvedValueOnce(
          buildSubmission({
            videoStatus: 'awaiting_upload',
            muxUploadId: 'upload-from-another-request',
          }),
        );
      expect(
        await errorCodeOf(
          service.accept(staff, SUBMISSION_ID, { createDraftTitle: false }),
        ),
      ).toEqual([409, 'cinema_submission_video_processing']);
      expect(manager.save).not.toHaveBeenCalled();
      expect(eventEmitter.emit).not.toHaveBeenCalled();
    });

    it('keeps refusing a pending upload with no screener link and releases nothing', async () => {
      rowIs({
        videoStatus: 'awaiting_upload',
        muxUploadId: 'upload-1',
        screenerUrl: null,
      });
      expect(
        await errorCodeOf(
          service.accept(staff, SUBMISSION_ID, { createDraftTitle: false }),
        ),
      ).toEqual([409, 'cinema_submission_video_processing']);
      expect(manager.save).not.toHaveBeenCalled();
      expect(
        submissionVideo.cancelUploadAndDeleteItsAsset,
      ).not.toHaveBeenCalled();
    });

    it('keeps the v1 draft path for a screener-only submission', async () => {
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'film',
      });
      expect(insertedTitle().status).toBe(TitleStatus.Draft);
      expect(insertedTitle().muxUploadId ?? null).toBeNull();
      expect(insertedTitle().muxAssetId ?? null).toBeNull();
      expect(insertedTitle().muxPlaybackId ?? null).toBeNull();
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        STAFF_ID,
        'cinema_submission_accepted',
        undefined,
        `${SUBMISSION_ID}: title=${TITLE_ID}`,
        undefined,
        manager,
        null,
      );
    });

    it('accepts with a screener link while an earlier upload failed', async () => {
      rowIs({ videoStatus: 'failed', muxUploadId: null });
      await service.accept(staff, SUBMISSION_ID, { createDraftTitle: false });
      expect(savedSubmission()).toMatchObject({ status: 'accepted' });
    });
  });

  describe('playback', () => {
    beforeEach(() => {
      rowIs({
        videoStatus: 'ready',
        muxAssetId: 'asset-1',
        muxPlaybackId: 'playback-1',
        videoDurationSeconds: 840,
      });
    });

    it('plays a ready file for staff and records nothing', async () => {
      const session = await service.createPlaybackSession(SUBMISSION_ID);
      expect(session).toMatchObject({
        resumePositionSeconds: 0,
        durationSeconds: 840,
        captionTracks: [],
        isPreview: true,
        expiresAt: '2026-12-02T12:00:00.000Z',
      });
      expect(mux.signPlaybackTokens).toHaveBeenCalledWith('playback-1', 840);
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
      expect(manager.save).not.toHaveBeenCalled();
    });

    it('answers 404 cinema_submission_not_found for an unknown id', async () => {
      submission = null;
      expect(
        await errorCodeOf(service.createPlaybackSession(SUBMISSION_ID)),
      ).toEqual([404, 'cinema_submission_not_found']);
    });

    it.each([['declined'], ['withdrawn']] as Array<[CinemaSubmissionStatus]>)(
      'refuses to play the file of a %s submission waiting for its deletion',
      async (status) => {
        rowIs({
          status,
          videoStatus: 'ready',
          muxAssetId: 'asset-1',
          muxPlaybackId: 'playback-1',
          videoDurationSeconds: 840,
        });
        expect(
          await errorCodeOf(service.createPlaybackSession(SUBMISSION_ID)),
        ).toEqual([409, 'cinema_submission_not_open']);
        expect(mux.signPlaybackTokens).not.toHaveBeenCalled();
      },
    );

    it('plays the file of an accepted submission that still holds it', async () => {
      rowIs({
        status: 'accepted',
        videoStatus: 'ready',
        muxAssetId: 'asset-1',
        muxPlaybackId: 'playback-1',
        videoDurationSeconds: 840,
      });
      await service.createPlaybackSession(SUBMISSION_ID);
      expect(mux.signPlaybackTokens).toHaveBeenCalledWith('playback-1', 840);
    });

    it.each([
      [{ videoStatus: 'processing' }],
      [{ videoStatus: 'ready', muxPlaybackId: null }],
    ] as Array<[Partial<CinemaSubmission>]>)(
      'answers 409 cinema_submission_video_not_ready for %o',
      async (row) => {
        rowIs(row);
        expect(
          await errorCodeOf(service.createPlaybackSession(SUBMISSION_ID)),
        ).toEqual([409, 'cinema_submission_video_not_ready']);
        expect(mux.signPlaybackTokens).not.toHaveBeenCalled();
      },
    );

    it('answers 502 cinema_mux_unavailable when signing fails and logs no raw error text', async () => {
      const warn = jest
        .spyOn(
          (service as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      mux.signPlaybackTokens.mockRejectedValue(
        new Error('https://stream.mux.com/playback-1.m3u8?token=secret'),
      );
      expect(
        await errorCodeOf(service.createPlaybackSession(SUBMISSION_ID)),
      ).toEqual([502, 'cinema_mux_unavailable']);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).toContain(SUBMISSION_ID);
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(
        /playback-1|asset-1|https:\/\/|secret/,
      );
    });
  });

  describe('decline', () => {
    it('releases the file after a decline commits and before the event', async () => {
      rowIs({
        status: 'received',
        muxAssetId: 'asset-1',
        videoStatus: 'ready',
      });
      const order: string[] = [];
      dataSource.transaction.mockImplementation(
        async (work: (inner: typeof manager) => Promise<unknown>) => {
          const result = await work(manager);
          order.push('commit');
          return result;
        },
      );
      submissionVideo.releaseClosedSubmissionVideo.mockImplementation(() => {
        order.push('release');
        return Promise.resolve();
      });
      eventEmitter.emit.mockImplementation(() => order.push('emit'));
      await service.decline(STAFF_ID, SUBMISSION_ID, {
        decisionNote: 'Thank you',
      });
      expect(submissionVideo.releaseClosedSubmissionVideo).toHaveBeenCalledWith(
        SUBMISSION_ID,
      );
      expect(order).toEqual(['commit', 'release', 'emit']);
    });

    it('does not release the file when the decline fails', async () => {
      rowIs({
        status: 'withdrawn',
        muxAssetId: 'asset-1',
        videoStatus: 'ready',
      });
      await errorCodeOf(
        service.decline(STAFF_ID, SUBMISSION_ID, { decisionNote: 'No' }),
      );
      expect(
        submissionVideo.releaseClosedSubmissionVideo,
      ).not.toHaveBeenCalled();
    });

    it('stamps the decision, audits it and fires the event after commit', async () => {
      await service.decline(STAFF_ID, SUBMISSION_ID, {
        decisionNote: '  Not a fit this season  ',
      });
      expect(savedSubmission()).toMatchObject({
        status: 'declined',
        decidedById: STAFF_ID,
        decisionNote: 'Not a fit this season',
        createdTitleId: null,
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        STAFF_ID,
        'cinema_submission_declined',
        undefined,
        SUBMISSION_ID,
        undefined,
        manager,
        null,
      );
      expect(eventEmitter.emit).toHaveBeenCalledWith(
        CINEMA_SUBMISSION_DECIDED,
        { submissionId: SUBMISSION_ID },
      );
      expect(storage.copyObjectToOwner).not.toHaveBeenCalled();
    });

    it('requires a decision note to decline (400)', async () => {
      for (const body of [{}, { decisionNote: '   ' }, { decisionNote: '' }]) {
        const dto = plainToInstance(DeclineCinemaSubmissionDto, body);
        const problems = await validate(dto);
        expect(problems.map((problem) => problem.property)).toEqual([
          'decisionNote',
        ]);
      }
      const longNote = plainToInstance(DeclineCinemaSubmissionDto, {
        decisionNote: 'a'.repeat(2001),
      });
      expect(await validate(longNote)).not.toEqual([]);
      const fine = plainToInstance(DeclineCinemaSubmissionDto, {
        decisionNote: 'Thank you',
      });
      expect(await validate(fine)).toEqual([]);
    });
  });

  describe('status dto', () => {
    it('allows only the two open statuses', async () => {
      const accepted = plainToInstance(SetCinemaSubmissionStatusDto, {
        status: 'accepted',
      });
      expect(await validate(accepted)).not.toEqual([]);
      const inReview = plainToInstance(SetCinemaSubmissionStatusDto, {
        status: 'in_review',
      });
      expect(await validate(inReview)).toEqual([]);
    });
  });

  describe('privacy', () => {
    it('keeps the screener URL, notes and decision note out of every audit call', async () => {
      await service.setStatus(STAFF_ID, SUBMISSION_ID, { status: 'in_review' });
      submission = buildSubmission();
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'film',
        decisionNote: 'Secret decision words',
      });
      submission = buildSubmission();
      await service.decline(STAFF_ID, SUBMISSION_ID, {
        decisionNote: 'Secret decline words',
      });
      const serialized = JSON.stringify(modAudit.writeAuditLog.mock.calls);
      expect(serialized).not.toMatch(/vimeo|pw:|hunter2|Secret/);
    });

    it('keeps Mux ids and URLs out of every audit call', async () => {
      rowIs({
        videoStatus: 'ready',
        muxUploadId: 'upload-1',
        muxAssetId: 'asset-1',
        muxPlaybackId: 'playback-1',
        videoDurationSeconds: 840,
      });
      await service.accept(staff, SUBMISSION_ID, {
        createDraftTitle: true,
        kind: 'film',
      });
      rowIs({ muxAssetId: 'asset-1', videoStatus: 'ready' });
      await service.decline(STAFF_ID, SUBMISSION_ID, { decisionNote: 'No' });
      expect(JSON.stringify(modAudit.writeAuditLog.mock.calls)).not.toMatch(
        /asset-1|upload-1|playback-1|https:\/\//,
      );
    });

    it('keeps them out of a failed accept cleanup log', async () => {
      const warn = jest
        .spyOn(
          (service as unknown as { logger: { warn: () => void } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);
      storage.deleteObjectByReference.mockRejectedValue(new Error('down'));
      manager.save.mockRejectedValue(new Error('insert failed'));
      await expect(
        service.accept(staff, SUBMISSION_ID, {
          createDraftTitle: true,
          kind: 'film',
          decisionNote: 'Secret decision words',
        }),
      ).rejects.toThrow();
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(
        /vimeo|pw:|hunter2|Secret/,
      );
    });
  });
});
