import type { DataSource } from 'typeorm';
import type { ModAuditService } from '../moderation/mod-audit.service';
import {
  AdminCinemaOpenCallsService,
  OPEN_CALL_SUBMISSION_COUNTS_SQL,
} from './admin-cinema-open-calls.service';
import { CinemaOpenCall } from './entities/cinema-open-call.entity';
import { CinemaSubmission } from './entities/cinema-submission.entity';

const NOW = new Date('2026-12-02T10:00:00.000Z');
const FUTURE_DEADLINE = new Date('2027-02-01T23:59:00.000Z');
const PAST_DEADLINE = new Date('2026-11-01T23:59:00.000Z');
const CREATED_AT = new Date('2026-11-10T10:00:00.000Z');

function makeCall(overrides: Partial<CinemaOpenCall> = {}): CinemaOpenCall {
  return {
    id: 'call-1',
    slug: 'winter-commission',
    title: 'Winter commission',
    callType: 'commission',
    brief: 'A short about the first snow.',
    details: [{ label: 'Budget', value: 'Covered by the festival' }],
    deadlineAt: FUTURE_DEADLINE,
    status: 'draft',
    publishedAt: null,
    createdById: 'staff-1',
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    ...overrides,
  };
}

describe('AdminCinemaOpenCallsService', () => {
  let storedCall: CinemaOpenCall | null;
  let isSlugTaken: boolean;
  let submissionCount: number;
  let manager: {
    findOne: jest.Mock;
    find: jest.Mock;
    exists: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    remove: jest.Mock;
    count: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
  };
  let dataSource: {
    manager: unknown;
    query: jest.Mock;
    transaction: jest.Mock;
  };
  let modAudit: { writeAuditLog: jest.Mock };
  let service: AdminCinemaOpenCallsService;

  beforeEach(() => {
    storedCall = makeCall();
    isSlugTaken = false;
    submissionCount = 0;
    manager = {
      findOne: jest.fn(() => Promise.resolve(storedCall)),
      find: jest.fn().mockResolvedValue([]),
      exists: jest.fn(() => Promise.resolve(isSlugTaken)),
      create: jest.fn((_entity: unknown, values: Partial<CinemaOpenCall>) =>
        makeCall({ id: 'call-new', ...values }),
      ),
      save: jest.fn((call: CinemaOpenCall) => Promise.resolve(call)),
      remove: jest.fn((call: CinemaOpenCall) => Promise.resolve(call)),
      count: jest.fn(() => Promise.resolve(submissionCount)),
      update: jest.fn(),
      delete: jest.fn(),
    };
    dataSource = {
      manager,
      query: jest.fn().mockResolvedValue([]),
      transaction: jest.fn((work: (entityManager: unknown) => unknown) =>
        work(manager),
      ),
    };
    modAudit = { writeAuditLog: jest.fn().mockResolvedValue('audit-1') };
    service = new AdminCinemaOpenCallsService(
      dataSource as unknown as DataSource,
      modAudit as unknown as ModAuditService,
    );
  });

  describe('list', () => {
    it('lists calls with their submission counts and open flag', async () => {
      manager.find.mockResolvedValueOnce([
        makeCall({ id: 'call-2', deadlineAt: FUTURE_DEADLINE }),
        makeCall({ id: 'call-1', slug: 'old-call', deadlineAt: PAST_DEADLINE }),
      ]);
      dataSource.query.mockResolvedValueOnce([
        { open_call_id: 'call-1', submission_count: 4 },
      ]);
      const calls = await service.list(NOW);
      expect(manager.find).toHaveBeenCalledWith(CinemaOpenCall, {
        order: { deadlineAt: 'DESC', id: 'ASC' },
      });
      expect(dataSource.query).toHaveBeenCalledWith(
        OPEN_CALL_SUBMISSION_COUNTS_SQL,
        [['call-2', 'call-1']],
      );
      expect(
        calls.map((call) => [call.id, call.isOpen, call.submissionCount]),
      ).toEqual([
        ['call-2', true, 0],
        ['call-1', false, 4],
      ]);
    });

    it('answers an empty list without counting', async () => {
      await expect(service.list(NOW)).resolves.toEqual([]);
      expect(dataSource.query).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    const body = {
      title: 'Winter commission',
      callType: 'commission' as const,
      brief: 'A short about the first snow.',
      deadlineAt: FUTURE_DEADLINE.toISOString(),
    };

    it('creates a draft with a slug made from the title and audits it', async () => {
      const created = await service.create('staff-1', body);
      expect(manager.create).toHaveBeenCalledWith(
        CinemaOpenCall,
        expect.objectContaining({
          slug: 'winter-commission',
          status: 'draft',
          publishedAt: null,
          details: [],
          createdById: 'staff-1',
        }),
      );
      expect(created).toMatchObject({
        status: 'draft',
        publishedAt: null,
        submissionCount: 0,
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'staff-1',
        'cinema_open_call_created',
        undefined,
        'call-new: slug=winter-commission',
        undefined,
        manager,
        null,
      );
    });

    it('allocates winter-commission-2 when the base slug is taken', async () => {
      manager.exists.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      await service.create('staff-1', body);
      expect(manager.create).toHaveBeenCalledWith(
        CinemaOpenCall,
        expect.objectContaining({ slug: 'winter-commission-2' }),
      );
    });

    it('answers 409 cinema_slug_taken for a given slug another call holds', async () => {
      isSlugTaken = true;
      await expect(
        service.create('staff-1', { ...body, slug: 'taken-slug' }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_slug_taken', statusCode: 409 },
      });
      expect(manager.save).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('answers 409 cinema_slug_taken when the unique index loses a race', async () => {
      manager.save.mockRejectedValueOnce({ code: '23505' });
      await expect(
        service.create('staff-1', { ...body, slug: 'race-slug' }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_slug_taken', statusCode: 409 },
      });
    });
  });

  describe('update', () => {
    it('answers 404 cinema_open_call_not_found for an unknown call', async () => {
      storedCall = null;
      await expect(
        service.update('staff-1', 'missing', { title: 'New' }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_open_call_not_found', statusCode: 404 },
      });
    });

    it('changes the given fields only and audits the field names', async () => {
      const updated = await service.update('staff-1', 'call-1', {
        title: 'Spring commission',
        callType: 'residency',
      });
      expect(updated).toMatchObject({
        title: 'Spring commission',
        callType: 'residency',
        brief: 'A short about the first snow.',
        slug: 'winter-commission',
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'staff-1',
        'cinema_open_call_updated',
        undefined,
        'call-1: fields=title,callType',
        undefined,
        manager,
        null,
      );
    });

    it('writes nothing and audits nothing when nothing changed', async () => {
      await service.update('staff-1', 'call-1', {
        title: 'Winter commission',
      });
      expect(manager.save).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('answers 409 cinema_slug_taken when another call holds the new slug', async () => {
      isSlugTaken = true;
      await expect(
        service.update('staff-1', 'call-1', { slug: 'taken-slug' }),
      ).rejects.toMatchObject({
        response: { code: 'cinema_slug_taken', statusCode: 409 },
      });
    });
  });

  describe('publish', () => {
    it('answers 409 cinema_open_call_deadline_past when publishing a call whose deadline passed', async () => {
      storedCall = makeCall({ deadlineAt: PAST_DEADLINE });
      await expect(
        service.publish('staff-1', 'call-1', NOW),
      ).rejects.toMatchObject({
        response: { code: 'cinema_open_call_deadline_past', statusCode: 409 },
      });
      expect(manager.save).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('answers 409 when the deadline is this very moment', async () => {
      storedCall = makeCall({ deadlineAt: NOW });
      await expect(
        service.publish('staff-1', 'call-1', NOW),
      ).rejects.toMatchObject({
        response: { code: 'cinema_open_call_deadline_past' },
      });
    });

    it('publishes a draft, stamps published_at and audits it', async () => {
      const published = await service.publish('staff-1', 'call-1', NOW);
      expect(published).toMatchObject({
        status: 'published',
        publishedAt: NOW.toISOString(),
        isOpen: true,
      });
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'staff-1',
        'cinema_open_call_published',
        undefined,
        'call-1: slug=winter-commission',
        undefined,
        manager,
        null,
      );
    });

    it('is idempotent for a published call', async () => {
      storedCall = makeCall({ status: 'published', publishedAt: CREATED_AT });
      const published = await service.publish('staff-1', 'call-1', NOW);
      expect(published.publishedAt).toBe(CREATED_AT.toISOString());
      expect(manager.save).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });
  });

  describe('unpublish', () => {
    it('keeps submissions when a call is unpublished and counts them', async () => {
      storedCall = makeCall({ status: 'published', publishedAt: CREATED_AT });
      submissionCount = 3;
      const unpublished = await service.unpublish('staff-1', 'call-1');
      expect(unpublished).toMatchObject({
        status: 'draft',
        publishedAt: null,
        submissionCount: 3,
      });
      expect(manager.count).toHaveBeenCalledWith(CinemaSubmission, {
        where: { openCallId: 'call-1' },
      });
      expect(manager.update).not.toHaveBeenCalled();
      expect(manager.delete).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'staff-1',
        'cinema_open_call_unpublished',
        undefined,
        'call-1: slug=winter-commission',
        undefined,
        manager,
        null,
      );
    });

    it('is idempotent for a draft', async () => {
      await service.unpublish('staff-1', 'call-1');
      expect(manager.save).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    it('answers 409 cinema_open_call_not_draft for deleting a published call', async () => {
      storedCall = makeCall({ status: 'published', publishedAt: CREATED_AT });
      await expect(service.remove('staff-1', 'call-1')).rejects.toMatchObject({
        response: { code: 'cinema_open_call_not_draft', statusCode: 409 },
      });
      expect(manager.remove).not.toHaveBeenCalled();
      expect(modAudit.writeAuditLog).not.toHaveBeenCalled();
    });

    it('answers 404 cinema_open_call_not_found for an unknown call', async () => {
      storedCall = null;
      await expect(service.remove('staff-1', 'missing')).rejects.toMatchObject({
        response: { code: 'cinema_open_call_not_found', statusCode: 404 },
      });
    });

    it('deletes a draft and audits it with the call id', async () => {
      await service.remove('staff-1', 'call-1');
      expect(manager.remove).toHaveBeenCalledWith(storedCall);
      expect(modAudit.writeAuditLog).toHaveBeenCalledWith(
        null,
        'staff-1',
        'cinema_open_call_deleted',
        undefined,
        'call-1: slug=winter-commission',
        undefined,
        manager,
        null,
      );
    });
  });
});
