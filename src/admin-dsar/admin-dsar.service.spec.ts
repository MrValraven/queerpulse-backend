import { BadRequestException, ConflictException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  DsarRequest,
  DsarStatus,
} from '../account/entities/dsar-request.entity';
import { ModAuditLog } from '../moderation/entities/mod-audit-log.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import { AdminDsarService } from './admin-dsar.service';

function makeRequest(overrides: Partial<DsarRequest> = {}): DsarRequest {
  return {
    id: 'dsar-1',
    userId: 'member-1',
    reference: 'DSAR-0001',
    article: 15,
    status: DsarStatus.Received,
    scopes: [],
    details: 'Please send me my data.',
    context: null,
    submittedAt: new Date('2026-11-01T00:00:00.000Z'),
    dueBy: new Date('2026-12-01T00:00:00.000Z'),
    respondedAt: null,
    outcomeNote: null,
    resolvedByUserId: null,
    ...overrides,
  };
}

describe('AdminDsarService.update', () => {
  let service: AdminDsarService;
  let requestRepository: { findOne: jest.Mock; save: jest.Mock };
  let auditRepository: { create: jest.Mock; save: jest.Mock };
  let transaction: jest.Mock;
  let notifications: { create: jest.Mock };

  beforeEach(async () => {
    requestRepository = {
      findOne: jest.fn(),
      save: jest.fn((value: DsarRequest) => Promise.resolve(value)),
    };
    auditRepository = {
      create: jest.fn((value: Partial<ModAuditLog>) => value),
      save: jest.fn((value: Partial<ModAuditLog>) => Promise.resolve(value)),
    };
    transaction = jest.fn(
      (
        work: (manager: {
          getRepository: (entity: unknown) => unknown;
        }) => unknown,
      ) =>
        work({
          getRepository: (entity: unknown) =>
            entity === ModAuditLog ? auditRepository : requestRepository,
        }),
    );
    notifications = { create: jest.fn().mockResolvedValue(undefined) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminDsarService,
        {
          provide: getRepositoryToken(DsarRequest),
          useValue: { manager: { transaction } },
        },
        {
          provide: getRepositoryToken(Profile),
          useValue: { find: jest.fn().mockResolvedValue([]) },
        },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();
    service = module.get(AdminDsarService);
  });

  it('reads the request under a pessimistic write lock and audits the in_review move with its operator', async () => {
    requestRepository.findOne.mockResolvedValue(makeRequest());

    await service.update(
      'dsar-1',
      { status: DsarStatus.InReview },
      'operator-1',
    );

    expect(requestRepository.findOne).toHaveBeenCalledWith({
      where: { id: 'dsar-1' },
      lock: { mode: 'pessimistic_write' },
    });
    expect(auditRepository.save).toHaveBeenCalledTimes(1);
    expect(auditRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({
        actorId: 'operator-1',
        action: 'dsar_moved_to_in_review',
        targetUserId: 'member-1',
        note: 'DSAR-0001',
      }),
    );
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('audits a resolve, stamps the operator and notifies the member once', async () => {
    requestRepository.findOne.mockResolvedValue(
      makeRequest({ status: DsarStatus.InReview }),
    );

    await service.update(
      'dsar-1',
      { status: DsarStatus.Resolved, outcomeNote: 'Export sent.' },
      'operator-1',
    );

    const [savedRequest] = requestRepository.save.mock.calls[0] as [
      DsarRequest,
    ];
    expect(savedRequest.resolvedByUserId).toBe('operator-1');
    expect(auditRepository.create).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'dsar_resolved' }),
    );
    expect(notifications.create).toHaveBeenCalledTimes(1);
  });

  it('answers 409 DSAR_STATUS_CHANGED when a second operator closes an already closed request', async () => {
    requestRepository.findOne.mockResolvedValue(
      makeRequest({ status: DsarStatus.Resolved }),
    );

    await expect(
      service.update(
        'dsar-1',
        { status: DsarStatus.Rejected, outcomeNote: 'Out of scope.' },
        'operator-2',
      ),
    ).rejects.toMatchObject({
      response: { code: 'DSAR_STATUS_CHANGED', currentStatus: 'resolved' },
    });

    expect(requestRepository.save).not.toHaveBeenCalled();
    expect(auditRepository.save).not.toHaveBeenCalled();
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('answers 409 when the row moved since the operator read it', async () => {
    requestRepository.findOne.mockResolvedValue(
      makeRequest({ status: DsarStatus.InReview }),
    );

    await expect(
      service.update(
        'dsar-1',
        {
          status: DsarStatus.Resolved,
          outcomeNote: 'Export sent.',
          expectedStatus: DsarStatus.Received,
        },
        'operator-1',
      ),
    ).rejects.toThrow(ConflictException);

    expect(requestRepository.save).not.toHaveBeenCalled();
  });

  it('answers 400 DSAR_OUTCOME_NOTE_REQUIRED before opening a transaction', async () => {
    await expect(
      service.update('dsar-1', { status: DsarStatus.Resolved }, 'operator-1'),
    ).rejects.toThrow(BadRequestException);

    expect(transaction).not.toHaveBeenCalled();
  });
});
