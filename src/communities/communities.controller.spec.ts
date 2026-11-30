import { BadRequestException } from '@nestjs/common';
import { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { CreatorDraftSlotsService } from '../creator-drafts/creator-draft-slots.service';
import { CommunitiesController } from './communities.controller';
import { CommunitiesService } from './communities.service';
import { CommunityPostsService } from './community-posts.service';
import { COMMUNITY_KIND_INVALID_CODE } from './community-kind';
import { CreateCommunityDto } from './dto/create-community.dto';
import { CommunityKind } from './entities/community.entity';

const viewer: CurrentUserData = {
  userId: 'u1',
  email: 'u1@example.com',
  status: 'active',
  role: 'member',
};

// The harness the create and update specs extend: the controller built with
// jest mocks for the three services it takes.
function makeController() {
  const communitiesService = {
    list: jest.fn().mockResolvedValue({ items: [], facets: {} }),
    create: jest.fn(),
  };
  const communityPostsService = {};
  const creatorDraftSlots = {
    discardAfterPublish: jest.fn().mockResolvedValue(undefined),
  };
  const controller = new CommunitiesController(
    communitiesService as unknown as CommunitiesService,
    communityPostsService as unknown as CommunityPostsService,
    creatorDraftSlots as unknown as CreatorDraftSlotsService,
  );
  return { controller, communitiesService, creatorDraftSlots };
}

describe('CommunitiesController', () => {
  describe('list', () => {
    it('passes the parsed kind to the listing', async () => {
      const { controller, communitiesService } = makeController();

      await controller.list(viewer, { kind: 'book_club' });

      expect(communitiesService.list).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ kind: 'book_club' }),
      );
    });

    it('defaults the listing kind to community', async () => {
      const { controller, communitiesService } = makeController();

      await controller.list(viewer, {});

      expect(communitiesService.list).toHaveBeenCalledWith(
        'u1',
        expect.objectContaining({ kind: 'community' }),
      );
    });

    it('refuses an unknown kind with community_kind_invalid before listing', async () => {
      const { controller, communitiesService } = makeController();

      let thrown: unknown;
      try {
        await controller.list(viewer, { kind: 'Book_Club' });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(BadRequestException);
      expect((thrown as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({ code: COMMUNITY_KIND_INVALID_CODE }),
      );
      expect(communitiesService.list).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    const baseBody = {
      name: 'Night swim',
      handle: 'night-swim',
    } as CreateCommunityDto;

    it('discards the community draft after a community is created', async () => {
      const { controller, communitiesService, creatorDraftSlots } =
        makeController();
      communitiesService.create.mockResolvedValue({ slug: 'night-swim' });

      const created = await controller.create(viewer, {
        ...baseBody,
        kind: CommunityKind.Community,
      });

      expect(created).toEqual({ slug: 'night-swim' });
      expect(creatorDraftSlots.discardAfterPublish).toHaveBeenCalledWith(
        'u1',
        'community',
      );
    });

    it('discards the community draft after a create that names no kind', async () => {
      const { controller, communitiesService, creatorDraftSlots } =
        makeController();
      communitiesService.create.mockResolvedValue({ slug: 'night-swim' });

      await controller.create(viewer, baseBody);

      expect(creatorDraftSlots.discardAfterPublish).toHaveBeenCalledWith(
        'u1',
        'community',
      );
    });

    it('keeps the community draft when a book club is created', async () => {
      const { controller, communitiesService, creatorDraftSlots } =
        makeController();
      communitiesService.create.mockResolvedValue({ slug: 'page-turners' });

      const created = await controller.create(viewer, {
        ...baseBody,
        kind: CommunityKind.BookClub,
      });

      expect(created).toEqual({ slug: 'page-turners' });
      expect(communitiesService.create).toHaveBeenCalledTimes(1);
      expect(creatorDraftSlots.discardAfterPublish).not.toHaveBeenCalled();
    });
  });
});
