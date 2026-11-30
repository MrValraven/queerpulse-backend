import type { EntityManager } from 'typeorm';
import {
  CLAIM_CREDIT_NOTICES_SQL,
  claimCreditNoticesWithin,
} from './cinema-credit-notices';
import {
  linkableCinemaPersonaSql,
  visibleCinemaTitleSql,
} from './cinema-visibility';

describe('claimCreditNoticesWithin', () => {
  let manager: { query: jest.Mock };

  beforeEach(() => {
    manager = { query: jest.fn() };
  });

  it('claims only linked, unnotified credits on a visible title', () => {
    expect(CLAIM_CREDIT_NOTICES_SQL).toContain(
      '"credit"."owners_notified_at" IS NULL',
    );
    expect(CLAIM_CREDIT_NOTICES_SQL).toContain(visibleCinemaTitleSql('title'));
    expect(CLAIM_CREDIT_NOTICES_SQL).toContain(
      linkableCinemaPersonaSql('persona'),
    );
    expect(CLAIM_CREDIT_NOTICES_SQL).toContain('RETURNING "credit"."id"');
  });

  it('passes the title scope and returns the claimed ids', async () => {
    manager.query.mockResolvedValue([[{ id: 'credit-1' }], 1]);
    await expect(
      claimCreditNoticesWithin(manager as unknown as EntityManager, {
        titleId: 'title-1',
      }),
    ).resolves.toEqual(['credit-1']);
    expect(manager.query).toHaveBeenCalledWith(CLAIM_CREDIT_NOTICES_SQL, [
      'title-1',
      null,
    ]);
  });

  it('passes the credit scope', async () => {
    manager.query.mockResolvedValue([[{ id: 'credit-2' }], 1]);
    await expect(
      claimCreditNoticesWithin(manager as unknown as EntityManager, {
        creditId: 'credit-2',
      }),
    ).resolves.toEqual(['credit-2']);
    expect(manager.query).toHaveBeenCalledWith(CLAIM_CREDIT_NOTICES_SQL, [
      null,
      'credit-2',
    ]);
  });

  it('returns nothing when every credit was already announced', async () => {
    manager.query.mockResolvedValue([[], 0]);
    await expect(
      claimCreditNoticesWithin(manager as unknown as EntityManager, {
        titleId: 'title-1',
      }),
    ).resolves.toEqual([]);
  });
});
