import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import { CommunityMembershipService } from '../communities/community-membership.service';
import { AccessTier } from '../communities/entities/community.entity';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { NotificationType } from '../notifications/entities/notification.entity';
import { NotificationsService } from '../notifications/notifications.service';
import { PartnersService } from '../partners/partners.service';
import { BlockFilterService } from '../social/block-filter.service';
import { Profile } from '../users/entities/profile.entity';
import { User, UserStatus } from '../users/entities/user.entity';
import {
  VolunteerOpportunityTeam,
  VolunteerTeamStatus,
} from './entities/volunteer-opportunity-team.entity';
import {
  OpportunityCause,
  OpportunityCommitLevel,
  OpportunityStatus,
  VolunteerOpportunity,
} from './entities/volunteer-opportunity.entity';
import {
  SignupStatus,
  VolunteerSignup,
} from './entities/volunteer-signup.entity';
import {
  COMMUNITY_OPPORTUNITIES_LIMIT,
  OPPORTUNITY_CLOSED_CODE,
  OPPORTUNITY_FULL_CODE,
  TEAM_FULL_CODE,
  TEAM_INVITE_NOT_FOUND_CODE,
  VolunteeringService,
} from './volunteering.service';

// A chainable query-builder stub whose terminal methods resolve to empty
// results by default (mirrors `companies.service.spec.ts`'s `qbStub`).
const qbStub = () => {
  const qb: Record<string, jest.Mock> = {};
  for (const m of [
    'select',
    'addSelect',
    'innerJoin',
    'where',
    'andWhere',
    'groupBy',
    'addGroupBy',
    'orderBy',
    'addOrderBy',
    'skip',
    'take',
    'from',
    'setParameters',
    'update',
    'set',
    'execute',
    'limit',
    'insert',
    'into',
    'values',
    'orIgnore',
    'returning',
  ]) {
    qb[m] = jest.fn().mockReturnValue(qb);
  }
  qb.getRawMany = jest.fn().mockResolvedValue([]);
  qb.getMany = jest.fn().mockResolvedValue([]);
  qb.getManyAndCount = jest.fn().mockResolvedValue([[], 0]);
  qb.getCount = jest.fn().mockResolvedValue(0);
  qb.getExists = jest.fn().mockResolvedValue(false);
  qb.execute = jest.fn().mockResolvedValue({ affected: 0 });
  // The cause facet wraps its base builder as a subquery
  // (`countOpportunityCauseFacets`), reading its SQL and bound parameters.
  qb.getQuery = jest.fn().mockReturnValue('SELECT 1');
  qb.getParameters = jest.fn().mockReturnValue({});
  return qb;
};

