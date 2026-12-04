import { HttpException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { Profile } from '../users/entities/profile.entity';
import { CommunityGovernanceHistoryService } from './community-governance-history.service';
import { CommunityGovernanceLogService } from './community-governance-log.service';
import {
  CommunityMember,
  RosterRole,
} from './entities/community-member.entity';
import { Community } from './entities/community.entity';

const SLUG = 'queer-devs';
const COMMUNITY_ID = 'community-1';
const STAFF_ID = 'staff-1';

describe('CommunityGovernanceHistoryService staff read gate', () => {
  let service: CommunityGovernanceHistoryService;
  let communities: { findOne: jest.Mock };
  let members: { findOne: jest.Mock };
  let contentModeration: { stateFor: jest.Mock };
  let entriesQuery: {
    andWhere: jest.Mock;
    skip: jest.Mock;
    take: jest.Mock;
    getManyAndCount: jest.Mock;
  };

  /** The status and code a rejected call carries. */
  async function refusalOf(
    promise: Promise<unknown>,
  ): Promise<{ status: number; code: unknown }> {
    try {
      await promise;
    } catch (error) {
      const httpError = error as HttpException;
      return {
        status: httpError.getStatus(),
        code: (httpError.getResponse() as { code?: string }).code,
      };
    }
    throw new Error('Expected the call to reject');
  }

  /** Resolve the slug as the repository does: a lookup filtered on
   *  `archivedAt` misses an archived community. */
  function archiveCommunity(): void {
    const archived = {
      id: COMMUNITY_ID,
      slug: SLUG,
      archivedAt: new Date('2026-09-01T00:00:00.000Z'),
    };
    communities.findOne.mockImplementation(
      ({ where }: { where: Record<string, unknown> }) =>
        Promise.resolve('archivedAt' in where ? null : archived),
    );
  }

  function takeDown(): void {
    contentModeration.stateFor.mockResolvedValue({
      hidden: true,
      removed: false,
    });
  }

  function callerHoldsRole(role: RosterRole): void {
    members.findOne.mockResolvedValue({
      communityId: COMMUNITY_ID,
      userId: STAFF_ID,
      role,
    });
  }

  beforeEach(async () => {
    communities = {
      findOne: jest
        .fn()
        .mockResolvedValue({ id: COMMUNITY_ID, slug: SLUG, archivedAt: null }),
    };
    members = { findOne: jest.fn() };
    callerHoldsRole(RosterRole.Mod);
    contentModeration = {
      stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
    };
    entriesQuery = {
      andWhere: jest.fn().mockReturnThis(),
      skip: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommunityGovernanceHistoryService,
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(CommunityMember), useValue: members },
        {
          provide: getRepositoryToken(Profile),
          useValue: { find: jest.fn().mockResolvedValue([]) },
        },
        {
          provide: CommunityGovernanceLogService,
          useValue: { entriesForCommunity: jest.fn(() => entriesQuery) },
        },
        { provide: ContentModerationService, useValue: contentModeration },
      ],
    }).compile();
    service = module.get(CommunityGovernanceHistoryService);
  });

  it('lets staff read the trail of a live community', async () => {
    await expect(service.listBySlug(SLUG, STAFF_ID, {})).resolves.toMatchObject(
      { items: [], total: 0 },
    );
  });

  it('lets staff keep reading the trail of a taken-down community without reading the takedown state', async () => {
    takeDown();

    await expect(service.listBySlug(SLUG, STAFF_ID, {})).resolves.toMatchObject(
      { items: [], total: 0 },
    );
    expect(contentModeration.stateFor).not.toHaveBeenCalled();
  });

  it('answers a plain member of a taken-down community with 404 (R3-09)', async () => {
    takeDown();
    callerHoldsRole(RosterRole.Member);

    expect(
      (await refusalOf(service.listBySlug(SLUG, STAFF_ID, {}))).status,
    ).toBe(404);
    expect(entriesQuery.getManyAndCount).not.toHaveBeenCalled();
  });

  it('answers a plain member of a live community with 403', async () => {
    callerHoldsRole(RosterRole.Member);

    expect(
      (await refusalOf(service.listBySlug(SLUG, STAFF_ID, {}))).status,
    ).toBe(403);
  });

  it('keeps the 404 for an archived community', async () => {
    archiveCommunity();

    expect(
      (await refusalOf(service.listBySlug(SLUG, STAFF_ID, {}))).status,
    ).toBe(404);
  });
});
