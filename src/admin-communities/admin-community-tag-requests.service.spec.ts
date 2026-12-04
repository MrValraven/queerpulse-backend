import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { UserRole } from '../users/entities/user.entity';
import { Community } from '../communities/entities/community.entity';
import { CommunityTagRequest } from '../communities/entities/community-tag-request.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import { AdminCommunityTagRequestsService } from './admin-community-tag-requests.service';

describe('AdminCommunityTagRequestsService', () => {
  let service: AdminCommunityTagRequestsService;
  let tagRequests: { findOne: jest.Mock; save: jest.Mock };
  let communities: { findOne: jest.Mock; find: jest.Mock };
  let profiles: { find: jest.Mock };
  let notifications: { create: jest.Mock };

  beforeEach(async () => {
    tagRequests = { findOne: jest.fn(), save: jest.fn() };
    communities = { findOne: jest.fn(), find: jest.fn() };
    profiles = { find: jest.fn() };
    notifications = { create: jest.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AdminCommunityTagRequestsService,
        {
          provide: getRepositoryToken(CommunityTagRequest),
          useValue: tagRequests,
        },
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: NotificationsService, useValue: notifications },
      ],
    }).compile();
    service = module.get(AdminCommunityTagRequestsService);
  });

  describe('resolve', () => {
    it('404s an unknown tag request with COMMUNITY_ADMIN_TAG_REQUEST_NOT_FOUND and writes nothing', async () => {
      tagRequests.findOne.mockResolvedValue(null);

      await expect(
        service.resolve('missing', 'admin-1', UserRole.Admin),
      ).rejects.toMatchObject({
        status: 404,
        response: { code: 'COMMUNITY_ADMIN_TAG_REQUEST_NOT_FOUND' },
      });
      expect(tagRequests.save).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });
  });
});
