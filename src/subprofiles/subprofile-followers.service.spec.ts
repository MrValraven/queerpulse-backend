import { BadRequestException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { BlockFilterService } from '../social/block-filter.service';
import {
  Subprofile,
  SubprofileLinkVisibility,
  SubprofileStatus,
  SubprofileVisibility,
} from './entities/subprofile.entity';
import { SubprofileFollower } from './entities/subprofile-follower.entity';
import { memberShownOnPeopleListSql } from './persona-creator-gates';
import { SubprofileFollowersService } from './subprofile-followers.service';
import {
  memberNotHiddenFromViewerSql,
  memberNotTakenDownSql,
} from './subprofile-owner-member-gates';
import { SubprofileMembershipService } from './subprofile-membership.service';
import { SUBPROFILE_FOLLOWED } from './subprofile.events';

const PERSONA_ID = 'sp-1';
const CREATOR_ID = 'creator-1';
const CO_OWNER_ID = 'co-owner-1';
const VISITOR_ID = 'visitor-1';

// The followable persona `resolveFollowablePersona` loads: published, open and
// live (`removedAt` null). Only the fields the follow path reads.
function makePersona(overrides: Partial<Subprofile> = {}): Subprofile {
  return {
    id: PERSONA_ID,
    userId: CREATOR_ID,
    slug: 'nightform',
    status: SubprofileStatus.Published,
    visibility: SubprofileVisibility.Open,
    linkVisibility: SubprofileLinkVisibility.Linked,
    removedAt: null,
    ...overrides,
  } as Subprofile;
}

describe('SubprofileFollowersService.follow', () => {
  let service: SubprofileFollowersService;
  // The follow insert runs in `followers.manager.transaction`, on the
  // transaction's own manager, after a locked re-read of the persona.
  let transactionManager: { findOne: jest.Mock; insert: jest.Mock };
  let followers: { manager: { transaction: jest.Mock } };
  // The persona read's options, typed so a test can read its `where`.
  let subprofiles: {
    findOne: jest.Mock<
      Promise<Subprofile | null>,
      [{ where: Record<string, unknown> }]
    >;
  };
  let blockFilter: { isBlockedEitherWay: jest.Mock };
  let eventEmitter: { emit: jest.Mock };
  let contentModeration: { stateFor: jest.Mock };
  let membership: { isMember: jest.Mock };

  beforeEach(() => {
    transactionManager = {
      findOne: jest.fn().mockResolvedValue(makePersona()),
      insert: jest.fn().mockResolvedValue(undefined),
    };
    followers = {
      manager: {
        transaction: jest.fn(
          (work: (manager: typeof transactionManager) => Promise<unknown>) =>
            work(transactionManager),
        ),
      },
    };
    subprofiles = {
      findOne: jest
        .fn<Promise<Subprofile | null>, [{ where: Record<string, unknown> }]>()
        .mockResolvedValue(makePersona()),
    };
    blockFilter = { isBlockedEitherWay: jest.fn().mockResolvedValue(false) };
    eventEmitter = { emit: jest.fn() };
    contentModeration = {
      stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
    };
    // Only the co-owner holds a roster row besides the creator.
    membership = {
      isMember: jest.fn((userId: string, subprofileId: string) =>
        Promise.resolve(
          subprofileId === PERSONA_ID &&
            (userId === CREATOR_ID || userId === CO_OWNER_ID),
        ),
      ),
    };
    service = new SubprofileFollowersService(
      followers as never,
      subprofiles as never,
      {} as never,
      {} as never,
      blockFilter as unknown as BlockFilterService,
      eventEmitter as unknown as EventEmitter2,
      contentModeration as unknown as ContentModerationService,
      membership as unknown as SubprofileMembershipService,
    );
    jest
      .spyOn(service, 'loadFollowerCountsFor')
      .mockResolvedValue(new Map([[PERSONA_ID, 1]]));
  });

  it('refuses the creator with the own-persona error', async () => {
    await expect(service.follow(CREATOR_ID, PERSONA_ID)).rejects.toThrow(
      new BadRequestException('You cannot follow your own persona'),
    );
    expect(transactionManager.insert).not.toHaveBeenCalled();
  });

  it('refuses a co-owner with the same error the creator gets', async () => {
    await expect(service.follow(CO_OWNER_ID, PERSONA_ID)).rejects.toThrow(
      new BadRequestException('You cannot follow your own persona'),
    );
    expect(membership.isMember).toHaveBeenCalledWith(CO_OWNER_ID, PERSONA_ID);
    expect(transactionManager.insert).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('lets a member who owns no seat on the persona follow it', async () => {
    const result = await service.follow(VISITOR_ID, PERSONA_ID);

    expect(result).toEqual({ followerCount: 1, viewerFollowing: true });
    expect(transactionManager.findOne).toHaveBeenCalledWith(Subprofile, {
      where: { id: PERSONA_ID },
      lock: { mode: 'pessimistic_read' },
    });
    expect(transactionManager.insert).toHaveBeenCalledWith(SubprofileFollower, {
      subprofileId: PERSONA_ID,
      followerId: VISITOR_ID,
    });
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      SUBPROFILE_FOLLOWED,
      expect.objectContaining({ subprofileId: PERSONA_ID }),
    );
  });

  // Task 3 review Minor 1: a linked-to-unlinked switch that commits between
  // the resolve and the insert has deleted every follower, so the locked
  // re-read sees the new link state and refuses the insert.
  it('refuses the insert when the persona switched link state meanwhile', async () => {
    transactionManager.findOne.mockResolvedValue(
      makePersona({
        linkVisibility: SubprofileLinkVisibility.Unlinked,
        status: SubprofileStatus.Draft,
      }),
    );

    await expect(service.follow(VISITOR_ID, PERSONA_ID)).rejects.toThrow(
      new NotFoundException('Subprofile not found'),
    );
    expect(transactionManager.insert).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('treats a lost insert race for the same pair as idempotent success, with no event', async () => {
    transactionManager.insert.mockRejectedValue(
      Object.assign(new Error('duplicate key'), { code: '23505' }),
    );

    await expect(service.follow(VISITOR_ID, PERSONA_ID)).resolves.toEqual({
      followerCount: 1,
      viewerFollowing: true,
    });
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('reads the takedown under the persona uuid and 404s a taken-down persona', async () => {
    contentModeration.stateFor.mockImplementation(
      (subjectType: string, subjectId: string) =>
        Promise.resolve({
          hidden: subjectType === 'subprofile' && subjectId === PERSONA_ID,
          removed: false,
        }),
    );

    await expect(service.follow(VISITOR_ID, PERSONA_ID)).rejects.toThrow(
      NotFoundException,
    );
    expect(contentModeration.stateFor).toHaveBeenCalledWith(
      'subprofile',
      PERSONA_ID,
    );
    expect(transactionManager.insert).not.toHaveBeenCalled();
  });

  // The follow button names the reason from these codes; the message text
  // stays as it always was.
  it('sends the PERSONA_SELF_FOLLOW code when an owner follows their own persona', async () => {
    const error = await service.follow(CREATOR_ID, PERSONA_ID).then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).getResponse()).toEqual({
      code: 'PERSONA_SELF_FOLLOW',
      message: 'You cannot follow your own persona',
    });
  });

  it('sends the PERSONA_NOT_FOLLOWABLE code when the persona cannot be followed', async () => {
    subprofiles.findOne.mockResolvedValue(null);
    const error = await service.follow(VISITOR_ID, PERSONA_ID).then(
      () => null,
      (rejection: unknown) => rejection,
    );
    expect(error).toBeInstanceOf(NotFoundException);
    expect((error as NotFoundException).getResponse()).toEqual({
      code: 'PERSONA_NOT_FOLLOWABLE',
      message: 'Subprofile not found',
    });
  });

  it('ignores a slug-keyed row, which may belong to a persona of the same slug', async () => {
    contentModeration.stateFor.mockImplementation(
      (subjectType: string, subjectId: string) =>
        Promise.resolve({
          hidden: subjectType === 'subprofile' && subjectId === 'nightform',
          removed: false,
        }),
    );

    await expect(service.follow(VISITOR_ID, PERSONA_ID)).resolves.toEqual({
      followerCount: 1,
      viewerFollowing: true,
    });
  });

  // SEC-02: a block with the creator closes a linked persona alone.
  it('404s a linked persona across a block with its creator', async () => {
    blockFilter.isBlockedEitherWay.mockResolvedValue(true);

    await expect(service.follow(VISITOR_ID, PERSONA_ID)).rejects.toThrow(
      NotFoundException,
    );
    expect(transactionManager.insert).not.toHaveBeenCalled();
  });

  it('follows an unlinked persona the same whether or not the visitor and its creator are blocked', async () => {
    const unlinkedPersona = makePersona({
      linkVisibility: SubprofileLinkVisibility.Unlinked,
    });
    subprofiles.findOne.mockResolvedValue(unlinkedPersona);
    transactionManager.findOne.mockResolvedValue(unlinkedPersona);
    blockFilter.isBlockedEitherWay.mockResolvedValue(true);

    await expect(service.follow(VISITOR_ID, PERSONA_ID)).resolves.toEqual({
      followerCount: 1,
      viewerFollowing: true,
    });
    expect(blockFilter.isBlockedEitherWay).not.toHaveBeenCalled();
  });

  // SEC-33: the persona read only matches a persona whose creator is active.
  it('reads the persona only with an active creator', async () => {
    await service.follow(VISITOR_ID, PERSONA_ID);

    expect(subprofiles.findOne.mock.calls[0]?.[0].where).toMatchObject({
      id: PERSONA_ID,
      user: { status: 'active' },
    });
  });
});

describe('SubprofileFollowersService.listFollowers', () => {
  // The fluent query builder `listFollowers` builds, recording every `where`.
  interface FollowersQueryBuilderStub {
    where: jest.Mock;
    andWhere: jest.Mock;
    orderBy: jest.Mock;
    skip: jest.Mock;
    take: jest.Mock;
    getCount: jest.Mock;
    getMany: jest.Mock;
  }

  let queryBuilder: FollowersQueryBuilderStub;
  let blockFilter: { excludeBlocked: jest.Mock };
  let service: SubprofileFollowersService;

  beforeEach(() => {
    queryBuilder = {
      where: jest.fn(),
      andWhere: jest.fn(),
      orderBy: jest.fn(),
      skip: jest.fn(),
      take: jest.fn(),
      getCount: jest.fn().mockResolvedValue(0),
      getMany: jest.fn().mockResolvedValue([]),
    };
    for (const chained of [
      queryBuilder.where,
      queryBuilder.andWhere,
      queryBuilder.orderBy,
      queryBuilder.skip,
      queryBuilder.take,
    ]) {
      chained.mockReturnValue(queryBuilder);
    }
    blockFilter = { excludeBlocked: jest.fn() };
    service = new SubprofileFollowersService(
      { createQueryBuilder: jest.fn().mockReturnValue(queryBuilder) } as never,
      {} as never,
      { find: jest.fn().mockResolvedValue([]) } as never,
      {
        findOne: jest.fn().mockResolvedValue({ id: 'membership-1' }),
      } as never,
      blockFilter as unknown as BlockFilterService,
      {} as never,
      {} as never,
      {} as never,
    );
  });

  // SEC-21: the followers list drops paused, suspended, erasure-pending and
  // 24-hour-hidden members through the one shared people-list rule.
  it('filters followers through the shared people-list rule', async () => {
    await service.listFollowers(CREATOR_ID, PERSONA_ID);

    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      memberShownOnPeopleListSql('"sf"."follower_id"'),
    );
    expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
      queryBuilder,
      CREATOR_ID,
      '"sf"."follower_id"',
    );
  });

  // SEC-139: a follower who hid their profile from the owner, or is under a
  // member takedown, is never named on the owner's list.
  it('drops followers who hid from the viewer or are taken down', async () => {
    await service.listFollowers(CREATOR_ID, PERSONA_ID);

    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      memberNotHiddenFromViewerSql(
        '"sf"."follower_id"',
        ':followersListViewerId',
      ),
      { followersListViewerId: CREATOR_ID },
    );
    expect(queryBuilder.andWhere).toHaveBeenCalledWith(
      memberNotTakenDownSql('"sf"."follower_id"'),
    );
  });
});

// SEC-162: the public follower count holds the followers list's own gates, so
// comparing the two never tells a viewer that a hidden or blocking member
// follows the persona.
describe('SubprofileFollowersService.loadFollowerCountsFor', () => {
  interface FollowerCountQueryStub {
    select: jest.Mock;
    addSelect: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    groupBy: jest.Mock;
    getRawMany: jest.Mock;
  }

  let countQuery: FollowerCountQueryStub;
  let createQueryBuilder: jest.Mock;
  let blockFilter: { excludeBlocked: jest.Mock };
  let service: SubprofileFollowersService;

  beforeEach(() => {
    countQuery = {
      select: jest.fn(),
      addSelect: jest.fn(),
      where: jest.fn(),
      andWhere: jest.fn(),
      groupBy: jest.fn(),
      getRawMany: jest.fn().mockResolvedValue([
        { subprofileId: 'sp-1', count: '4' },
        { subprofileId: 'sp-2', count: '1' },
      ]),
    };
    for (const chained of [
      countQuery.select,
      countQuery.addSelect,
      countQuery.where,
      countQuery.andWhere,
      countQuery.groupBy,
    ]) {
      chained.mockReturnValue(countQuery);
    }
    createQueryBuilder = jest.fn().mockReturnValue(countQuery);
    blockFilter = { excludeBlocked: jest.fn() };
    service = new SubprofileFollowersService(
      { createQueryBuilder } as never,
      {} as never,
      {} as never,
      {} as never,
      blockFilter as unknown as BlockFilterService,
      {} as never,
      {} as never,
      {} as never,
    );
  });

  it('applies the followers list gates for the viewer in one batched query', async () => {
    const counts = await service.loadFollowerCountsFor(
      ['sp-1', 'sp-2'],
      VISITOR_ID,
    );

    expect(createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(countQuery.andWhere).toHaveBeenCalledWith(
      memberShownOnPeopleListSql('"follower"."follower_id"'),
    );
    expect(countQuery.andWhere).toHaveBeenCalledWith(
      memberNotHiddenFromViewerSql(
        '"follower"."follower_id"',
        ':followersListViewerId',
      ),
      { followersListViewerId: VISITOR_ID },
    );
    expect(countQuery.andWhere).toHaveBeenCalledWith(
      memberNotTakenDownSql('"follower"."follower_id"'),
    );
    expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
      countQuery,
      VISITOR_ID,
      '"follower"."follower_id"',
    );
    expect(counts).toEqual(
      new Map([
        ['sp-1', 4],
        ['sp-2', 1],
      ]),
    );
  });

  it('keeps the raw tally when no viewer is given', async () => {
    await service.loadFollowerCountsFor(['sp-1']);

    expect(countQuery.andWhere).not.toHaveBeenCalled();
    expect(blockFilter.excludeBlocked).not.toHaveBeenCalled();
  });
});
