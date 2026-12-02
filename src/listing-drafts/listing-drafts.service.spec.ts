import { BadRequestException, ConflictException } from '@nestjs/common';
import { ListingDraft } from './entities/listing-draft.entity';
import {
  LISTING_DRAFTS_MAX_PER_MEMBER,
  LISTING_DRAFT_MAX_PAYLOAD_BYTES,
} from './listing-drafts.constants';
import { ListingDraftsService } from './listing-drafts.service';

describe('ListingDraftsService', () => {
  let draftRepository: {
    count: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let transactionManager: { query: jest.Mock; getRepository: jest.Mock };
  let listingDrafts: {
    findOne: jest.Mock;
    save: jest.Mock;
    createQueryBuilder: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  let summaryQuery: {
    select: jest.Mock;
    addSelect: jest.Mock;
    where: jest.Mock;
    orderBy: jest.Mock;
    getRawMany: jest.Mock;
  };
  let service: ListingDraftsService;

  beforeEach(() => {
    draftRepository = {
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn((value: Partial<ListingDraft>) => value),
      save: jest.fn((value: Partial<ListingDraft>) =>
        Promise.resolve({ ...value, id: 'draft-new' }),
      ),
    };
    transactionManager = {
      query: jest.fn().mockResolvedValue([]),
      getRepository: jest.fn().mockReturnValue(draftRepository),
    };
    summaryQuery = {
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([]),
    };
    listingDrafts = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn((value: ListingDraft) => Promise.resolve(value)),
      createQueryBuilder: jest.fn().mockReturnValue(summaryQuery),
      manager: {
        transaction: jest.fn(
          (work: (manager: typeof transactionManager) => unknown) =>
            work(transactionManager),
        ),
      },
    };
    service = new ListingDraftsService(listingDrafts as never);
  });

  describe('save', () => {
    it('creates a new draft under the per-member advisory lock', async () => {
      const result = await service.save('member-1', { payload: { step: 1 } });

      expect(result).toEqual({ id: 'draft-new' });
      expect(transactionManager.query).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext($1))',
        ['listing_drafts_create:member-1'],
      );
      expect(draftRepository.count).toHaveBeenCalledWith({
        where: { userId: 'member-1' },
      });
    });

    it('refuses a new draft with LISTING_DRAFT_LIMIT_REACHED at the cap', async () => {
      draftRepository.count.mockResolvedValue(LISTING_DRAFTS_MAX_PER_MEMBER);

      await expect(
        service.save('member-1', { payload: { step: 1 } }),
      ).rejects.toMatchObject({
        response: { code: 'LISTING_DRAFT_LIMIT_REACHED' },
      });
      await expect(
        service.save('member-1', { payload: { step: 1 } }),
      ).rejects.toThrow(ConflictException);
      expect(draftRepository.save).not.toHaveBeenCalled();
    });

    it('saves over an existing draft at the cap without counting', async () => {
      draftRepository.count.mockResolvedValue(LISTING_DRAFTS_MAX_PER_MEMBER);
      listingDrafts.findOne.mockResolvedValue({
        id: 'draft-1',
        userId: 'member-1',
        payload: {},
      });

      const result = await service.save('member-1', {
        id: 'draft-1',
        payload: { step: 2 },
      });

      expect(result).toEqual({ id: 'draft-1' });
      expect(listingDrafts.manager.transaction).not.toHaveBeenCalled();
    });

    it('refuses an oversized payload with LISTING_DRAFT_PAYLOAD_TOO_LARGE', async () => {
      const oversizedPayload = {
        blurb: 'x'.repeat(LISTING_DRAFT_MAX_PAYLOAD_BYTES),
      };

      await expect(
        service.save('member-1', { payload: oversizedPayload }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.save('member-1', { payload: oversizedPayload }),
      ).rejects.toMatchObject({
        response: { code: 'LISTING_DRAFT_PAYLOAD_TOO_LARGE' },
      });
    });
  });

  describe('list', () => {
    it('reads only the summary columns, never the whole payload', async () => {
      const updatedAt = new Date('2026-11-30T12:00:00.000Z');
      summaryQuery.getRawMany.mockResolvedValue([
        { id: 'draft-1', updatedAt, wizardName: 'Tasca', wizardStep: 2 },
      ]);

      const summaries = await service.list('member-1');

      expect(summaries).toEqual([
        {
          id: 'draft-1',
          name: 'Tasca',
          step: 2,
          updatedAt: updatedAt.toISOString(),
        },
      ]);
      const selectCalls = summaryQuery.select.mock.calls as [string][];
      const addSelectCalls = summaryQuery.addSelect.mock.calls as [string][];
      const selectedExpressions = [...selectCalls, ...addSelectCalls].map(
        ([expression]) => expression,
      );
      expect(selectedExpressions).not.toContain('listingDraft.payload');
      expect(summaryQuery.where).toHaveBeenCalledWith(
        'listingDraft.userId = :userId',
        { userId: 'member-1' },
      );
    });
  });
});
