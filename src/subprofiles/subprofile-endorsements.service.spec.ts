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
import { SubprofileEndorsement } from './entities/subprofile-endorsement.entity';
import { memberShownOnPeopleListSql } from './persona-creator-gates';
import { SubprofileEndorsementsService } from './subprofile-endorsements.service';
import {
  memberNotHiddenFromViewerSql,
  memberNotTakenDownSql,
} from './subprofile-owner-member-gates';
import { SubprofileMembershipService } from './subprofile-membership.service';
import { SUBPROFILE_ENDORSED } from './subprofile.events';

const PERSONA_ID = 'sp-1';
const CREATOR_ID = 'creator-1';
const CO_OWNER_ID = 'co-owner-1';
const VISITOR_ID = 'visitor-1';

// The endorsable persona `resolveEndorsablePersona` loads: published, open and
// live (`removedAt` null). Only the fields the endorse path reads.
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

describe('SubprofileEndorsementsService.endorse', () => {
  let service: SubprofileEndorsementsService;
  // The endorse write runs in `endorsements.manager.transaction`, after a
  // locked re-read of the persona; the transaction's endorsement repository is
  // this same mock, so the row assertions below read it directly.
  let transactionManager: { findOne: jest.Mock; getRepository: jest.Mock };
  let endorsements: {
    findOne: jest.Mock;
    insert: jest.Mock;
    update: jest.Mock;
    manager: { transaction: jest.Mock };
  };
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
      getRepository: jest.fn(),
    };
    endorsements = {
      findOne: jest.fn().mockResolvedValue(null),
      insert: jest.fn().mockResolvedValue(undefined),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      manager: {
        transaction: jest.fn(
          (work: (manager: typeof transactionManager) => Promise<unknown>) =>
            work(transactionManager),
        ),
      },
    };
    transactionManager.getRepository.mockImplementation((entity: unknown) =>
      entity === SubprofileEndorsement ? endorsements : undefined,
    );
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
    service = new SubprofileEndorsementsService(
      endorsements as never,
      subprofiles as never,
      {} as never,
      {} as never,
      blockFilter as unknown as BlockFilterService,
      eventEmitter as unknown as EventEmitter2,
      contentModeration as unknown as ContentModerationService,
      membership as unknown as SubprofileMembershipService,
    );
    jest
      .spyOn(service, 'loadEndorsementCountsFor')
      .mockResolvedValue(new Map([[PERSONA_ID, 1]]));
  });

  it('refuses the creator with the own-persona error', async () => {
    await expect(service.endorse(CREATOR_ID, PERSONA_ID)).rejects.toThrow(
      new BadRequestException('You cannot endorse your own persona'),
    );
    expect(endorsements.insert).not.toHaveBeenCalled();
  });

  it('refuses a co-owner with the same error the creator gets', async () => {
    await expect(
      service.endorse(CO_OWNER_ID, PERSONA_ID, 'Brilliant sets'),
    ).rejects.toThrow(
      new BadRequestException('You cannot endorse your own persona'),
    );
    expect(membership.isMember).toHaveBeenCalledWith(CO_OWNER_ID, PERSONA_ID);
    expect(endorsements.findOne).not.toHaveBeenCalled();
    expect(endorsements.insert).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('lets a member who owns no seat on the persona endorse it', async () => {
    const result = await service.endorse(VISITOR_ID, PERSONA_ID);

    expect(result).toEqual({ endorsementCount: 1, viewerEndorsed: true });
    expect(transactionManager.findOne).toHaveBeenCalledWith(Subprofile, {
      where: { id: PERSONA_ID },
      lock: { mode: 'pessimistic_read' },
    });
    expect(endorsements.insert).toHaveBeenCalledWith({
      subprofileId: PERSONA_ID,
      endorserId: VISITOR_ID,
      note: null,
    });
    expect(eventEmitter.emit).toHaveBeenCalledWith(
      SUBPROFILE_ENDORSED,
      expect.objectContaining({ subprofileId: PERSONA_ID }),
    );
  });

  // Task 3 review Minor 1: a linked-to-unlinked switch that commits between
  // the resolve and the write has deleted every endorsement, so the locked
  // re-read sees the new link state and refuses the write.
  it('refuses the write when the persona switched link state meanwhile', async () => {
    transactionManager.findOne.mockResolvedValue(
      makePersona({
        linkVisibility: SubprofileLinkVisibility.Unlinked,
        status: SubprofileStatus.Draft,
      }),
    );

    await expect(service.endorse(VISITOR_ID, PERSONA_ID)).rejects.toThrow(
      new NotFoundException('Subprofile not found'),
    );
    expect(endorsements.findOne).not.toHaveBeenCalled();
    expect(endorsements.insert).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('edits the note of an active endorsement without a new event', async () => {
    endorsements.findOne.mockResolvedValue({
      id: 'endorsement-1',
      withdrawnAt: null,
    });

    await service.endorse(VISITOR_ID, PERSONA_ID, '  Great sets  ');

    expect(endorsements.update).toHaveBeenCalledWith(
      { id: 'endorsement-1' },
      { note: 'Great sets' },
    );
    expect(endorsements.insert).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('treats a lost insert race for the same pair as idempotent success, with no event', async () => {
    endorsements.insert.mockRejectedValue(
      Object.assign(new Error('duplicate key'), { code: '23505' }),
    );

    await expect(service.endorse(VISITOR_ID, PERSONA_ID)).resolves.toEqual({
      endorsementCount: 1,
      viewerEndorsed: true,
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

    await expect(service.endorse(VISITOR_ID, PERSONA_ID)).rejects.toThrow(
      NotFoundException,
    );
    expect(contentModeration.stateFor).toHaveBeenCalledWith(
      'subprofile',
      PERSONA_ID,
    );
    expect(endorsements.insert).not.toHaveBeenCalled();
  });

  // SEC-02: a block with the creator closes a linked persona alone.
  it('404s a linked persona across a block with its creator', async () => {
    blockFilter.isBlockedEitherWay.mockResolvedValue(true);

    await expect(service.endorse(VISITOR_ID, PERSONA_ID)).rejects.toThrow(
      NotFoundException,
    );
    expect(endorsements.insert).not.toHaveBeenCalled();
  });

  it('endorses an unlinked persona the same whether or not the visitor and its creator are blocked', async () => {
    const unlinkedPersona = makePersona({
      linkVisibility: SubprofileLinkVisibility.Unlinked,
    });
    subprofiles.findOne.mockResolvedValue(unlinkedPersona);
    transactionManager.findOne.mockResolvedValue(unlinkedPersona);
    blockFilter.isBlockedEitherWay.mockResolvedValue(true);

    await expect(service.endorse(VISITOR_ID, PERSONA_ID)).resolves.toEqual({
      endorsementCount: 1,
      viewerEndorsed: true,
    });
    expect(blockFilter.isBlockedEitherWay).not.toHaveBeenCalled();
  });

  // SEC-33: the persona read only matches a persona whose creator is active.
  it('reads the persona only with an active creator', async () => {
    await service.endorse(VISITOR_ID, PERSONA_ID);

    expect(subprofiles.findOne.mock.calls[0]?.[0].where).toMatchObject({
      id: PERSONA_ID,
      user: { status: 'active' },
    });
  });
});

// SEC-21: the public endorsers list names an endorser only while their
// account is active and they are not hidden for 24 hours.
describe('SubprofileEndorsementsService.listEndorsers', () => {
  interface EndorsersQueryStub {
    where: jest.Mock;
    andWhere: jest.Mock;
    orderBy: jest.Mock;
    skip: jest.Mock;
    take: jest.Mock;
    getCount: jest.Mock;
    getMany: jest.Mock;
  }

  it('leaves out endorsers who are not active or are hidden for 24 hours, from the count too', async () => {
    const queryStub = {} as EndorsersQueryStub;
    for (const method of [
      'where',
      'andWhere',
      'orderBy',
      'skip',
      'take',
    ] as const) {
      queryStub[method] = jest.fn().mockReturnValue(queryStub);
    }
    queryStub.getCount = jest.fn().mockResolvedValue(0);
    queryStub.getMany = jest.fn().mockResolvedValue([]);
    const service = new SubprofileEndorsementsService(
      { createQueryBuilder: jest.fn().mockReturnValue(queryStub) } as never,
      {} as never,
      { find: jest.fn().mockResolvedValue([]) } as never,
      // The viewer co-owns the persona, so the public gate is skipped.
      { findOne: jest.fn().mockResolvedValue({ id: 'member-row' }) } as never,
      { excludeBlocked: jest.fn() } as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await service.listEndorsers(CREATOR_ID, PERSONA_ID);

    const clauses = queryStub.andWhere.mock.calls.map(([clause]) =>
      String(clause),
    );
    expect(clauses.join('\n')).toContain(
      `"people_list_user"."id" = "se"."endorser_id"`,
    );
    expect(clauses.join('\n')).toContain(
      `"people_list_user"."status" = 'active'`,
    );
    expect(clauses.join('\n')).toContain(
      `"people_list_profile"."hidden_until" > now()`,
    );
    // SEC-139: an endorser who hid from the viewer or is taken down is left
    // out too.
    expect(queryStub.andWhere).toHaveBeenCalledWith(
      expect.stringContaining(
        '"member_gate_hidden_from"."owner_id" = "se"."endorser_id"',
      ),
      { endorsersListViewerId: CREATOR_ID },
    );
    expect(clauses.join('\n')).toContain(
      `"member_gate_takedown"."subject_type" = 'member'`,
    );
  });
});

// SEC-162: the public endorsement count holds the endorsers list's own gates,
// so comparing the two never tells a viewer that a hidden or blocking member
// endorses the persona.
describe('SubprofileEndorsementsService.loadEndorsementCountsFor', () => {
  interface EndorsementCountQueryStub {
    select: jest.Mock;
    addSelect: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    groupBy: jest.Mock;
    getRawMany: jest.Mock;
  }

  let countQuery: EndorsementCountQueryStub;
  let createQueryBuilder: jest.Mock;
  let blockFilter: { excludeBlocked: jest.Mock };
  let service: SubprofileEndorsementsService;

  beforeEach(() => {
    countQuery = {
      select: jest.fn(),
      addSelect: jest.fn(),
      where: jest.fn(),
      andWhere: jest.fn(),
      groupBy: jest.fn(),
      getRawMany: jest.fn().mockResolvedValue([
        { subprofileId: 'sp-1', count: '3' },
        { subprofileId: 'sp-2', count: '2' },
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
    service = new SubprofileEndorsementsService(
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

  it('applies the endorsers list gates for the viewer in one batched query', async () => {
    const counts = await service.loadEndorsementCountsFor(
      ['sp-1', 'sp-2'],
      VISITOR_ID,
    );

    expect(createQueryBuilder).toHaveBeenCalledTimes(1);
    expect(countQuery.andWhere).toHaveBeenCalledWith(
      'endorsement.withdrawnAt IS NULL',
    );
    expect(countQuery.andWhere).toHaveBeenCalledWith(
      memberShownOnPeopleListSql('"endorsement"."endorser_id"'),
    );
    expect(countQuery.andWhere).toHaveBeenCalledWith(
      memberNotHiddenFromViewerSql(
        '"endorsement"."endorser_id"',
        ':endorsersListViewerId',
      ),
      { endorsersListViewerId: VISITOR_ID },
    );
    expect(countQuery.andWhere).toHaveBeenCalledWith(
      memberNotTakenDownSql('"endorsement"."endorser_id"'),
    );
    expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
      countQuery,
      VISITOR_ID,
      '"endorsement"."endorser_id"',
    );
    expect(counts).toEqual(
      new Map([
        ['sp-1', 3],
        ['sp-2', 2],
      ]),
    );
  });

  it('keeps the raw active tally when no viewer is given', async () => {
    await service.loadEndorsementCountsFor(['sp-1']);

    expect(countQuery.andWhere).toHaveBeenCalledTimes(1);
    expect(countQuery.andWhere).toHaveBeenCalledWith(
      'endorsement.withdrawnAt IS NULL',
    );
    expect(blockFilter.excludeBlocked).not.toHaveBeenCalled();
  });
});