describe('VolunteeringService', () => {
  let service: VolunteeringService;
  let opportunities: {
    findOne: jest.Mock;
    exists: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    find: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let team: {
    find: jest.Mock;
    findOne: jest.Mock;
    exists: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let signups: {
    count: jest.Mock;
    exists: jest.Mock;
    find: jest.Mock;
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    delete: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let profiles: {
    findOne: jest.Mock;
    find: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let partnersService: { ownedIdBySlug: jest.Mock; refsByIds: jest.Mock };
  let communityMembership: {
    assertOwnerOrModBySlug: jest.Mock;
    isSubcommunity: jest.Mock;
    refsByIds: jest.Mock;
    ownerOrModCommunityIdsForUser: jest.Mock;
    isStaffOfStandingCommunity: jest.Mock;
    tierRefsByIds: jest.Mock;
    isMember: jest.Mock;
  };
  let notificationsService: { create: jest.Mock };
  let contentModerationService: { stateFor: jest.Mock };
  let blockFilter: { blockedUserIds: jest.Mock; excludeBlocked: jest.Mock };
  let managerFindOne: jest.Mock;

  const baseDto = {
    org: 'Queer Youth Collective',
    role: 'Mentor',
    causes: [OpportunityCause.Youth],
    commit: OpportunityCommitLevel.Low,
    time: '2 hrs / week',
    location: 'Lisbon',
    desc: 'Mentor queer youth.',
    spotsTotal: 3,
    applyRole: 'Volunteer Coordinator',
  };

  beforeEach(async () => {
    opportunities = {
      findOne: jest.fn(),
      exists: jest.fn().mockResolvedValue(false),
      create: jest.fn((v: object) => v),
      // Synthesizes generated columns so a mapper reading them off a
      // `save()` result never sees `undefined` (the A4 lesson, mirrored from
      // `companies.service.spec.ts`/`jobs.service.spec.ts`).
      save: jest.fn((o: unknown) =>
        Promise.resolve({
          id: 'opp-1',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          updatedAt: new Date('2026-01-01T00:00:00.000Z'),
          ...(o as object),
        }),
      ),
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    team = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      exists: jest.fn().mockResolvedValue(false),
      create: jest.fn((v: object) => v),
      save: jest.fn((v: unknown) => Promise.resolve(v)),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    signups = {
      count: jest.fn().mockResolvedValue(0),
      exists: jest.fn().mockResolvedValue(false),
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((v: object) => v),
      save: jest.fn((v: unknown) =>
        Promise.resolve({
          id: 'signup-1',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
          ...(v as object),
        }),
      ),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    profiles = {
      findOne: jest.fn().mockResolvedValue(null),
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    // Default: a partnerSlug names no partner (404), and no opportunity
    // carries a partner link, so every test that sends no partnerSlug never
    // reaches Partners. The partner-link tests override these per case.
    partnersService = {
      ownedIdBySlug: jest
        .fn()
        .mockRejectedValue(new NotFoundException('Partner not found')),
      refsByIds: jest.fn().mockResolvedValue(new Map()),
    };
    // Default: the poster owns or moderates any community slug they send and
    // no community link exists yet. The community-link tests override these
    // per case.
    communityMembership = {
      assertOwnerOrModBySlug: jest.fn().mockResolvedValue('community-1'),
      // Default: a top-level community. The space case overrides it.
      isSubcommunity: jest.fn().mockResolvedValue(false),
      refsByIds: jest.fn().mockResolvedValue(new Map()),
      // Default: the viewer holds standing nowhere, so `listMine` stays
      // poster-scoped and the applicant guards fall through to the poster
      // check. The community-tier tests override these per case.
      ownerOrModCommunityIdsForUser: jest.fn().mockResolvedValue([]),
      isStaffOfStandingCommunity: jest.fn().mockResolvedValue(false),
      // Default: no attributed community resolves a tier ref, so the private
      // attribution gate passes and the existing tests run unchanged. The
      // private-attribution cases override both per test.
      tierRefsByIds: jest.fn().mockResolvedValue(new Map()),
      isMember: jest.fn().mockResolvedValue(false),
    };
    notificationsService = { create: jest.fn().mockResolvedValue(null) };
    // Default: every subject resolves visible (no takedown row), so the
    // existing tests exercise the un-moderated path unchanged. The
    // hidden/removed cases below override this per test.
    contentModerationService = {
      stateFor: jest.fn().mockResolvedValue({ hidden: false, removed: false }),
    };
    // Default: the viewer is in no block with anyone, so every existing test
    // names the same members it always did. The ENG-474 cases override it.
    blockFilter = {
      blockedUserIds: jest.fn().mockResolvedValue(new Set()),
      excludeBlocked: jest.fn((queryBuilder: unknown) => queryBuilder),
    };
    managerFindOne = jest.fn();

    // `manager.getRepository(Entity)` routes to the same mocks the outer
    // `@InjectRepository` tokens use, so assertions work whether the code
    // path runs inside the transaction or not — mirrors
    // `companies.service.spec.ts`. `manager.findOne` backs `signup()`'s
    // row-locked read, mirroring `rsvp.service.spec.ts`.
    const manager = {
      getRepository: jest.fn((entity: unknown) => {
        if (entity === VolunteerOpportunity) return opportunities;
        if (entity === VolunteerOpportunityTeam) return team;
        if (entity === VolunteerSignup) return signups;
        if (entity === Profile) return profiles;
        throw new Error(
          `unexpected entity in getRepository: ${String(entity)}`,
        );
      }),
      findOne: managerFindOne,
    };
    const dataSource = {
      transaction: jest.fn(
        async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager),
      ),
      // The outer builder of the board's cause facet.
      createQueryBuilder: jest.fn(() => qbStub()),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VolunteeringService,
        {
          provide: getRepositoryToken(VolunteerOpportunity),
          useValue: opportunities,
        },
        {
          provide: getRepositoryToken(VolunteerOpportunityTeam),
          useValue: team,
        },
        { provide: getRepositoryToken(VolunteerSignup), useValue: signups },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: DataSource, useValue: dataSource },
        { provide: PartnersService, useValue: partnersService },
        {
          provide: CommunityMembershipService,
          useValue: communityMembership,
        },
        { provide: NotificationsService, useValue: notificationsService },
        // `confirmCompletion` emits `VOLUNTEER_SESSION_COMPLETED` on the
        // global bus; `EventEmitterModule.forRoot()` is not in this testing
        // module, so the token has to be provided explicitly.
        { provide: EventEmitter2, useValue: { emit: jest.fn() } },
        {
          provide: ContentModerationService,
          useValue: contentModerationService,
        },
        { provide: BlockFilterService, useValue: blockFilter },
      ],
    }).compile();
    service = module.get(VolunteeringService);
  });

  describe('create', () => {
    it('stores partnerId: null when partnerSlug is empty', async () => {
      const res = await service.create('poster-1', {
        ...baseDto,
        partnerSlug: '',
      });

      expect(partnersService.ownedIdBySlug).not.toHaveBeenCalled();
      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({ partnerId: null, posterId: 'poster-1' }),
      );
      expect(res.partner).toBeNull();
      expect(res.canReviewApplicants).toBe(true);
      expect(res.canEditOpportunity).toBe(true);
    });

    it('links a partner the poster maintains via PartnersService.ownedIdBySlug', async () => {
      partnersService.ownedIdBySlug.mockResolvedValue('partner-1');

      await service.create('poster-1', {
        ...baseDto,
        partnerSlug: 'ilga-portugal',
      });

      expect(partnersService.ownedIdBySlug).toHaveBeenCalledWith(
        'ilga-portugal',
        'poster-1',
      );
      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({ partnerId: 'partner-1' }),
      );
    });

    it('rejects a partner the poster does not maintain', async () => {
      partnersService.ownedIdBySlug.mockRejectedValue(
        new ForbiddenException('You can only link a partner you maintain'),
      );

      await expect(
        service.create('poster-1', {
          ...baseDto,
          partnerSlug: 'ilga-portugal',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(opportunities.save).not.toHaveBeenCalled();
    });

    it('rejects a request naming both a partner and a community (400)', async () => {
      await expect(
        service.create('poster-1', {
          ...baseDto,
          partnerSlug: 'ilga-portugal',
          communitySlug: 'queer-devs',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(partnersService.ownedIdBySlug).not.toHaveBeenCalled();
      expect(communityMembership.assertOwnerOrModBySlug).not.toHaveBeenCalled();
      expect(opportunities.save).not.toHaveBeenCalled();
    });

    describe('team invites (SEC-112)', () => {
      let teamInsert: ReturnType<typeof qbStub>;

      beforeEach(() => {
        const slugQuery = qbStub();
        slugQuery.getMany = jest.fn().mockResolvedValue([
          { slug: 'jo', userId: 'teammate-1' },
          { slug: 'sam', userId: 'teammate-2' },
          { slug: 'poster-slug', userId: 'poster-1' }, // the poster, dropped
        ]);
        profiles.createQueryBuilder.mockReturnValue(slugQuery);
        teamInsert = qbStub();
        teamInsert.execute = jest.fn().mockResolvedValue({
          raw: [{ user_id: 'teammate-1' }, { user_id: 'teammate-2' }],
        });
        team.createQueryBuilder.mockReturnValue(teamInsert);
      });

      it('writes a pending invite for each named member, dropping the poster, and seats nobody', async () => {
        await service.create('poster-1', {
          ...baseDto,
          team: ['jo', 'sam', 'poster-slug'],
        });

        expect(teamInsert.values).toHaveBeenCalledWith([
          {
            opportunityId: 'opp-1',
            userId: 'teammate-1',
            status: VolunteerTeamStatus.Invited,
          },
          {
            opportunityId: 'opp-1',
            userId: 'teammate-2',
            status: VolunteerTeamStatus.Invited,
          },
        ]);
        expect(teamInsert.orIgnore).toHaveBeenCalled();
        expect(team.save).not.toHaveBeenCalled();
      });

      it('notifies each new invitee with the poster as the actor', async () => {
        await service.create('poster-1', { ...baseDto, team: ['jo', 'sam'] });

        expect(notificationsService.create).toHaveBeenCalledWith(
          'teammate-1',
          NotificationType.VolunteerTeamInvite,
          expect.objectContaining({ opportunitySlug: expect.any(String) }),
          'poster-1',
        );
        expect(notificationsService.create).toHaveBeenCalledTimes(2);
      });

      it('skips a member in a block with the poster exactly like an unknown slug: no row, no notification, no error', async () => {
        blockFilter.blockedUserIds.mockResolvedValue(new Set(['teammate-2']));
        teamInsert.execute = jest
          .fn()
          .mockResolvedValue({ raw: [{ user_id: 'teammate-1' }] });

        const detail = await service.create('poster-1', {
          ...baseDto,
          team: ['jo', 'sam', 'nobody-by-this-slug'],
        });

        expect(blockFilter.blockedUserIds).toHaveBeenCalledWith('poster-1', [
          'teammate-1',
          'teammate-2',
        ]);
        expect(teamInsert.values).toHaveBeenCalledWith([
          expect.objectContaining({ userId: 'teammate-1' }),
        ]);
        expect(notificationsService.create).toHaveBeenCalledTimes(1);
        expect(detail.team).toEqual([]);
      });

      it('writes nothing when every slug is unknown, inactive or blocked', async () => {
        blockFilter.blockedUserIds.mockResolvedValue(
          new Set(['teammate-1', 'teammate-2']),
        );

        await service.create('poster-1', { ...baseDto, team: ['jo', 'sam'] });

        expect(teamInsert.insert).not.toHaveBeenCalled();
        expect(notificationsService.create).not.toHaveBeenCalled();
      });

      it('on update invites only members with no team row yet, so a decliner is never asked again', async () => {
        opportunities.findOne.mockResolvedValue({
          id: 'opp-1',
          slug: 'mentor-qyc',
          posterId: 'poster-1',
          role: 'Mentor',
          status: OpportunityStatus.Open,
          detail: {},
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        });
        team.find.mockResolvedValue([
          { userId: 'teammate-1', status: VolunteerTeamStatus.Declined },
        ]);
        teamInsert.execute = jest
          .fn()
          .mockResolvedValue({ raw: [{ user_id: 'teammate-2' }] });

        await service.update('mentor-qyc', 'poster-1', { team: ['jo', 'sam'] });

        expect(teamInsert.values).toHaveBeenCalledWith([
          expect.objectContaining({ userId: 'teammate-2' }),
        ]);
        expect(notificationsService.create).toHaveBeenCalledTimes(1);
        expect(notificationsService.create).toHaveBeenCalledWith(
          'teammate-2',
          NotificationType.VolunteerTeamInvite,
          expect.any(Object),
          'poster-1',
        );
      });

      it('refuses an update whose new invites would pass 100 members, with TEAM_FULL', async () => {
        opportunities.findOne.mockResolvedValue({
          id: 'opp-1',
          slug: 'mentor-qyc',
          posterId: 'poster-1',
          detail: {},
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        });
        team.find.mockResolvedValue(
          Array.from({ length: 99 }, (_unused, index) => ({
            userId: `seated-${index}`,
            status: VolunteerTeamStatus.Invited,
          })),
        );

        await expect(
          service.update('mentor-qyc', 'poster-1', { team: ['jo', 'sam'] }),
        ).rejects.toMatchObject({
          response: expect.objectContaining({ code: TEAM_FULL_CODE }),
        });
        expect(teamInsert.insert).not.toHaveBeenCalled();
      });

      it('leaves the team alone on an update that sends no team', async () => {
        opportunities.findOne.mockResolvedValue({
          id: 'opp-1',
          slug: 'mentor-qyc',
          posterId: 'poster-1',
          detail: {},
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        });

        await service.update('mentor-qyc', 'poster-1', { role: 'Lead' });

        expect(teamInsert.insert).not.toHaveBeenCalled();
        expect(notificationsService.create).not.toHaveBeenCalled();
      });
    });

    it('resolves a communitySlug to community_id via CommunityMembershipService.assertOwnerOrModBySlug', async () => {
      await service.create('poster-1', {
        ...baseDto,
        communitySlug: 'queer-devs',
      });

      expect(communityMembership.assertOwnerOrModBySlug).toHaveBeenCalledWith(
        'queer-devs',
        'poster-1',
      );
      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({ communityId: 'community-1' }),
      );
    });

    it('refuses a communitySlug that names a space (volunteering is out of v1 for spaces)', async () => {
      communityMembership.isSubcommunity.mockResolvedValue(true);

      await expect(
        service.create('poster-1', {
          ...baseDto,
          communitySlug: 'queer-devs-parents',
        }),
      ).rejects.toMatchObject({
        response: { code: 'SUBCOMMUNITY_FEATURE_UNAVAILABLE' },
      });
      expect(opportunities.save).not.toHaveBeenCalled();
    });

    it('rejects a communitySlug the poster only has plain membership in', async () => {
      communityMembership.assertOwnerOrModBySlug.mockRejectedValue(
        new ForbiddenException(
          'Only the community owner or a moderator can do that',
        ),
      );

      await expect(
        service.create('poster-1', {
          ...baseDto,
          communitySlug: 'queer-devs',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('causes', () => {
    it("deduplicates causes on create, keeping the poster's order", async () => {
      await service.create('poster-1', {
        ...baseDto,
        causes: [
          OpportunityCause.Youth,
          OpportunityCause.MentalHealth,
          OpportunityCause.Youth,
        ],
      });

      // First occurrence wins, so `causes[0]` stays the cause the poster led
      // with (the one the card tints from). `@ArrayMaxSize` counts what was
      // SENT, so without the dedupe this row would print "Youth" twice.
      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({
          causes: [OpportunityCause.Youth, OpportunityCause.MentalHealth],
        }),
      );
    });

    it('filters the list by array overlap, so a chip finds a cause in any position', async () => {
      const qb = qbStub();
      opportunities.createQueryBuilder.mockReturnValue(qb);

      await service.list({ cause: OpportunityCause.MentalHealth });

      // `&&`, never `=`: an opportunity listing Mental health SECOND must
      // still come back under the Mental health chip.
      expect(qb.andWhere).toHaveBeenCalledWith(
        'o.causes && ARRAY[:cause]::volunteer_opportunities_cause_enum[]',
        { cause: OpportunityCause.MentalHealth },
      );
    });
  });

  describe('getBySlug / spotsPct', () => {
    it('404s an unknown slug', async () => {
      opportunities.findOne.mockResolvedValue(null);
      await expect(service.getBySlug('nope', 'u1')).rejects.toThrow(
        'Opportunity not found',
      );
    });

    it('derives spotsFilled/spotsPct from the signup count', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'mentor-qyc',
        org: 'Queer Youth Collective',
        partnerId: null,
        role: 'Mentor',
        causes: [OpportunityCause.Youth],
        commit: OpportunityCommitLevel.Low,
        time: '2 hrs / week',
        location: 'Lisbon',
        skills: [],
        desc: 'Mentor queer youth.',
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
        spotsTotal: 4,
        applyRole: 'Volunteer Coordinator',
        posterId: 'poster-1',
        status: OpportunityStatus.Open,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      signups.count.mockResolvedValue(3);

      const detail = await service.getBySlug('mentor-qyc', 'viewer-1');

      expect(detail.spotsFilled).toBe(3);
      expect(detail.spotsPct).toBe(75); // round(3/4 * 100)
      expect(detail.canReviewApplicants).toBe(false);
      expect(detail.canEditOpportunity).toBe(false);
    });

    it('404s a hidden opportunity for an ordinary viewer (moderator takedown withheld exactly like an unknown slug)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'mentor-qyc',
        org: 'Queer Youth Collective',
        partnerId: null,
        role: 'Mentor',
        causes: [OpportunityCause.Youth],
        commit: OpportunityCommitLevel.Low,
        time: '2 hrs / week',
        location: 'Lisbon',
        skills: [],
        desc: 'Mentor queer youth.',
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
        spotsTotal: 4,
        applyRole: 'Volunteer Coordinator',
        posterId: 'poster-1',
        status: OpportunityStatus.Open,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      contentModerationService.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      await expect(service.getBySlug('mentor-qyc', 'viewer-1')).rejects.toThrow(
        'Opportunity not found',
      );
      expect(contentModerationService.stateFor).toHaveBeenCalledWith(
        'volunteering',
        'mentor-qyc',
      );
    });

    it('still shows a hidden opportunity to its own poster', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'mentor-qyc',
        org: 'Queer Youth Collective',
        partnerId: null,
        role: 'Mentor',
        causes: [OpportunityCause.Youth],
        commit: OpportunityCommitLevel.Low,
        time: '2 hrs / week',
        location: 'Lisbon',
        skills: [],
        desc: 'Mentor queer youth.',
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
        spotsTotal: 4,
        applyRole: 'Volunteer Coordinator',
        posterId: 'poster-1',
        status: OpportunityStatus.Open,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      contentModerationService.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      const detail = await service.getBySlug('mentor-qyc', 'poster-1');
      expect(detail.slug).toBe('mentor-qyc');
    });

    it('still shows a removed opportunity to platform staff', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'mentor-qyc',
        org: 'Queer Youth Collective',
        partnerId: null,
        role: 'Mentor',
        causes: [OpportunityCause.Youth],
        commit: OpportunityCommitLevel.Low,
        time: '2 hrs / week',
        location: 'Lisbon',
        skills: [],
        desc: 'Mentor queer youth.',
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
        spotsTotal: 4,
        applyRole: 'Volunteer Coordinator',
        posterId: 'poster-1',
        status: OpportunityStatus.Open,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      contentModerationService.stateFor.mockResolvedValue({
        hidden: false,
        removed: true,
      });

      const detail = await service.getBySlug(
        'mentor-qyc',
        'moderator-1',
        'moderator',
      );
      expect(detail.slug).toBe('mentor-qyc');
    });

    it('guards divide-by-zero when spotsTotal is 0', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-2',
        slug: 'zero-spots',
        org: 'Org',
        partnerId: null,
        role: 'Role',
        causes: [OpportunityCause.Arts],
        commit: OpportunityCommitLevel.Medium,
        time: '1 hr',
        location: 'Porto',
        skills: [],
        desc: 'desc',
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
        spotsTotal: 0,
        applyRole: 'Coordinator',
        posterId: 'poster-1',
        status: OpportunityStatus.Open,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      signups.count.mockResolvedValue(0);

      const detail = await service.getBySlug('zero-spots', 'viewer-1');

      expect(detail.spotsPct).toBe(0);
    });
  });

  describe('getBySlug / who the detail names (ENG-474)', () => {
    const opportunityRow = () => ({
      id: 'opp-1',
      slug: 'mentor-qyc',
      org: 'Queer Youth Collective',
      partnerId: null,
      role: 'Mentor',
      causes: [OpportunityCause.Youth],
      commit: OpportunityCommitLevel.Low,
      time: '2 hrs / week',
      location: 'Lisbon',
      skills: [],
      desc: 'Mentor queer youth.',
      detail: {
        why: [],
        tasks: [],
        commitments: [],
        goodFor: [],
        teamIntro: null,
      },
      spotsTotal: 4,
      applyRole: 'Volunteer Coordinator',
      posterId: 'poster-1',
      status: OpportunityStatus.Open,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    const profileRow = (userId: string, slug: string) => ({
      userId,
      slug,
      firstName: slug,
      lastName: 'Member',
      pronouns: null,
      avatarUrl: null,
      photoVisible: true,
    });
    let activeProfilesQuery: ReturnType<typeof qbStub>;
    // Held as its own non-optional mock: indexing the stub's record types it
    // as possibly undefined.
    let activeProfilesGetMany: jest.Mock;

    beforeEach(() => {
      opportunities.findOne.mockResolvedValue(opportunityRow());
      team.find.mockResolvedValue([
        {
          opportunityId: 'opp-1',
          userId: 'teammate-1',
          status: VolunteerTeamStatus.Accepted,
        },
        {
          opportunityId: 'opp-1',
          userId: 'teammate-2',
          status: VolunteerTeamStatus.Accepted,
        },
      ]);
      activeProfilesQuery = qbStub();
      activeProfilesGetMany = jest
        .fn()
        .mockResolvedValue([
          profileRow('poster-1', 'poster'),
          profileRow('teammate-1', 'jo'),
          profileRow('teammate-2', 'sam'),
        ]);
      activeProfilesQuery.getMany = activeProfilesGetMany;
      profiles.createQueryBuilder.mockReturnValue(activeProfilesQuery);
    });

    it('names nobody to an anonymous reader and runs no member query at all', async () => {
      const detail = await service.getBySlug('mentor-qyc', null);

      expect(detail.team).toEqual([]);
      expect(detail.poster).toBeNull();
      expect(team.find).not.toHaveBeenCalled();
      expect(profiles.createQueryBuilder).not.toHaveBeenCalled();
      expect(blockFilter.blockedUserIds).not.toHaveBeenCalled();
    });

    it('tells an anonymous reader a team exists without naming anyone', async () => {
      const activeTeamQuery = qbStub();
      const getExists = jest.fn().mockResolvedValue(true);
      activeTeamQuery.getExists = getExists;
      team.createQueryBuilder.mockReturnValue(activeTeamQuery);

      const detail = await service.getBySlug('mentor-qyc', null);

      expect(detail.hasTeam).toBe(true);
      expect(detail.team).toEqual([]);
      expect(activeTeamQuery.where).toHaveBeenCalledWith(
        expect.stringContaining('"opportunity_id" = :opportunityId'),
        { opportunityId: 'opp-1' },
      );
      expect(getExists).toHaveBeenCalledTimes(1);
    });

    it('counts only active teammates toward an anonymous hasTeam, through the users join', async () => {
      // A suspended, deactivated or erasure-grace teammate fails the join,
      // so a team of only those answers false.
      const activeTeamQuery = qbStub();
      team.createQueryBuilder.mockReturnValue(activeTeamQuery);

      const detail = await service.getBySlug('mentor-qyc', null);

      expect(activeTeamQuery.innerJoin).toHaveBeenCalledWith(
        User,
        'team_user',
        expect.stringContaining('"team_user"."status" = :active'),
        { active: UserStatus.Active },
      );
      expect(detail.hasTeam).toBe(false);
      expect(team.exists).not.toHaveBeenCalled();
    });

    it('reports hasTeam false to an anonymous reader when the opportunity has no team', async () => {
      const detail = await service.getBySlug('mentor-qyc', null);

      expect(detail.hasTeam).toBe(false);
    });

    it('reports hasTeam false to a signed-in viewer when no teammate is active', async () => {
      // Only the poster comes back from the active-user join.
      activeProfilesGetMany.mockResolvedValue([
        profileRow('poster-1', 'poster'),
      ]);

      const detail = await service.getBySlug('mentor-qyc', 'viewer-1');

      expect(detail.team).toEqual([]);
      expect(detail.hasTeam).toBe(false);
    });

    it('reports hasTeam from the team rows to a signed-in viewer, even when every teammate is hidden', async () => {
      blockFilter.blockedUserIds.mockResolvedValue(
        new Set(['teammate-1', 'teammate-2']),
      );

      const detail = await service.getBySlug('mentor-qyc', 'viewer-1');

      expect(detail.team).toEqual([]);
      expect(detail.hasTeam).toBe(true);
      expect(team.exists).not.toHaveBeenCalled();
    });

    it('names the poster and every teammate to a signed-in viewer with no blocks', async () => {
      const detail = await service.getBySlug('mentor-qyc', 'viewer-1');

      expect(detail.poster?.slug).toBe('poster');
      expect(detail.team.map((member) => member.slug)).toEqual(['jo', 'sam']);
      expect(blockFilter.blockedUserIds).toHaveBeenCalledWith('viewer-1', [
        'poster-1',
        'teammate-1',
        'teammate-2',
      ]);
    });

    it('resolves members through the active-user join, so a suspended or deactivated teammate drops out', async () => {
      // The join is in the query, so an inactive account simply never comes
      // back from it: here `teammate-2` and the poster are not active.
      activeProfilesGetMany.mockResolvedValue([profileRow('teammate-1', 'jo')]);

      const detail = await service.getBySlug('mentor-qyc', 'viewer-1');

      expect(activeProfilesQuery.innerJoin).toHaveBeenCalledWith(
        'p.user',
        'u',
        'u.status = :active',
        { active: 'active' },
      );
      expect(detail.team.map((member) => member.slug)).toEqual(['jo']);
      expect(detail.poster).toBeNull();
    });

    it('drops a teammate in a block with the viewer, either direction', async () => {
      blockFilter.blockedUserIds.mockResolvedValue(new Set(['teammate-2']));

      const detail = await service.getBySlug('mentor-qyc', 'viewer-1');

      expect(detail.team.map((member) => member.slug)).toEqual(['jo']);
      expect(detail.poster?.slug).toBe('poster');
    });

    it('drops a poster in a block with the viewer', async () => {
      blockFilter.blockedUserIds.mockResolvedValue(new Set(['poster-1']));

      const detail = await service.getBySlug('mentor-qyc', 'viewer-1');

      expect(detail.poster).toBeNull();
      expect(detail.team.map((member) => member.slug)).toEqual(['jo', 'sam']);
    });

    it('still names the poster to themselves', async () => {
      const detail = await service.getBySlug('mentor-qyc', 'poster-1');

      // The viewer goes in as the actor. `BlockFilterService.blockedUserIds`
      // never reports its actor as blocked from itself, which is why the
      // poster survives the block rule on their own detail.
      expect(blockFilter.blockedUserIds).toHaveBeenCalledWith(
        'poster-1',
        expect.arrayContaining(['poster-1']),
      );
      expect(detail.poster?.slug).toBe('poster');
      expect(detail.canEditOpportunity).toBe(true);
    });

    describe('team consent (SEC-112)', () => {
      beforeEach(() => {
        team.find.mockResolvedValue([
          {
            opportunityId: 'opp-1',
            userId: 'teammate-1',
            status: VolunteerTeamStatus.Accepted,
          },
          {
            opportunityId: 'opp-1',
            userId: 'teammate-2',
            status: VolunteerTeamStatus.Invited,
          },
          {
            opportunityId: 'opp-1',
            userId: 'viewer-1',
            status: VolunteerTeamStatus.Declined,
          },
        ]);
      });

      it('names only accepted teammates publicly and keeps pending invitees out', async () => {
        const detail = await service.getBySlug('mentor-qyc', 'viewer-1');

        expect(detail.team.map((member) => member.slug)).toEqual(['jo']);
        expect(detail.pendingTeam).toEqual([]);
        expect(detail.myTeamStatus).toBeNull();
      });

      it('shows the poster their pending invitees in pendingTeam', async () => {
        const detail = await service.getBySlug('mentor-qyc', 'poster-1');

        expect(detail.team.map((member) => member.slug)).toEqual(['jo']);
        expect(detail.pendingTeam.map((member) => member.slug)).toEqual([
          'sam',
        ]);
      });

      it('counts only accepted rows toward the anonymous hasTeam', async () => {
        const activeTeamQuery = qbStub();
        team.createQueryBuilder.mockReturnValue(activeTeamQuery);

        await service.getBySlug('mentor-qyc', null);

        expect(activeTeamQuery.andWhere).toHaveBeenCalledWith(
          expect.stringContaining('"team_row"."status"'),
          { acceptedTeamStatus: VolunteerTeamStatus.Accepted },
        );
      });

      it('tells an invitee their invite is pending, and an accepted member they are on the team', async () => {
        const invitedDetail = await service.getBySlug(
          'mentor-qyc',
          'teammate-2',
        );
        expect(invitedDetail.myTeamStatus).toBe('invited');
        expect(invitedDetail.team.map((member) => member.slug)).toEqual(['jo']);

        const acceptedDetail = await service.getBySlug(
          'mentor-qyc',
          'teammate-1',
        );
        expect(acceptedDetail.myTeamStatus).toBe('accepted');
      });

      it('hides a pending invite from an invitee in a block with the poster', async () => {
        blockFilter.blockedUserIds.mockResolvedValue(new Set(['poster-1']));

        const detail = await service.getBySlug('mentor-qyc', 'teammate-2');

        expect(detail.myTeamStatus).toBeNull();
      });
    });
  });

  describe('update', () => {
    it('rejects a non-poster', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      await expect(
        service.update('x', 'intruder', { role: 'Hijacked' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('re-resolves partnerId when partnerSlug is patched (unlike handle/team, this IS a legitimate PATCH field)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        partnerId: null,
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
      });
      partnersService.ownedIdBySlug.mockResolvedValue('partner-2');

      await service.update('x', 'poster-1', { partnerSlug: 'a-partner' });

      expect(partnersService.ownedIdBySlug).toHaveBeenCalledWith(
        'a-partner',
        'poster-1',
      );
      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({ partnerId: 'partner-2' }),
      );
    });

    it('leaves the existing partner link untouched when partnerSlug is omitted', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        partnerId: 'partner-1',
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
      });

      await service.update('x', 'poster-1', { role: 'New role' });

      expect(partnersService.ownedIdBySlug).not.toHaveBeenCalled();
      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({ partnerId: 'partner-1' }),
      );
    });

    it('re-resolves communityId when communitySlug is patched, asserting owner/mod standing', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        communityId: null,
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
      });

      await service.update('x', 'poster-1', { communitySlug: 'queer-devs' });

      expect(communityMembership.assertOwnerOrModBySlug).toHaveBeenCalledWith(
        'queer-devs',
        'poster-1',
      );
      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({ communityId: 'community-1' }),
      );
    });

    it('still asserts owner/mod standing when the patch names a different community', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        communityId: 'community-1',
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
      });
      communityMembership.refsByIds.mockResolvedValue(
        new Map([
          [
            'community-1',
            {
              slug: 'old-community',
              name: 'Old',
              avatarImageUrl: null,
            },
          ],
        ]),
      );
      communityMembership.assertOwnerOrModBySlug.mockRejectedValue(
        new ForbiddenException(
          'Only the community owner or a moderator can do that',
        ),
      );

      await expect(
        service.update('x', 'poster-1', { communitySlug: 'queer-devs' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(communityMembership.assertOwnerOrModBySlug).toHaveBeenCalledWith(
        'queer-devs',
        'poster-1',
      );
      expect(opportunities.save).not.toHaveBeenCalled();
    });

    it('keeps an unchanged community link without the owner/mod check (the poster lost their mod role)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        partnerId: null,
        communityId: 'community-1',
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
      });
      communityMembership.refsByIds.mockResolvedValue(
        new Map([
          [
            'community-1',
            {
              slug: 'queer-devs',
              name: 'Queer Devs',
              avatarImageUrl: null,
            },
          ],
        ]),
      );
      communityMembership.assertOwnerOrModBySlug.mockRejectedValue(
        new ForbiddenException(
          'Only the community owner or a moderator can do that',
        ),
      );

      // The edit form re-sends the full state on every save.
      await service.update('x', 'poster-1', {
        role: 'New role',
        partnerSlug: '',
        communitySlug: 'queer-devs',
      });

      expect(communityMembership.assertOwnerOrModBySlug).not.toHaveBeenCalled();
      expect(communityMembership.isSubcommunity).not.toHaveBeenCalled();
      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({
          communityId: 'community-1',
          partnerId: null,
          role: 'New role',
        }),
      );
    });

    it('keeps an unchanged legacy partner link without the ownership check', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        partnerId: 'partner-legacy',
        communityId: null,
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
      });
      partnersService.refsByIds.mockResolvedValue(
        new Map([
          [
            'partner-legacy',
            { slug: 'legacy-org', name: 'Legacy', logo: 'LO' },
          ],
        ]),
      );
      partnersService.ownedIdBySlug.mockRejectedValue(
        new ForbiddenException('You can only link a partner you maintain'),
      );

      await service.update('x', 'poster-1', {
        role: 'New role',
        partnerSlug: 'legacy-org',
        communitySlug: '',
      });

      expect(partnersService.ownedIdBySlug).not.toHaveBeenCalled();
      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({
          partnerId: 'partner-legacy',
          communityId: null,
        }),
      );
    });

    it('runs the ownership check when a legacy partner link is swapped for another partner', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        partnerId: 'partner-legacy',
        communityId: null,
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
      });
      partnersService.refsByIds.mockResolvedValue(
        new Map([
          [
            'partner-legacy',
            { slug: 'legacy-org', name: 'Legacy', logo: 'LO' },
          ],
        ]),
      );
      partnersService.ownedIdBySlug.mockRejectedValue(
        new ForbiddenException('You can only link a partner you maintain'),
      );

      await expect(
        service.update('x', 'poster-1', { partnerSlug: 'other-org' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(partnersService.ownedIdBySlug).toHaveBeenCalledWith(
        'other-org',
        'poster-1',
      );
      expect(opportunities.save).not.toHaveBeenCalled();
    });

    it('rejects a patch naming both a partner and a community (400)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        partnerId: null,
        communityId: null,
      });

      await expect(
        service.update('x', 'poster-1', {
          partnerSlug: 'ilga-portugal',
          communitySlug: 'queer-devs',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(partnersService.ownedIdBySlug).not.toHaveBeenCalled();
      expect(communityMembership.assertOwnerOrModBySlug).not.toHaveBeenCalled();
      expect(opportunities.save).not.toHaveBeenCalled();
    });

    it('clears the community link when a partial patch links a partner', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        partnerId: null,
        communityId: 'community-1',
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
      });
      partnersService.ownedIdBySlug.mockResolvedValue('partner-1');

      await service.update('x', 'poster-1', { partnerSlug: 'ilga-portugal' });

      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({ partnerId: 'partner-1', communityId: null }),
      );
    });

    it('clears the partner link when a partial patch links a community', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        partnerId: 'partner-1',
        communityId: null,
        detail: {
          why: [],
          tasks: [],
          commitments: [],
          goodFor: [],
          teamIntro: null,
        },
      });

      await service.update('x', 'poster-1', { communitySlug: 'queer-devs' });

      expect(communityMembership.assertOwnerOrModBySlug).toHaveBeenCalledWith(
        'queer-devs',
        'poster-1',
      );
      expect(opportunities.save).toHaveBeenCalledWith(
        expect.objectContaining({
          partnerId: null,
          communityId: 'community-1',
        }),
      );
    });
  });

  describe('signup', () => {
    it('refuses a signup to a hidden opportunity, the same way getBySlug withholds its detail', async () => {
      managerFindOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        spotsTotal: 5,
      });
      contentModerationService.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      await expect(service.signup('x', 'user-1', {})).rejects.toThrow(
        'Opportunity not found',
      );
      expect(signups.save).not.toHaveBeenCalled();
    });

    it('maps a full opportunity (accepted-only count) to 409 Conflict', async () => {
      managerFindOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        spotsTotal: 2,
      });
      signups.count.mockResolvedValue(2); // 2 ACCEPTED signups already at capacity

      await expect(service.signup('x', 'user-1', {})).rejects.toMatchObject({
        response: expect.objectContaining({ code: OPPORTUNITY_FULL_CODE }),
      });
      expect(signups.save).not.toHaveBeenCalled();
    });

    it('answers an applicant in a block with the poster exactly like an unknown slug (SEC-113)', async () => {
      managerFindOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        spotsTotal: 5,
      });
      blockFilter.blockedUserIds.mockResolvedValue(new Set(['poster-1']));

      const blockedError = await service
        .signup('x', 'user-1', {})
        .catch((error: unknown) => error);
      managerFindOne.mockResolvedValue(null);
      const unknownError = await service
        .signup('nope', 'user-1', {})
        .catch((error: unknown) => error);

      expect(blockedError).toBeInstanceOf(NotFoundException);
      expect((blockedError as NotFoundException).getResponse()).toEqual(
        (unknownError as NotFoundException).getResponse(),
      );
      expect(blockFilter.blockedUserIds).toHaveBeenCalledWith('user-1', [
        'poster-1',
      ]);
      expect(signups.save).not.toHaveBeenCalled();
      expect(notificationsService.create).not.toHaveBeenCalled();
    });

    it('does not count pending applications toward capacity', async () => {
      managerFindOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        spotsTotal: 2,
      });
      // count() is scoped to accepted-only by the service, so a mock
      // returning 0 here simulates "2 pending, 0 accepted" — capacity check
      // passes even though 2 people have already applied.
      signups.count.mockResolvedValue(0);
      profiles.find.mockResolvedValue([
        {
          userId: 'user-1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      const res = await service.signup('x', 'user-1', {});
      expect(signups.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: 'accepted',
          }) as Partial<VolunteerSignup>,
        }),
      );
      expect(res.status).toBe('pending');
    });

    it('maps a duplicate (opportunity, user) signup — still pending — to 409 Conflict', async () => {
      managerFindOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        spotsTotal: 5,
      });
      signups.count.mockResolvedValue(1);
      signups.findOne.mockResolvedValue({
        id: 'signup-1',
        opportunityId: 'opp-1',
        userId: 'user-1',
        status: 'pending',
      });

      await expect(service.signup('x', 'user-1', {})).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(signups.save).not.toHaveBeenCalled();
    });

    it('creates a pending signup under capacity and resolves the member MemberRef', async () => {
      managerFindOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        spotsTotal: 5,
      });
      signups.count.mockResolvedValue(1);
      profiles.find.mockResolvedValue([
        {
          userId: 'user-1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      const res = await service.signup('x', 'user-1', { note: 'Excited!' });

      expect(res.member?.slug).toBe('jo');
      expect(res.note).toBe('Excited!');
      expect(res.status).toBe('pending');
      expect(signups.create).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'pending', note: 'Excited!' }),
      );
    });

    it('reapplying after a decline reactivates the same row instead of inserting a new one', async () => {
      managerFindOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        spotsTotal: 5,
      });
      signups.count.mockResolvedValue(0);
      signups.findOne.mockResolvedValue({
        id: 'signup-1',
        opportunityId: 'opp-1',
        userId: 'user-1',
        note: 'old note',
        status: 'declined',
        decidedAt: new Date('2026-01-01T00:00:00.000Z'),
      });
      profiles.find.mockResolvedValue([
        {
          userId: 'user-1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      const res = await service.signup('x', 'user-1', { note: 'new note' });

      expect(signups.create).not.toHaveBeenCalled();
      expect(signups.save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'signup-1',
          note: 'new note',
          status: 'pending',
          decidedAt: null,
        }),
      );
      expect(res.status).toBe('pending');
    });

    it('notifies the poster (best-effort) on a new pending application', async () => {
      managerFindOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        spotsTotal: 5,
      });
      signups.count.mockResolvedValue(0);
      profiles.find.mockResolvedValue([
        {
          userId: 'user-1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      await service.signup('x', 'user-1', {});

      expect(notificationsService.create).toHaveBeenCalledWith(
        'poster-1',
        NotificationType.VolunteerApplicationReceived,
        expect.objectContaining({ opportunitySlug: 'x' }),
        'user-1',
      );
    });

    it('still returns the created signup when the notification write fails', async () => {
      managerFindOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        spotsTotal: 5,
      });
      signups.count.mockResolvedValue(0);
      profiles.find.mockResolvedValue([
        {
          userId: 'user-1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);
      notificationsService.create.mockRejectedValue(new Error('down'));

      await expect(service.signup('x', 'user-1', {})).resolves.toEqual(
        expect.objectContaining({ status: 'pending' }),
      );
    });
  });

  describe('withdraw', () => {
    it('deletes the viewer signup for the resolved opportunity', async () => {
      opportunities.findOne.mockResolvedValue({ id: 'opp-1', slug: 'x' });

      await service.withdraw('x', 'user-1');

      expect(signups.delete).toHaveBeenCalledWith({
        opportunityId: 'opp-1',
        userId: 'user-1',
      });
    });
  });

  describe('listSignups', () => {
    it('rejects a non-poster (403)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      await expect(service.listSignups('x', 'intruder')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('lists signups for the poster', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      signups.find.mockResolvedValue([
        {
          id: 'signup-1',
          opportunityId: 'opp-1',
          userId: 'user-1',
          note: null,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ]);
      profiles.find.mockResolvedValue([
        {
          userId: 'user-1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      const res = await service.listSignups('x', 'poster-1');

      expect(res).toHaveLength(1);
      expect(res[0]!.member?.slug).toBe('jo');
    });

    it('drops an applicant in a block with the poster, with one batched lookup (SEC-113)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      signups.find.mockResolvedValue([
        {
          id: 'signup-1',
          opportunityId: 'opp-1',
          userId: 'user-1',
          note: 'Hi',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
        {
          id: 'signup-2',
          opportunityId: 'opp-1',
          userId: 'blocked-user',
          note: 'Let me in',
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ]);
      blockFilter.blockedUserIds.mockResolvedValue(new Set(['blocked-user']));

      const res = await service.listSignups('x', 'poster-1');

      expect(blockFilter.blockedUserIds).toHaveBeenCalledTimes(1);
      expect(blockFilter.blockedUserIds).toHaveBeenCalledWith('poster-1', [
        'user-1',
        'blocked-user',
      ]);
      expect(res.map((row) => row.id)).toEqual(['signup-1']);
    });
  });

  describe('decideSignup', () => {
    const pendingSignup = {
      id: 'signup-1',
      opportunityId: 'opp-1',
      userId: 'user-1',
      note: 'Excited!',
      status: 'pending',
      decidedAt: null,
      createdAt: new Date('2026-08-16T00:00:00.000Z'),
    };

    it('rejects a non-poster (403)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      await expect(
        service.decideSignup(
          'x',
          'signup-1',
          'intruder',
          SignupStatus.Accepted,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('404s an unknown signup id', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      signups.findOne.mockResolvedValue(null);
      await expect(
        service.decideSignup('x', 'nope', 'poster-1', SignupStatus.Accepted),
      ).rejects.toThrow('Signup not found');
    });

    it('409s an already-decided signup', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      signups.findOne.mockResolvedValue({
        ...pendingSignup,
        status: 'accepted',
      });
      await expect(
        service.decideSignup(
          'x',
          'signup-1',
          'poster-1',
          SignupStatus.Declined,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('409s when the conditional claim UPDATE affects 0 rows (race)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      managerFindOne.mockResolvedValue({ id: 'opp-1', spotsTotal: 3 });
      signups.findOne.mockResolvedValue({ ...pendingSignup });
      const qb = qbStub();
      qb.update = jest.fn().mockReturnValue(qb);
      qb.set = jest.fn().mockReturnValue(qb);
      qb.execute = jest.fn().mockResolvedValue({ affected: 0 });
      signups.createQueryBuilder.mockReturnValue(qb);

      await expect(
        service.decideSignup(
          'x',
          'signup-1',
          'poster-1',
          SignupStatus.Accepted,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('accepts a pending signup, sets decidedAt, and returns the updated DTO', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      managerFindOne.mockResolvedValue({ id: 'opp-1', spotsTotal: 3 });
      signups.findOne.mockResolvedValue({ ...pendingSignup });
      const qb = qbStub();
      qb.update = jest.fn().mockReturnValue(qb);
      qb.set = jest.fn().mockReturnValue(qb);
      qb.execute = jest.fn().mockResolvedValue({ affected: 1 });
      signups.createQueryBuilder.mockReturnValue(qb);
      profiles.find.mockResolvedValue([
        {
          userId: 'user-1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      const res = await service.decideSignup(
        'x',
        'signup-1',
        'poster-1',
        SignupStatus.Accepted,
      );

      expect(res.status).toBe('accepted');
      expect(res.decidedAt).not.toBeNull();
      // ENG-703: the capacity count runs under a row lock on the opportunity.
      expect(managerFindOne).toHaveBeenCalledWith(VolunteerOpportunity, {
        where: { id: 'opp-1' },
        lock: { mode: 'pessimistic_write' },
      });
    });

    it('refuses an accept that would pass spotsTotal with a 409 carrying OPPORTUNITY_FULL, writing nothing (ENG-703)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      managerFindOne.mockResolvedValue({ id: 'opp-1', spotsTotal: 2 });
      signups.count.mockResolvedValue(2);
      signups.findOne.mockResolvedValue({ ...pendingSignup });
      const qb = qbStub();
      signups.createQueryBuilder.mockReturnValue(qb);

      await expect(
        service.decideSignup(
          'x',
          'signup-1',
          'poster-1',
          SignupStatus.Accepted,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ code: OPPORTUNITY_FULL_CODE }),
      });
      expect(qb.execute).not.toHaveBeenCalled();
      expect(notificationsService.create).not.toHaveBeenCalled();
    });

    it('declines without the capacity lock, since a decline fills no spot', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      signups.count.mockResolvedValue(99);
      signups.findOne.mockResolvedValue({ ...pendingSignup });
      const qb = qbStub();
      qb.execute = jest.fn().mockResolvedValue({ affected: 1 });
      signups.createQueryBuilder.mockReturnValue(qb);
      // The returned DTO carries the applicant's member card, read after the
      // decision commits.
      profiles.find.mockResolvedValue([
        {
          userId: 'user-1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      const res = await service.decideSignup(
        'x',
        'signup-1',
        'poster-1',
        SignupStatus.Declined,
      );

      expect(res.status).toBe('declined');
      expect(managerFindOne).not.toHaveBeenCalled();
    });

    it('notifies the applicant (best-effort) of the decision', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      signups.findOne.mockResolvedValue({
        id: 'signup-1',
        opportunityId: 'opp-1',
        userId: 'user-1',
        status: 'pending',
        decidedAt: null,
        createdAt: new Date('2026-08-16T00:00:00.000Z'),
      });
      const qb = qbStub();
      qb.update = jest.fn().mockReturnValue(qb);
      qb.set = jest.fn().mockReturnValue(qb);
      qb.execute = jest.fn().mockResolvedValue({ affected: 1 });
      signups.createQueryBuilder.mockReturnValue(qb);
      profiles.find.mockResolvedValue([
        {
          userId: 'user-1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      await service.decideSignup(
        'x',
        'signup-1',
        'poster-1',
        SignupStatus.Declined,
      );

      expect(notificationsService.create).toHaveBeenCalledWith(
        'user-1',
        NotificationType.VolunteerApplicationDecided,
        expect.objectContaining({ opportunitySlug: 'x', status: 'declined' }),
      );
    });

    it('answers the saved decision with a null member when the applicant erased their profile (ENG-757)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      managerFindOne.mockResolvedValue({ id: 'opp-1', spotsTotal: 3 });
      signups.findOne.mockResolvedValue({ ...pendingSignup });
      const qb = qbStub();
      qb.update = jest.fn().mockReturnValue(qb);
      qb.set = jest.fn().mockReturnValue(qb);
      qb.execute = jest.fn().mockResolvedValue({ affected: 1 });
      signups.createQueryBuilder.mockReturnValue(qb);
      // The applicant's profile row is gone after erasure.
      profiles.find.mockResolvedValue([]);

      const res = await service.decideSignup(
        'x',
        'signup-1',
        'poster-1',
        SignupStatus.Accepted,
      );

      expect(res).toMatchObject({
        id: 'signup-1',
        status: 'accepted',
        member: null,
      });
      expect(res.decidedAt).not.toBeNull();
      expect(qb.execute).toHaveBeenCalled();
    });
  });

  describe('confirmCompletion', () => {
    it('answers the saved session with a null member when the volunteer erased their profile (ENG-757)', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
      });
      signups.findOne.mockResolvedValue({
        id: 'signup-1',
        opportunityId: 'opp-1',
        userId: 'user-1',
        note: null,
        status: 'accepted',
        decidedAt: new Date('2026-08-17T00:00:00.000Z'),
        createdAt: new Date('2026-08-16T00:00:00.000Z'),
        attended: null,
        hoursContributed: null,
        completedAt: null,
      });
      const qb = qbStub();
      qb.update = jest.fn().mockReturnValue(qb);
      qb.set = jest.fn().mockReturnValue(qb);
      qb.execute = jest.fn().mockResolvedValue({ affected: 1 });
      signups.createQueryBuilder.mockReturnValue(qb);
      profiles.find.mockResolvedValue([]);

      const res = await service.confirmCompletion('x', 'signup-1', 'poster-1', {
        attended: true,
        hours: 3,
      });

      expect(res).toMatchObject({
        id: 'signup-1',
        attended: true,
        hoursContributed: 3,
        member: null,
      });
      expect(res.completedAt).not.toBeNull();
    });
  });

  describe('listMine', () => {
    it('returns posted opportunities with pending/accepted counts', async () => {
      opportunities.find = jest.fn().mockResolvedValue([
        {
          id: 'opp-1',
          slug: 'x',
          role: 'Mentor',
          org: 'QYC',
          status: OpportunityStatus.Open,
          spotsTotal: 5,
          createdAt: new Date('2026-08-01T00:00:00.000Z'),
        },
      ]);
      const qb = qbStub();
      qb.getRawMany = jest.fn().mockResolvedValue([
        { opportunityId: 'opp-1', status: 'pending', count: '2' },
        { opportunityId: 'opp-1', status: 'accepted', count: '3' },
      ]);
      signups.createQueryBuilder.mockReturnValue(qb);

      const res = await service.listMine('poster-1');

      expect(opportunities.find).toHaveBeenCalledWith(
        expect.objectContaining({ where: [{ posterId: 'poster-1' }] }),
      );
      expect(res).toEqual([
        expect.objectContaining({
          slug: 'x',
          pendingCount: 2,
          acceptedCount: 3,
        }),
      ]);
    });

    it('returns an empty list for a poster with no opportunities', async () => {
      opportunities.find = jest.fn().mockResolvedValue([]);
      expect(await service.listMine('poster-1')).toEqual([]);
    });

    it('also matches opportunities of communities the viewer organises', async () => {
      communityMembership.ownerOrModCommunityIdsForUser.mockResolvedValue([
        'community-1',
        'community-2',
      ]);
      opportunities.find = jest.fn().mockResolvedValue([]);

      await service.listMine('mod-1');

      expect(opportunities.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: [
            { posterId: 'mod-1' },
            { communityId: In(['community-1', 'community-2']) },
          ],
        }),
      );
    });
  });

  describe('community organisers reviewing applicants', () => {
    const communityOpportunity = {
      id: 'opp-1',
      slug: 'x',
      posterId: 'poster-1',
      communityId: 'community-1',
    };

    it('lets an owner/mod of the attributed community list signups', async () => {
      opportunities.findOne.mockResolvedValue(communityOpportunity);
      communityMembership.isStaffOfStandingCommunity.mockResolvedValue(true);
      signups.find.mockResolvedValue([]);

      await expect(service.listSignups('x', 'mod-1')).resolves.toEqual([]);
      expect(
        communityMembership.isStaffOfStandingCommunity,
      ).toHaveBeenCalledWith('community-1', 'mod-1');
    });

    it('still rejects a plain member of the attributed community (403)', async () => {
      opportunities.findOne.mockResolvedValue(communityOpportunity);
      communityMembership.isStaffOfStandingCommunity.mockResolvedValue(false);

      await expect(service.listSignups('x', 'member-1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    it('rejects the staff of a taken-down community (403)', async () => {
      opportunities.findOne.mockResolvedValue(communityOpportunity);
      // The helper answers false for staff of a community QueerPulse took down.
      communityMembership.isStaffOfStandingCommunity.mockResolvedValue(false);

      await expect(service.listSignups('x', 'mod-1')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(
        communityMembership.isStaffOfStandingCommunity,
      ).toHaveBeenCalledWith('community-1', 'mod-1');
    });

    it('never consults the roster for an opportunity with no community', async () => {
      opportunities.findOne.mockResolvedValue({
        id: 'opp-1',
        slug: 'x',
        posterId: 'poster-1',
        communityId: null,
      });

      await expect(service.listSignups('x', 'intruder')).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(
        communityMembership.isStaffOfStandingCommunity,
      ).not.toHaveBeenCalled();
    });
  });

  describe('signup / closed opportunities', () => {
    const closedOpportunity = {
      id: 'opp-1',
      slug: 'x',
      posterId: 'poster-1',
      communityId: null,
      spotsTotal: 5,
      status: OpportunityStatus.Closed,
    };

    it('refuses a sign-up to a closed opportunity with a 409 carrying the closed code, saving nothing', async () => {
      managerFindOne.mockResolvedValue(closedOpportunity);

      const attempt = service.signup('x', 'user-1', {});

      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await expect(attempt).rejects.toMatchObject({
        response: {
          message: 'This opportunity is closed',
          code: OPPORTUNITY_CLOSED_CODE,
        },
      });
      expect(OPPORTUNITY_CLOSED_CODE).toBe('OPPORTUNITY_CLOSED');
      expect(signups.count).not.toHaveBeenCalled();
      expect(signups.save).not.toHaveBeenCalled();
      expect(notificationsService.create).not.toHaveBeenCalled();
    });

    it('still answers 404 for a closed opportunity that is also taken down', async () => {
      managerFindOne.mockResolvedValue(closedOpportunity);
      contentModerationService.stateFor.mockResolvedValue({
        hidden: true,
        removed: false,
      });

      await expect(service.signup('x', 'user-1', {})).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(signups.save).not.toHaveBeenCalled();
    });

    it('refuses a declined applicant reapplying to a closed opportunity with the same 409', async () => {
      managerFindOne.mockResolvedValue(closedOpportunity);
      signups.findOne.mockResolvedValue({
        id: 'signup-1',
        opportunityId: 'opp-1',
        userId: 'user-1',
        note: 'old note',
        status: 'declined',
        decidedAt: new Date('2026-01-01T00:00:00.000Z'),
      });

      await expect(service.signup('x', 'user-1', {})).rejects.toMatchObject({
        response: { code: OPPORTUNITY_CLOSED_CODE },
      });
      expect(signups.save).not.toHaveBeenCalled();
    });
  });

  describe('private community attribution', () => {
    const tierRefsFor = (accessTier: AccessTier) =>
      new Map([
        [
          'community-1',
          {
            id: 'community-1',
            parentId: null,
            slug: 'quiet-circle',
            name: 'Quiet Circle',
            accessTier,
            avatarImageUrl: null,
          },
        ],
      ]);
    const privateTierRefs = () => tierRefsFor(AccessTier.Private);

    const attributedRow = () => ({
      id: 'opp-1',
      slug: 'mentor-qyc',
      org: 'Quiet Circle',
      partnerId: null,
      communityId: 'community-1',
      role: 'Mentor',
      causes: [OpportunityCause.Youth],
      commit: OpportunityCommitLevel.Low,
      time: '2 hrs / week',
      location: 'Lisbon',
      skills: [],
      desc: 'Mentor queer youth.',
      detail: {
        why: [],
        tasks: [],
        commitments: [],
        goodFor: [],
        teamIntro: null,
      },
      spotsTotal: 4,
      applyRole: 'Volunteer Coordinator',
      posterId: 'poster-1',
      status: OpportunityStatus.Open,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    it('drops private-attributed opportunities from the public board inside the query', async () => {
      const qb = qbStub();
      opportunities.createQueryBuilder.mockReturnValue(qb);

      await service.list({});

      expect(qb.andWhere).toHaveBeenCalledWith(
        expect.stringContaining(
          '"attributed_community"."access_tier" = :privateAccessTier',
        ),
        { privateAccessTier: AccessTier.Private },
      );
      expect(qb.getManyAndCount).toHaveBeenCalled();
    });

    it('404s the detail of a private-attributed opportunity for an anonymous reader', async () => {
      opportunities.findOne.mockResolvedValue(attributedRow());
      communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());

      await expect(service.getBySlug('mentor-qyc', null)).rejects.toThrow(
        'Opportunity not found',
      );
      expect(communityMembership.tierRefsByIds).toHaveBeenCalledWith([
        'community-1',
      ]);
      expect(communityMembership.isMember).not.toHaveBeenCalled();
    });

    it('404s the detail of a private-attributed opportunity for a signed-in member off the roster', async () => {
      opportunities.findOne.mockResolvedValue(attributedRow());
      communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
      communityMembership.isMember.mockResolvedValue(false);

      await expect(service.getBySlug('mentor-qyc', 'viewer-1')).rejects.toThrow(
        'Opportunity not found',
      );
      expect(communityMembership.isMember).toHaveBeenCalledWith(
        'community-1',
        'viewer-1',
      );
    });

    it('serves the detail of a private-attributed opportunity to a roster member', async () => {
      opportunities.findOne.mockResolvedValue(attributedRow());
      communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
      communityMembership.isMember.mockResolvedValue(true);

      const detail = await service.getBySlug('mentor-qyc', 'member-1');

      expect(detail.slug).toBe('mentor-qyc');
    });

    it('serves the detail of a private-attributed opportunity to its poster without a roster lookup', async () => {
      opportunities.findOne.mockResolvedValue(attributedRow());
      communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());

      const detail = await service.getBySlug('mentor-qyc', 'poster-1');

      expect(detail.slug).toBe('mentor-qyc');
      expect(communityMembership.tierRefsByIds).not.toHaveBeenCalled();
      expect(communityMembership.isMember).not.toHaveBeenCalled();
    });

    it('serves the detail of a private-attributed opportunity to platform staff without a tier lookup', async () => {
      opportunities.findOne.mockResolvedValue(attributedRow());
      communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());

      const detail = await service.getBySlug(
        'mentor-qyc',
        'moderator-1',
        'moderator',
      );

      expect(detail.slug).toBe('mentor-qyc');
      expect(communityMembership.tierRefsByIds).not.toHaveBeenCalled();
    });

    it('serves the detail of a public-attributed opportunity to an anonymous reader', async () => {
      opportunities.findOne.mockResolvedValue(attributedRow());
      communityMembership.tierRefsByIds.mockResolvedValue(
        tierRefsFor(AccessTier.Public),
      );

      const detail = await service.getBySlug('mentor-qyc', null);

      expect(detail.slug).toBe('mentor-qyc');
      expect(communityMembership.isMember).not.toHaveBeenCalled();
    });

    it('makes no tier lookup for an opportunity with no community attribution', async () => {
      opportunities.findOne.mockResolvedValue({
        ...attributedRow(),
        communityId: null,
      });

      await service.getBySlug('mentor-qyc', null);

      expect(communityMembership.tierRefsByIds).not.toHaveBeenCalled();
    });

    it('404s a sign-up to a private-attributed opportunity from someone off the roster, saving nothing', async () => {
      managerFindOne.mockResolvedValue(attributedRow());
      communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
      communityMembership.isMember.mockResolvedValue(false);

      await expect(
        service.signup('mentor-qyc', 'user-1', {}),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(signups.save).not.toHaveBeenCalled();
      expect(notificationsService.create).not.toHaveBeenCalled();
    });

    it('accepts a sign-up to a private-attributed opportunity from a roster member', async () => {
      managerFindOne.mockResolvedValue(attributedRow());
      communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
      communityMembership.isMember.mockResolvedValue(true);
      profiles.find.mockResolvedValue([
        {
          userId: 'user-1',
          slug: 'jo',
          firstName: 'Jo',
          lastName: 'D',
          avatarUrl: null,
        },
      ]);

      const signup = await service.signup('mentor-qyc', 'user-1', {});

      expect(signup.status).toBe('pending');
    });

    it('404s an outsider signing up to a closed private-attributed opportunity, checking visibility before the closed state', async () => {
      managerFindOne.mockResolvedValue({
        ...attributedRow(),
        status: OpportunityStatus.Closed,
      });
      communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
      communityMembership.isMember.mockResolvedValue(false);

      const attempt = service.signup('mentor-qyc', 'outsider-1', {});

      await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
      await expect(attempt).rejects.toThrow('Opportunity not found');
      expect(contentModerationService.stateFor).not.toHaveBeenCalled();
      expect(signups.save).not.toHaveBeenCalled();
    });

    it('binds only the private tier in the public board predicate, so request and invite attributions stay listed', async () => {
      const qb = qbStub();
      opportunities.createQueryBuilder.mockReturnValue(qb);

      await service.list({});

      const andWhere = qb.andWhere as jest.Mock;
      const tierCalls = andWhere.mock.calls.filter(
        ([clause]) =>
          typeof clause === 'string' &&
          clause.includes('"attributed_community"'),
      );
      // Once per builder: the page and its three facet reads share
      // `boardBaseQuery`, and the stubbed repository hands back one builder.
      expect(tierCalls).toHaveLength(4);
      for (const [, tierParameters] of tierCalls as [string, object][]) {
        expect(tierParameters).toEqual({
          privateAccessTier: AccessTier.Private,
        });
      }
      const [clause, parameters] = tierCalls[0] as [string, object];
      expect(parameters).toEqual({ privateAccessTier: AccessTier.Private });
      expect(Object.values(parameters)).not.toContain(AccessTier.Request);
      expect(Object.values(parameters)).not.toContain(AccessTier.Invite);
      expect(clause).not.toMatch(/\bIN\b/);
    });

    describe('applicant review routes', () => {
      it('404s an outsider listing signups of a private-attributed opportunity before the poster check', async () => {
        opportunities.findOne.mockResolvedValue(attributedRow());
        communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
        communityMembership.isMember.mockResolvedValue(false);

        await expect(
          service.listSignups('mentor-qyc', 'outsider-1'),
        ).rejects.toThrow(NotFoundException);
        expect(
          communityMembership.isStaffOfStandingCommunity,
        ).not.toHaveBeenCalled();
        expect(signups.find).not.toHaveBeenCalled();
      });

      it('lets the poster list signups of a private-attributed opportunity', async () => {
        opportunities.findOne.mockResolvedValue(attributedRow());
        communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
        signups.find.mockResolvedValue([]);

        await expect(
          service.listSignups('mentor-qyc', 'poster-1'),
        ).resolves.toEqual([]);
        expect(communityMembership.tierRefsByIds).not.toHaveBeenCalled();
      });

      it('404s an outsider deciding a signup on a private-attributed opportunity before the poster check', async () => {
        opportunities.findOne.mockResolvedValue(attributedRow());
        communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
        communityMembership.isMember.mockResolvedValue(false);

        await expect(
          service.decideSignup(
            'mentor-qyc',
            'signup-1',
            'outsider-1',
            SignupStatus.Accepted,
          ),
        ).rejects.toThrow(NotFoundException);
        expect(
          communityMembership.isStaffOfStandingCommunity,
        ).not.toHaveBeenCalled();
        expect(signups.findOne).not.toHaveBeenCalled();
      });

      it('lets the poster reach the signup lookup when deciding on a private-attributed opportunity', async () => {
        opportunities.findOne.mockResolvedValue(attributedRow());
        communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
        signups.findOne.mockResolvedValue(null);

        await expect(
          service.decideSignup(
            'mentor-qyc',
            'signup-1',
            'poster-1',
            SignupStatus.Accepted,
          ),
        ).rejects.toThrow('Signup not found');
        expect(communityMembership.tierRefsByIds).not.toHaveBeenCalled();
      });

      it('404s an outsider confirming a session on a private-attributed opportunity before the poster check', async () => {
        opportunities.findOne.mockResolvedValue(attributedRow());
        communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
        communityMembership.isMember.mockResolvedValue(false);

        await expect(
          service.confirmCompletion('mentor-qyc', 'signup-1', 'outsider-1', {
            attended: true,
            hours: 2,
          }),
        ).rejects.toThrow(NotFoundException);
        expect(
          communityMembership.isStaffOfStandingCommunity,
        ).not.toHaveBeenCalled();
        expect(signups.findOne).not.toHaveBeenCalled();
      });

      it('lets the poster reach the signup lookup when confirming a session on a private-attributed opportunity', async () => {
        opportunities.findOne.mockResolvedValue(attributedRow());
        communityMembership.tierRefsByIds.mockResolvedValue(privateTierRefs());
        signups.findOne.mockResolvedValue(null);

        await expect(
          service.confirmCompletion('mentor-qyc', 'signup-1', 'poster-1', {
            attended: true,
            hours: 2,
          }),
        ).rejects.toThrow('Signup not found');
        expect(communityMembership.tierRefsByIds).not.toHaveBeenCalled();
      });
    });
  });

  describe('team invites, the invitee side (SEC-112)', () => {
    const invitedOpportunity = () => ({
      id: 'opp-1',
      slug: 'mentor-qyc',
      org: 'Queer Youth Collective',
      role: 'Mentor',
      posterId: 'poster-1',
      communityId: null,
      status: OpportunityStatus.Open,
    });

    describe('acceptTeamInvite', () => {
      let claimQuery: ReturnType<typeof qbStub>;

      beforeEach(() => {
        opportunities.findOne.mockResolvedValue(invitedOpportunity());
        team.findOne.mockResolvedValue({
          id: 'team-row-1',
          opportunityId: 'opp-1',
          userId: 'invitee-1',
          status: VolunteerTeamStatus.Invited,
        });
        claimQuery = qbStub();
        claimQuery.execute = jest.fn().mockResolvedValue({ affected: 1 });
        team.createQueryBuilder.mockReturnValue(claimQuery);
      });

      it('moves a pending invite to accepted through a guarded UPDATE', async () => {
        await service.acceptTeamInvite('mentor-qyc', 'invitee-1');

        expect(team.findOne).toHaveBeenCalledWith({
          where: {
            opportunityId: 'opp-1',
            userId: 'invitee-1',
            status: VolunteerTeamStatus.Invited,
          },
        });
        expect(claimQuery.set).toHaveBeenCalledWith({
          status: VolunteerTeamStatus.Accepted,
        });
        expect(claimQuery.where).toHaveBeenCalledWith(
          expect.stringContaining('status = :invitedTeamStatus'),
          {
            inviteId: 'team-row-1',
            invitedTeamStatus: VolunteerTeamStatus.Invited,
          },
        );
        // ENG-740: the poster hears about it, with the invitee as the actor.
        expect(notificationsService.create).toHaveBeenCalledWith(
          'poster-1',
          NotificationType.VolunteerTeamAccepted,
          expect.objectContaining({ opportunitySlug: 'mentor-qyc' }),
          'invitee-1',
        );
      });

      it('answers a block with the poster exactly like a missing invite, writing nothing', async () => {
        blockFilter.blockedUserIds.mockResolvedValue(new Set(['poster-1']));
        const blockedError = await service
          .acceptTeamInvite('mentor-qyc', 'invitee-1')
          .catch((error: unknown) => error);

        blockFilter.blockedUserIds.mockResolvedValue(new Set());
        team.findOne.mockResolvedValue(null);
        const missingError = await service
          .acceptTeamInvite('mentor-qyc', 'invitee-1')
          .catch((error: unknown) => error);

        opportunities.findOne.mockResolvedValue(null);
        const unknownError = await service
          .acceptTeamInvite('nope', 'invitee-1')
          .catch((error: unknown) => error);

        for (const error of [blockedError, missingError, unknownError]) {
          expect(error).toBeInstanceOf(NotFoundException);
          expect((error as NotFoundException).getResponse()).toEqual(
            expect.objectContaining({ code: TEAM_INVITE_NOT_FOUND_CODE }),
          );
        }
        expect((blockedError as NotFoundException).getResponse()).toEqual(
          (missingError as NotFoundException).getResponse(),
        );
        expect(claimQuery.execute).not.toHaveBeenCalled();
      });

      it('answers a taken-down opportunity like a missing invite', async () => {
        contentModerationService.stateFor.mockResolvedValue({
          hidden: false,
          removed: true,
        });

        await expect(
          service.acceptTeamInvite('mentor-qyc', 'invitee-1'),
        ).rejects.toMatchObject({
          response: expect.objectContaining({
            code: TEAM_INVITE_NOT_FOUND_CODE,
          }),
        });
      });

      it('refuses a closed opportunity with the closed code', async () => {
        opportunities.findOne.mockResolvedValue({
          ...invitedOpportunity(),
          status: OpportunityStatus.Closed,
        });

        await expect(
          service.acceptTeamInvite('mentor-qyc', 'invitee-1'),
        ).rejects.toMatchObject({
          response: expect.objectContaining({ code: OPPORTUNITY_CLOSED_CODE }),
        });
        expect(claimQuery.execute).not.toHaveBeenCalled();
      });

      it('answers a lost race with a concurrent decline like a missing invite', async () => {
        claimQuery.execute = jest.fn().mockResolvedValue({ affected: 0 });

        await expect(
          service.acceptTeamInvite('mentor-qyc', 'invitee-1'),
        ).rejects.toBeInstanceOf(NotFoundException);
      });
    });

    it('declines a pending invite by marking the row declined, so it is never re-sent', async () => {
      opportunities.findOne.mockResolvedValue(invitedOpportunity());

      await service.declineTeamInvite('mentor-qyc', 'invitee-1');

      expect(team.update).toHaveBeenCalledWith(
        {
          opportunityId: 'opp-1',
          userId: 'invitee-1',
          status: VolunteerTeamStatus.Invited,
        },
        { status: VolunteerTeamStatus.Declined },
      );
      expect(notificationsService.create).toHaveBeenCalledWith(
        'poster-1',
        NotificationType.VolunteerTeamDeclined,
        expect.objectContaining({ opportunitySlug: 'mentor-qyc' }),
        'invitee-1',
      );
    });

    it('notifies no one when a decline moved no row', async () => {
      opportunities.findOne.mockResolvedValue(invitedOpportunity());
      team.update.mockResolvedValue({ affected: 0 });

      await service.declineTeamInvite('mentor-qyc', 'invitee-1');

      expect(notificationsService.create).not.toHaveBeenCalled();
    });

    it('lets an accepted member leave the team', async () => {
      opportunities.findOne.mockResolvedValue(invitedOpportunity());

      await service.leaveTeam('mentor-qyc', 'invitee-1');

      expect(team.update).toHaveBeenCalledWith(
        {
          opportunityId: 'opp-1',
          userId: 'invitee-1',
          status: VolunteerTeamStatus.Accepted,
        },
        { status: VolunteerTeamStatus.Declined },
      );
      expect(notificationsService.create).toHaveBeenCalledWith(
        'poster-1',
        NotificationType.VolunteerTeamLeft,
        expect.objectContaining({ opportunitySlug: 'mentor-qyc' }),
        'invitee-1',
      );
    });

    it('answers decline and leave on an unknown slug silently, writing nothing', async () => {
      opportunities.findOne.mockResolvedValue(null);

      await expect(
        service.declineTeamInvite('nope', 'invitee-1'),
      ).resolves.toBeUndefined();
      await expect(service.leaveTeam('nope', 'invitee-1')).resolves.toBe(
        undefined,
      );
      expect(team.update).not.toHaveBeenCalled();
    });

    it('lists my pending invites with blocks and takedowns filtered in-query', async () => {
      const invitesQuery = qbStub();
      invitesQuery.getMany = jest
        .fn()
        .mockResolvedValue([invitedOpportunity()]);
      opportunities.createQueryBuilder.mockReturnValue(invitesQuery);

      const invites = await service.listMyTeamInvites('invitee-1');

      expect(blockFilter.excludeBlocked).toHaveBeenCalledWith(
        invitesQuery,
        'invitee-1',
        '"o"."poster_id"',
      );
      expect(invitesQuery.andWhere).toHaveBeenCalledWith(
        expect.stringContaining('"content_moderation"'),
        expect.any(Object),
      );
      expect(invitesQuery.andWhere).toHaveBeenCalledWith(
        '"team_row"."status" = :invitedTeamStatus',
        { invitedTeamStatus: VolunteerTeamStatus.Invited },
      );
      expect(invites.map((invite) => invite.slug)).toEqual(['mentor-qyc']);
    });
  });

  describe('open opportunities by community', () => {
    const openRow = () => ({
      id: 'opp-1',
      slug: 'route-marshal',
      org: 'Queer Runners Lisboa',
      partnerId: null,
      communityId: 'community-1',
      role: 'Route marshal',
      causes: [OpportunityCause.Arts],
      commit: OpportunityCommitLevel.Low,
      time: 'Sunday morning',
      location: 'Lisbon',
      skills: [],
      desc: 'Help the Sunday run.',
      spotsTotal: 8,
      applyRole: 'Run lead',
      posterId: 'poster-1',
      status: OpportunityStatus.Open,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    it('pages the newest open opportunities with take(50) and getManyAndCount, returning the total', async () => {
      const qb = qbStub();
      qb.getManyAndCount = jest.fn().mockResolvedValue([[openRow()], 7]);
      opportunities.createQueryBuilder.mockReturnValue(qb);

      const page = await service.pageOpenByCommunity('community-1');

      expect(COMMUNITY_OPPORTUNITIES_LIMIT).toBe(50);
      expect(qb.where).toHaveBeenCalledWith('o.community_id = :communityId', {
        communityId: 'community-1',
      });
      expect(qb.andWhere).toHaveBeenCalledWith('o.status = :status', {
        status: OpportunityStatus.Open,
      });
      expect(qb.orderBy).toHaveBeenCalledWith('o.created_at', 'DESC');
      expect(qb.addOrderBy).toHaveBeenCalledWith('o.id', 'DESC');
      expect(qb.take).toHaveBeenCalledWith(50);
      expect(qb.getManyAndCount).toHaveBeenCalled();
      expect(qb.getMany).not.toHaveBeenCalled();
      expect(page.total).toBe(7);
      expect(page.items.map((card) => card.slug)).toEqual(['route-marshal']);
    });

    it('answers an empty page with no card lookups', async () => {
      const qb = qbStub();
      opportunities.createQueryBuilder.mockReturnValue(qb);

      await expect(service.pageOpenByCommunity('community-1')).resolves.toEqual(
        { items: [], total: 0 },
      );
      expect(signups.createQueryBuilder).not.toHaveBeenCalled();
    });

    it('keeps listOpenByCommunity on take(5) and getMany, returning a plain card array', async () => {
      const qb = qbStub();
      qb.getMany = jest.fn().mockResolvedValue([openRow()]);
      opportunities.createQueryBuilder.mockReturnValue(qb);

      const cards = await service.listOpenByCommunity('community-1');

      expect(qb.take).toHaveBeenCalledWith(5);
      expect(qb.getManyAndCount).not.toHaveBeenCalled();
      expect(cards.map((card) => card.slug)).toEqual(['route-marshal']);
    });
  });
});
