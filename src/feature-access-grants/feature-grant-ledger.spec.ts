import { HttpException } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { CINEMA_ACCESS } from '../cinema/cinema-access.feature';
import { STUDIO_ACCESS } from '../studio/studio-access.feature';
import { FeatureAccess, FeatureAccessGrantRow } from './feature-access';
import {
  FeatureGrantLedger,
  FeatureGrantLedgerDependencies,
} from './feature-grant-ledger';

const STAFF_ID = 'ab000000-0000-4000-8000-000000000001';
const MEMBER_ID = 'ab000000-0000-4000-8000-000000000002';
const GRANTED_AT = new Date('2026-12-03T10:00:00.000Z');

interface LedgerCase {
  feature: string;
  featureAccess: FeatureAccess;
}

const LEDGER_CASES: LedgerCase[] = [
  { feature: 'studio', featureAccess: STUDIO_ACCESS },
  { feature: 'cinema', featureAccess: CINEMA_ACCESS },
];

function storedGrant(grantedById: string | null): FeatureAccessGrantRow {
  return { userId: MEMBER_ID, grantedById, createdAt: GRANTED_AT };
}

describe.each(LEDGER_CASES)('FeatureGrantLedger ($feature)', (ledgerCase) => {
  const { featureAccess } = ledgerCase;
  let insertedRows: { id: string }[];
  let callOrder: string[];
  let into: jest.Mock;
  let values: jest.Mock;
  let managerQuery: jest.Mock<Promise<unknown>, [string, unknown[]?]>;
  let managerDelete: jest.Mock<
    Promise<{ affected?: number | null }>,
    [unknown, unknown]
  >;
  let manager: EntityManager;
  let grantExists: jest.Mock<Promise<boolean>, [unknown]>;
  let grantFindOne: jest.Mock<Promise<FeatureAccessGrantRow | null>, [unknown]>;
  let userExists: jest.Mock<Promise<boolean>, [unknown]>;
  let writeAuditLog: jest.Mock<Promise<string>, unknown[]>;
  let nameForUserId: jest.Mock<Promise<string>, [string]>;
  let emit: jest.Mock<boolean, [string, unknown]>;
  let ledger: FeatureGrantLedger;

  beforeEach(() => {
    insertedRows = [{ id: 'grant-1' }];
    callOrder = [];
    into = jest.fn().mockReturnThis();
    values = jest.fn().mockReturnThis();
    const insertBuilder = {
      insert: jest.fn().mockReturnThis(),
      into,
      values,
      orIgnore: jest.fn().mockReturnThis(),
      returning: jest.fn().mockReturnThis(),
      execute: jest.fn(() => Promise.resolve({ raw: insertedRows })),
    };
    managerQuery = jest
      .fn<Promise<unknown>, [string, unknown[]?]>()
      .mockResolvedValue([]);
    managerDelete = jest
      .fn<Promise<{ affected?: number | null }>, [unknown, unknown]>()
      .mockResolvedValue({ affected: 1 });
    manager = {
      createQueryBuilder: jest.fn().mockReturnValue(insertBuilder),
      delete: managerDelete,
      query: managerQuery,
    } as unknown as EntityManager;
    const transaction = jest.fn(
      async (work: (inner: EntityManager) => Promise<unknown>) => {
        const result = await work(manager);
        callOrder.push('commit');
        return result;
      },
    );
    grantExists = jest
      .fn<Promise<boolean>, [unknown]>()
      .mockResolvedValue(true);
    grantFindOne = jest
      .fn<Promise<FeatureAccessGrantRow | null>, [unknown]>()
      .mockResolvedValue(storedGrant(STAFF_ID));
    userExists = jest.fn<Promise<boolean>, [unknown]>().mockResolvedValue(true);
    writeAuditLog = jest
      .fn<Promise<string>, unknown[]>()
      .mockResolvedValue('audit-1');
    nameForUserId = jest
      .fn<Promise<string>, [string]>()
      .mockResolvedValue('Rita Lobo');
    emit = jest.fn<boolean, [string, unknown]>(() => {
      callOrder.push('emit');
      return true;
    });
    const dependencies = {
      grants: {
        exists: grantExists,
        findOne: grantFindOne,
        manager: { transaction },
      },
      users: { exists: userExists },
      modAudit: { writeAuditLog, nameForUserId },
      eventEmitter: { emit },
    } as unknown as FeatureGrantLedgerDependencies;
    ledger = new FeatureGrantLedger(featureAccess, dependencies);
  });

  it('reads a grant row by member as access', async () => {
    expect(await ledger.hasAccess(MEMBER_ID)).toBe(true);
    expect(grantExists).toHaveBeenCalledWith({ where: { userId: MEMBER_ID } });
  });

  it('answers the grant naming the granting staff member, and null once that account is gone', async () => {
    expect(await ledger.getGrant(MEMBER_ID)).toEqual({
      userId: MEMBER_ID,
      grantedAt: GRANTED_AT.toISOString(),
      grantedBy: { id: STAFF_ID, displayName: 'Rita Lobo' },
    });
    grantFindOne.mockResolvedValueOnce(storedGrant(null));
    expect((await ledger.getGrant(MEMBER_ID))?.grantedBy).toBeNull();
    grantFindOne.mockResolvedValueOnce(null);
    expect(await ledger.getGrant(MEMBER_ID)).toBeNull();
  });

  it('grants into the feature entity, audits, clears the request and emits after commit', async () => {
    await ledger.grant(STAFF_ID, MEMBER_ID);
    expect(into).toHaveBeenCalledWith(featureAccess.spec.grantEntity);
    expect(values).toHaveBeenCalledWith({
      userId: MEMBER_ID,
      grantedById: STAFF_ID,
    });
    expect(writeAuditLog).toHaveBeenCalledWith(
      null,
      STAFF_ID,
      featureAccess.spec.auditActions.granted,
      undefined,
      undefined,
      undefined,
      manager,
      MEMBER_ID,
    );
    expect(managerQuery.mock.calls).toEqual([
      [featureAccess.sql.requestDeleteByMember, [MEMBER_ID]],
    ]);
    expect(emit.mock.calls).toEqual([
      [featureAccess.spec.grantedEvent, { userId: MEMBER_ID }],
    ]);
    expect(callOrder).toEqual(['commit', 'emit']);
  });

  it('a repeat grant writes no audit and emits nothing, and still clears the request', async () => {
    insertedRows = [];
    const response = await ledger.grant(STAFF_ID, MEMBER_ID);
    expect(response.userId).toBe(MEMBER_ID);
    expect(writeAuditLog).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(managerQuery).toHaveBeenCalledWith(
      featureAccess.sql.requestDeleteByMember,
      [MEMBER_ID],
    );
  });

  it('revokes by member and audits only a removed row', async () => {
    await ledger.revoke(STAFF_ID, MEMBER_ID);
    expect(managerDelete).toHaveBeenCalledWith(featureAccess.spec.grantEntity, {
      userId: MEMBER_ID,
    });
    expect(writeAuditLog).toHaveBeenCalledWith(
      null,
      STAFF_ID,
      featureAccess.spec.auditActions.revoked,
      undefined,
      undefined,
      undefined,
      manager,
      MEMBER_ID,
    );
    writeAuditLog.mockClear();
    managerDelete.mockResolvedValue({ affected: 0 });
    await ledger.revoke(STAFF_ID, MEMBER_ID);
    expect(writeAuditLog).not.toHaveBeenCalled();
  });

  it('answers the feature member refusal for an unknown member on every drawer route', async () => {
    userExists.mockResolvedValue(false);
    const expectedResponse = featureAccess.spec.memberNotFound().getResponse();
    const drawerCalls: (() => Promise<unknown>)[] = [
      () => ledger.getGrant(MEMBER_ID),
      () => ledger.grant(STAFF_ID, MEMBER_ID),
      () => ledger.revoke(STAFF_ID, MEMBER_ID),
    ];
    for (const call of drawerCalls) {
      const refusal: unknown = await call().then(
        () => 'resolved',
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(HttpException);
      expect((refusal as HttpException).getStatus()).toBe(404);
      expect((refusal as HttpException).getResponse()).toEqual(
        expectedResponse,
      );
    }
    expect(managerQuery).not.toHaveBeenCalled();
  });
});
