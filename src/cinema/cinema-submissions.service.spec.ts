import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { DataSource, Repository } from 'typeorm';
import type { ModAuditService } from '../moderation/mod-audit.service';
import {
  SUBMISSION_JOIN_SQL,
  type SubmissionJoinSqlRow,
} from './cinema-submission-response';
import {
  CINEMA_LOCK_SUBMITTER_SQL,
  CINEMA_OPEN_SUBMISSION_COUNT_SQL,
  CINEMA_PERSONA_OWNER_SQL,
  CinemaSubmissionsService,
} from './cinema-submissions.service';
import { stampTitleRemovedWithin } from './cinema-title-removal';
import { CreateCinemaSubmissionDto } from './dto/cinema-submission.dto';
import { CinemaOpenCall } from './entities/cinema-open-call.entity';
import { CinemaSubmission } from './entities/cinema-submission.entity';
import { CinemaTitle } from './entities/cinema-title.entity';

jest.mock('./cinema-title-removal', () => ({
  stampTitleRemovedWithin: jest.fn(),
}));

const NOW = new Date('2026-12-01T10:00:00.000Z');
const CREATED_AT = new Date('2026-11-30T09:00:00.000Z');
const PERSONA_ID = '0b1f3d2e-2d4a-4a54-9d0e-6f1d2c3b4a51';
const OPEN_CALL_ID = '5c1f3d2e-2d4a-4a54-9d0e-6f1d2c3b4a52';

const validBody = {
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
  };
  let dataSource: { transaction: jest.Mock; query: jest.Mock };
  let submissions: { find: jest.Mock; findOne: jest.Mock };
  let openCalls: { findOne: jest.Mock };
  let modAudit: { writeAuditLog: jest.Mock };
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
    };
    dataSource = {
      transaction: jest.fn((work: (entityManager: unknown) => unknown) =>
        Promise.resolve(work(manager)),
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
    service = new CinemaSubmissionsService(
      dataSource as unknown as DataSource,
      submissions as unknown as Repository<CinemaSubmission>,
      openCalls as unknown as Repository<CinemaOpenCall>,
      modAudit as unknown as ModAuditService,
    );
  });

  function insertedSubmission(): Partial<CinemaSubmission> {
    const [entity] = manager.save.mock.calls[0] as [Partial<CinemaSubmission>];
    return entity;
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
});
