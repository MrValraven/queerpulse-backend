import { HttpException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { Profile } from '../users/entities/profile.entity';
import { CommunityGovernanceLogService } from './community-governance-log.service';
import { CommunitySupportOffersService } from './community-support-offers.service';
import {
  CommunityMember,
  RosterRole,
} from './entities/community-member.entity';
import {
  CommunitySupportOffer,
  CommunitySupportOfferStatus,
} from './entities/community-support-offer.entity';
import { Community } from './entities/community.entity';

const SLUG = 'queer-devs';
const COMMUNITY_ID = 'community-1';
const STAFF_ID = 'staff-1';
const OFFER_ID = 'offer-1';

describe('CommunitySupportOffersService staff gates', () => {
  let service: CommunitySupportOffersService;
  let communities: { findOne: jest.Mock };
  let members: { findOne: jest.Mock };
  let offers: { find: jest.Mock; findOne: jest.Mock };
  let contentModeration: { stateFor: jest.Mock };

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

  function respond(): Promise<unknown> {
    return service.respond(
      SLUG,
      STAFF_ID,
      OFFER_ID,
      CommunitySupportOfferStatus.Acknowledged,
    );
  }

  beforeEach(async () => {
    communities = {
      findOne: jest
        .fn()
        .mockResolvedValue({ id: COMMUNITY_ID, slug: SLUG, archivedAt: null }),
    };
    members = { findOne: jest.fn() };
    callerHoldsRole(RosterRole.Mod);
    offers = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
    };
    contentModeration = {
      stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommunitySupportOffersService,
        {
          provide: getRepositoryToken(CommunitySupportOffer),
          useValue: offers,
        },
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(CommunityMember), useValue: members },
        {
          provide: getRepositoryToken(Profile),
          useValue: { find: jest.fn().mockResolvedValue([]) },
        },
        {
          provide: CommunityGovernanceLogService,
          useValue: { log: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: ContentModerationService, useValue: contentModeration },
      ],
    }).compile();
    service = module.get(CommunitySupportOffersService);
  });

  describe('respond (staff write)', () => {
    it('answers an archived community with 409 COMMUNITY_ARCHIVED for staff', async () => {
      archiveCommunity();

      expect(await refusalOf(respond())).toEqual({
        status: 409,
        code: 'COMMUNITY_ARCHIVED',
      });
      expect(offers.findOne).not.toHaveBeenCalled();
    });

    it('answers a taken-down community with 403 COMMUNITY_TAKEN_DOWN for staff and 404 for a plain member', async () => {
      takeDown();
      expect(await refusalOf(respond())).toEqual({
        status: 403,
        code: 'COMMUNITY_TAKEN_DOWN',
      });

      callerHoldsRole(RosterRole.Member);
      expect((await refusalOf(respond())).status).toBe(404);
      expect(offers.findOne).not.toHaveBeenCalled();
    });
  });

  describe('listBySlug (staff read)', () => {
    it('lets staff keep reading the offers of a taken-down community', async () => {
      takeDown();

      await expect(service.listBySlug(SLUG, STAFF_ID)).resolves.toEqual({
        offers: [],
        openCount: 0,
      });
    });

    it('answers a plain member of a taken-down community with 404 (R3-09)', async () => {
      takeDown();
      callerHoldsRole(RosterRole.Member);

      expect((await refusalOf(service.listBySlug(SLUG, STAFF_ID))).status).toBe(
        404,
      );
      expect(offers.find).not.toHaveBeenCalled();
    });

    it('keeps the 404 for an archived community', async () => {
      archiveCommunity();

      expect((await refusalOf(service.listBySlug(SLUG, STAFF_ID))).status).toBe(
        404,
      );
    });
  });
});
