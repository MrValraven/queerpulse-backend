import { EventEmitter2 } from '@nestjs/event-emitter';
import { Repository } from 'typeorm';
import { ModAuditService } from '../moderation/mod-audit.service';
import { User } from '../users/entities/user.entity';
import { CinemaAccessService } from './cinema-access.service';
import { CinemaAccessGrant } from './entities/cinema-access-grant.entity';

const STAFF_ID = '7c000000-0000-4000-8000-000000000001';
const MEMBER_ID = '7c000000-0000-4000-8000-000000000002';
const GRANTED_AT = new Date('2026-11-30T10:00:00.000Z');
const GRANT_ID = 'grant-1';

describe('CinemaAccessService', () => {
  let insertExecute: jest.Mock;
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
  let service: CinemaAccessService;

  const storedGrant = (grantedById: string | null): CinemaAccessGrant => ({
    id: GRANT_ID,
    userId: MEMBER_ID,
    grantedById,
    createdAt: GRANTED_AT,
  });

  beforeEach(() => {
    insertExecute = jest.fn().mockResolvedValue({ raw: [{ id: GRANT_ID }] });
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
      query: jest.fn().mockResolvedValue([]),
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
    service = new CinemaAccessService(
      grants as unknown as Repository<CinemaAccessGrant>,
      users as unknown as Repository<User>,
      modAudit as unknown as ModAuditService,
      { emit } as unknown as EventEmitter2,
    );
  });

  it('answers 404 cinema_member_not_found for an unknown member on every drawer route', async () => {
    users.exists.mockResolvedValue(false);
    for (const call of [
      () => service.getGrant('x'),
      () => service.grant('s', 'x'),
      () => service.revoke('s', 'x'),
    ]) {
      await expect(call()).rejects.toMatchObject({
        response: { code: 'cinema_member_not_found', statusCode: 404 },
      });
    }
  });
});
