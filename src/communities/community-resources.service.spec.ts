import { HttpException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { NotificationsService } from '../notifications/notifications.service';
import { Profile } from '../users/entities/profile.entity';
import { CommunityResourcesService } from './community-resources.service';
import {
  CommunityMember,
  RosterRole,
} from './entities/community-member.entity';
import {
  CommunityResource,
  CommunityResourceKind,
} from './entities/community-resource.entity';
import { Community } from './entities/community.entity';

const SLUG = 'queer-devs';
const COMMUNITY_ID = 'community-1';
const STAFF_ID = 'staff-1';

describe('CommunityResourcesService staff write gate', () => {
  let service: CommunityResourcesService;
  let communities: { findOne: jest.Mock };
  let members: { findOne: jest.Mock };
  let resources: { count: jest.Mock; save: jest.Mock };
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

  function callerHoldsRole(role: RosterRole): void {
    members.findOne.mockResolvedValue({
      communityId: COMMUNITY_ID,
      userId: STAFF_ID,
      role,
    });
  }

  function createResource(): Promise<unknown> {
    return service.create(SLUG, STAFF_ID, {
      title: 'Mutual aid sheet',
      url: 'https://example.org/aid',
      kind: CommunityResourceKind.Link,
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
    resources = {
      count: jest.fn().mockResolvedValue(0),
      save: jest.fn(),
    };
    contentModeration = {
      stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CommunityResourcesService,
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(CommunityMember), useValue: members },
        { provide: getRepositoryToken(CommunityResource), useValue: resources },
        {
          provide: getRepositoryToken(Profile),
          useValue: { find: jest.fn().mockResolvedValue([]) },
        },
        { provide: DataSource, useValue: {} },
        { provide: NotificationsService, useValue: {} },
        { provide: ContentModerationService, useValue: contentModeration },
      ],
    }).compile();
    service = module.get(CommunityResourcesService);
  });

  it('answers create on an archived community with 409 COMMUNITY_ARCHIVED for staff', async () => {
    communities.findOne.mockResolvedValue({
      id: COMMUNITY_ID,
      slug: SLUG,
      archivedAt: new Date('2026-09-01T00:00:00.000Z'),
    });

    expect(await refusalOf(createResource())).toEqual({
      status: 409,
      code: 'COMMUNITY_ARCHIVED',
    });
    expect(resources.count).not.toHaveBeenCalled();
  });

  it('answers create on a taken-down community with 403 COMMUNITY_TAKEN_DOWN for staff and 404 for a plain member', async () => {
    contentModeration.stateFor.mockResolvedValue({
      hidden: true,
      removed: false,
    });
    expect(await refusalOf(createResource())).toEqual({
      status: 403,
      code: 'COMMUNITY_TAKEN_DOWN',
    });

    callerHoldsRole(RosterRole.Member);
    expect((await refusalOf(createResource())).status).toBe(404);
    expect(resources.count).not.toHaveBeenCalled();
  });

  it('answers reorder on an archived community with 409 COMMUNITY_ARCHIVED for staff', async () => {
    communities.findOne.mockResolvedValue({
      id: COMMUNITY_ID,
      slug: SLUG,
      archivedAt: new Date('2026-09-01T00:00:00.000Z'),
    });

    expect(
      await refusalOf(service.reorder(SLUG, STAFF_ID, { resourceIds: [] })),
    ).toEqual({ status: 409, code: 'COMMUNITY_ARCHIVED' });
  });
});
