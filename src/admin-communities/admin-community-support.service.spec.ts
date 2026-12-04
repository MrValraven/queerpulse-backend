import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { CommunityGovernanceLogService } from '../communities/community-governance-log.service';
import { CommunityMember } from '../communities/entities/community-member.entity';
import { CommunitySupportOffer } from '../communities/entities/community-support-offer.entity';
import { Community } from '../communities/entities/community.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import { CreateCommunitySupportOfferDto } from './dto/create-community-support-offer.dto';
import { AdminCommunitySupportService } from './admin-community-support.service';

describe('AdminCommunitySupportService', () => {
  let service: AdminCommunitySupportService;
  let offers: { exists: jest.Mock; save: jest.Mock; create: jest.Mock };
  let communities: { findOne: jest.Mock };
  let members: { find: jest.Mock };
  let profiles: { find: jest.Mock };
  let notifications: { create: jest.Mock };
  let governanceLog: { log: jest.Mock };

  beforeEach(async () => {
    offers = { exists: jest.fn(), save: jest.fn(), create: jest.fn() };
    communities = {
      findOne: jest.fn().mockResolvedValue({
        id: 'community-1',
        slug: 'circle-of-care',
        archivedAt: null,
      }),
    };
    members = { find: jest.fn() };
    profiles = { find: jest.fn() };
    notifications = { create: jest.fn() };
    governanceLog = { log: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminCommunitySupportService,
        {
          provide: getRepositoryToken(CommunitySupportOffer),
          useValue: offers,
        },
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(CommunityMember), useValue: members },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: NotificationsService, useValue: notifications },
        { provide: CommunityGovernanceLogService, useValue: governanceLog },
      ],
    }).compile();
    service = module.get(AdminCommunitySupportService);
  });

  describe('create', () => {
    it('409s with COMMUNITY_SUPPORT_OFFER_ALREADY_WAITING when an offer is still unanswered and writes nothing', async () => {
      offers.exists.mockResolvedValue(true);
      const dto: CreateCommunitySupportOfferDto = {
        options: ['message_moderators'],
      };

      await expect(
        service.create('circle-of-care', 'staff-1', dto),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'COMMUNITY_SUPPORT_OFFER_ALREADY_WAITING' },
      });
      expect(offers.save).not.toHaveBeenCalled();
      expect(governanceLog.log).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });
  });
});
