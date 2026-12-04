import { EventEmitter2 } from '@nestjs/event-emitter';
import { Repository } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import { User } from '../users/entities/user.entity';
import { StudioAccessGrant } from './entities/studio-access-grant.entity';
import { StudioAccessService } from './studio-access.service';

const STAFF_ID = '7c000000-0000-4000-8000-000000000001';
const MEMBER_ID = '7c000000-0000-4000-8000-000000000002';
const GRANTED_AT = new Date('2026-10-08T10:00:00.000Z');
const GRANT_ID = 'grant-1';

describe('StudioAccessService', () => {
  let insertExecute: jest.Mock;
  let managerQuery: jest.Mock;
  let emit: jest.Mock;
  let manager: {
    createQueryBuilder: jest.Mock;
    delete: jest.Mock;
    query: jest.Mock;
  };
  let grants: {
    exists: jest.Mock;
    findOne: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  let users: { exists: jest.Mock };
  let modAudit: { writeAuditLog: jest.Mock; nameForUserId: jest.Mock };
  let service: StudioAccessService;

  const storedGrant = (grantedById: string | null): StudioAccessGrant => ({
    id: 'grant-1',
    userId: MEMBER_ID,
    grantedById,
    createdAt: GRANTED_AT,
  });

  beforeEach(() => {
    insertExecute = jest.fn().mockResolvedValue({ raw: [{ id: GRANT_ID }] });
    managerQuery = jest.fn().mockResolvedValue([]);
    emit = jest.fn();
    const insertBuilder = {
      insert: jest.fn().mockReturnThis(),
      into: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      orIgnore: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      execute: insertExecute,
    };
    manager = {
      createQueryBuilder: jest.fn().mockReturnValue(insertBuilder),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      query: managerQuery,
    };
    grants = {
      exists: jest.fn().mockResolvedValue(true),
      findOne: jest.fn().mockResolvedValue(storedGrant(STAFF_ID)),
      manager: {
        transaction: jest.fn((work: (inner: typeof manager) => unknown) =>
          Promise.resolve(work(manager)),
        ),
      },
    };
    users = { exists: jest.fn().mockResolvedValue(true) };
    modAudit = {
      writeAuditLog: jest.fn().mockResolvedValue('audit-1'),
      nameForUserId: jest.fn().mockResolvedValue('Rita Lobo'),
    };
    service = new StudioAccessService(
      grants as unknown as Repository<StudioAccessGrant>,
      users as unknown as Repository<User>,
      modAudit as unknown as ModAuditService,
      { emit } as unknown as EventEmitter2,
    );
  });

  it('answers 404 studio_member_not_found for an unknown member on every route', async () => {
    users.exists.mockResolvedValue(false);
    for (const call of [
      () => service.getGrant(MEMBER_ID),
      () => service.grant(STAFF_ID, MEMBER_ID),
      () => service.revoke(STAFF_ID, MEMBER_ID),
    ]) {
      await expect(call()).rejects.toMatchObject({
        response: { code: 'studio_member_not_found', statusCode: 404 },
      });
    }
  });
});
