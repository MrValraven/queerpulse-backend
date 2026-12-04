import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, FindOperator } from 'typeorm';
import {
  resetImageUrlBaseForTesting,
  setImageUrlBase,
} from '../common/image-url';
import {
  AccessTier,
  Community,
  CommunityKind,
  CommunityType,
} from '../communities/entities/community.entity';
import { CommunityMember } from '../communities/entities/community-member.entity';
import {
  Changemaker,
  ChangemakerStatus,
} from '../changemakers/entities/changemaker.entity';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import {
  Event,
  EventStatus,
  EventVisibility,
} from '../events/entities/event.entity';
import { MagazineArticle } from '../magazine/entities/magazine-article.entity';
import { MagazineAuthor } from '../magazine/entities/magazine-author.entity';
import { ModAuditLog } from '../moderation/entities/mod-audit-log.entity';
import { StorageService } from '../storage/storage.service';
import { Profile, ProfileVisibility } from '../users/entities/profile.entity';
import { User, UserStatus } from '../users/entities/user.entity';
import {
  LandingFeature,
  LandingMemberCopy,
  LandingSection,
} from './entities/landing-feature.entity';
import { LandingMemberPhotoService } from './landing-member-photo.service';
import { LandingService } from './landing.service';

const API_BASE_URL = 'https://api.test';
const STAFF_USER_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_USER_ID = '55555555-5555-4555-8555-555555555555';
/** The staff member's own work-image upload. */
const STAFF_UPLOAD_KEY = `work/${STAFF_USER_ID}/44444444-4444-4444-8444-444444444444.webp`;
/** Someone else's work-image upload. */
const OTHER_UPLOAD_KEY = `work/${OTHER_USER_ID}/66666666-6666-4666-8666-666666666666.webp`;
/** The homepage-landing copy a slot stores before the PATCH. */
const STORED_LANDING_KEY =
  'homepage-landing/77777777-7777-4777-8777-777777777777/88888888-8888-4888-8888-888888888888.webp';
/** The fresh homepage-landing copy the storage mock mints. */
const FRESH_LANDING_KEY =
  'homepage-landing/99999999-9999-4999-8999-999999999999/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.webp';
const PROFILE_AVATAR_KEY =
  'avatars/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/cccccccc-cccc-4ccc-8ccc-cccccccccccc.webp';
const STORED_FRAMING = { focusX: 0.2, focusY: 0.3, zoom: 2 };
/** A gathering's own cover key: it names its uploader. */
const EVENT_COVER_KEY = `event-covers/${OTHER_USER_ID}/dddddddd-dddd-4ddd-8ddd-dddddddddddd.webp`;
/** A community's own cover key: it names its uploader. */
const COMMUNITY_COVER_KEY = `community-covers/${OTHER_USER_ID}/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee.webp`;
/** A Google account photo: an external URL the homepage emits as it is. */
const GOOGLE_AVATAR_URL =
  'https://lh3.googleusercontent.com/a/member-photo=s96-c';

/** Awaits `promise`, expects it to reject with `exceptionClass`, and returns
 *  the reason code its body carries. */
async function refusalOf(
  promise: Promise<unknown>,
  exceptionClass: new (...args: never[]) => HttpException,
): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(exceptionClass);
    return (error as HttpException).getResponse() as Record<string, unknown>;
  }
  throw new Error('Expected the call to reject');
}

// A chainable query-builder stub whose terminal methods resolve to empty
// results by default, mirroring `companies.service.spec.ts`'s `qbStub`.
function qbStub() {
  const qb: Record<string, jest.Mock> = {};
  for (const method of [
    'select',
    'addSelect',
    'where',
    'andWhere',
    'innerJoin',
    'groupBy',
    'orderBy',
    'take',
    'setLock',
  ]) {
    qb[method] = jest.fn().mockReturnValue(qb);
  }
  qb.getMany = jest.fn().mockResolvedValue([]);
  qb.getOne = jest.fn().mockResolvedValue(null);
  qb.getRawMany = jest.fn().mockResolvedValue([]);
  qb.getRawOne = jest.fn().mockResolvedValue(undefined);
  return qb;
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 'user-id',
    status: UserStatus.Active,
    ...overrides,
  } as User;
}

function makeProfile(overrides: Partial<Profile>): Profile {
  return {
    userId: 'profile-id',
    slug: 'someone',
    firstName: 'Some',
    lastName: 'One',
    tagline: null,
    avatarUrl: null,
    photoVisible: true,
    hiddenUntil: null,
    visibility: ProfileVisibility.Open,
    featuredConsent: true,
    user: makeUser({ id: 'profile-id' }),
    ...overrides,
  } as Profile;
}

function makeCommunity(overrides: Partial<Community>): Community {
  return {
    id: 'community-id',
    slug: 'some-community',
    name: 'Some Community',
    accessTier: AccessTier.Public,
    archivedAt: null,
    frozenAt: null,
    // Listed by default; a test that wants an unlisted community passes it.
    isPubliclyListed: true,
    // Top-level by default; a test that wants a space passes `parentId`.
    parentId: null,
    // A community by default; a test that wants a book club passes `kind`.
    kind: CommunityKind.Community,
    // The card renders a category badge, a "since ‹year›" line and the
    // "what you get" chips, so a fixture missing these blows up right here in
    // the mapper, early and clearly.
    type: CommunityType.Social,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    features: [],
    coverImageUrl: null,
    rosterVisible: true,
    ...overrides,
  } as Community;
}

function makeChangemaker(overrides: Partial<Changemaker>): Changemaker {
  return {
    id: 'changemaker-id',
    slug: 'some-changemaker',
    name: 'Some Changemaker',
    status: ChangemakerStatus.Published,
    imageUrl: null,
    ...overrides,
  } as Changemaker;
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function makeEvent(overrides: Partial<Event>): Event {
  return {
    id: 'event-id',
    slug: 'some-gathering',
    title: 'Some Gathering',
    startAt: new Date(Date.now() + ONE_DAY_MS),
    endAt: null,
    timezone: 'Europe/Lisbon',
    neighbourhood: 'Arroios',
    isOnline: false,
    onlineUrl: null,
    venue: 'The Back Room Bar',
    address: 'Rua Exemplo 1, 2 Esq',
    arrivalNotes: 'Ring the bell on the left',
    hostId: 'host-user-id',
    coverImageUrl: null,
    status: EventStatus.Published,
    visibility: EventVisibility.Public,
    ...overrides,
  } as Event;
}

function makeArticle(overrides: Partial<MagazineArticle>): MagazineArticle {
  return {
    id: 'article-id',
    slug: 'some-story',
    title: 'Some Story',
    dek: 'A short dek',
    heroImageKey: '',
    authorId: 'author-id',
    readMinutes: 6,
    publishedAt: new Date(Date.now() - ONE_DAY_MS),
    translationOfArticleId: null,
    ...overrides,
  } as MagazineArticle;
}

function makeAuthor(overrides: Partial<MagazineAuthor>): MagazineAuthor {
  return {
    id: 'author-id',
    userId: 'author-user-id',
    slug: 'some-author',
    name: 'Some Author',
    ...overrides,
  } as MagazineAuthor;
}

function makeFeature(overrides: Partial<LandingFeature>): LandingFeature {
  return {
    id: 'feature-id',
    section: LandingSection.Member,
    targetId: 'target-id',
    position: 0,
    copy: { quote: 'A real quote' },
    active: true,
    createdBy: 'admin-id',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('LandingService', () => {
  let service: LandingService;
  let landingFeatures: {
    find: jest.Mock;
    findOne: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    delete: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let profiles: {
    find: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let communities: {
    find: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let changemakers: {
    find: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let communityMembers: { createQueryBuilder: jest.Mock };
  let events: {
    find: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let articles: {
    find: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let authors: { find: jest.Mock };
  let contentModeration: { find: jest.Mock };
  let users: { count: jest.Mock };
  // The transactional `EntityManager` seen inside `dataSource.transaction`'s
  // callback. `createFeature` and `reorderFeatures` both now do their
  // section-row-locking + writes through this, distinct from the outer
  // `landingFeatures` repo mock.
  let manager: {
    createQueryBuilder: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
    delete: jest.Mock;
    // The `mod_audit_logs` row every editor change writes (ENG-714).
    insert: jest.Mock;
  };
  let dataSource: { transaction: jest.Mock; query: jest.Mock };
  // Called by the transaction mock once a callback resolves: the "committed"
  // marker the post-commit deletions are ordered against.
  let transactionCommitted: jest.Mock;
  // The two bucket calls a member slot's homepage photo makes. The real
  // `LandingMemberPhotoService` runs on top of this mock.
  let storage: {
    copyObjectToHomepageLandingScope: jest.Mock;
    deleteObjectByKey: jest.Mock;
  };

  beforeAll(() => {
    setImageUrlBase(API_BASE_URL);
  });

  afterAll(() => {
    resetImageUrlBaseForTesting();
  });

  beforeEach(async () => {
    storage = {
      copyObjectToHomepageLandingScope: jest
        .fn()
        .mockResolvedValue(FRESH_LANDING_KEY),
      deleteObjectByKey: jest.fn().mockResolvedValue(undefined),
    };
    landingFeatures = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      // Pass-through, like `companies.service.spec.ts`'s repo mocks: the
      // entity is whatever fields were given.
      create: jest.fn((value: object) => value),
      save: jest.fn((value: unknown) => Promise.resolve(value)),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    profiles = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    communities = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    changemakers = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    communityMembers = { createQueryBuilder: jest.fn(() => qbStub()) };
    events = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    articles = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(() => qbStub()),
    };
    authors = { find: jest.fn().mockResolvedValue([]) };
    contentModeration = { find: jest.fn().mockResolvedValue([]) };
    users = { count: jest.fn().mockResolvedValue(0) };
    manager = {
      createQueryBuilder: jest.fn(() => qbStub()),
      save: jest.fn((value: unknown) => Promise.resolve(value)),
      update: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue({ affected: 1 }),
      insert: jest.fn().mockResolvedValue(undefined),
    };
    transactionCommitted = jest.fn();
    dataSource = {
      transaction: jest.fn(
        async (callback: (manager: unknown) => Promise<unknown>) => {
          const result = await callback(manager);
          transactionCommitted();
          return result;
        },
      ),
      // The community roster strip picks its faces with one window-function
      // query across the whole batch. Default: no faces.
      query: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LandingService,
        {
          provide: getRepositoryToken(LandingFeature),
          useValue: landingFeatures,
        },
        { provide: getRepositoryToken(Profile), useValue: profiles },
        { provide: getRepositoryToken(Community), useValue: communities },
        { provide: getRepositoryToken(Changemaker), useValue: changemakers },
        {
          provide: getRepositoryToken(CommunityMember),
          useValue: communityMembers,
        },
        { provide: getRepositoryToken(Event), useValue: events },
        { provide: getRepositoryToken(MagazineArticle), useValue: articles },
        { provide: getRepositoryToken(MagazineAuthor), useValue: authors },
        {
          provide: getRepositoryToken(ContentModeration),
          useValue: contentModeration,
        },
        { provide: getRepositoryToken(User), useValue: users },
        { provide: DataSource, useValue: dataSource },
        LandingMemberPhotoService,
        { provide: StorageService, useValue: storage },
      ],
    }).compile();
    service = module.get(LandingService);
  });

  describe('getPublicFeatures', () => {
    it('returns joinedThisMonth from the user count', async () => {
      users.count.mockResolvedValue(14);

      const result = await service.getPublicFeatures();

      expect(result.joinedThisMonth).toBe(14);
    });

    it('counts only active human accounts created in the last 30 days', async () => {
      const thirtyDaysInMilliseconds = 30 * 24 * 60 * 60 * 1000;
      const expectedLowerBound = Date.now() - thirtyDaysInMilliseconds;

      await service.getPublicFeatures();

      expect(users.count).toHaveBeenCalledTimes(1);
      const countCalls = users.count.mock.calls as [
        {
          where: {
            status: UserStatus;
            isSystem: boolean;
            createdAt: FindOperator<Date>;
          };
        },
      ][];
      const firstCountCall = countCalls[0];
      if (!firstCountCall) {
        throw new Error('users.count was not called');
      }
      const { where } = firstCountCall[0];
      expect(where.status).toBe(UserStatus.Active);
      expect(where.isSystem).toBe(false);
      expect(where.createdAt.type).toBe('moreThanOrEqual');
      const lowerBound = where.createdAt.value;
      expect(Math.abs(lowerBound.getTime() - expectedLowerBound)).toBeLessThan(
        60 * 1000,
      );
    });

    it('returns 0 when nobody joined', async () => {
      users.count.mockResolvedValue(0);

      const result = await service.getPublicFeatures();

      expect(result.joinedThisMonth).toBe(0);
    });

    it('drops a featured member whose profile visibility is Network', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Member) return [];
          return [
            makeFeature({ id: 'f-open', targetId: 'p-open', position: 0 }),
            makeFeature({
              id: 'f-network',
              targetId: 'p-network',
              position: 1,
            }),
          ];
        },
      );
      profiles.find.mockResolvedValue([
        makeProfile({ userId: 'p-open', slug: 'open-member' }),
        makeProfile({
          userId: 'p-network',
          slug: 'network-member',
          visibility: ProfileVisibility.Network,
        }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.members.map((member) => member.slug)).toEqual([
        'open-member',
      ]);
    });

    it('drops a featured member who revoked featuredConsent', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Member) return [];
          return [makeFeature({ id: 'f-1', targetId: 'p-1', position: 0 })];
        },
      );
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'p-1',
          slug: 'no-consent',
          featuredConsent: false,
        }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.members).toEqual([]);
    });

    it('drops a community that is not AccessTier.Public', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Community) return [];
          return [
            makeFeature({
              id: 'f-public',
              section: LandingSection.Community,
              targetId: 'c-public',
              position: 0,
              copy: { blurb: 'welcoming' },
            }),
            makeFeature({
              id: 'f-request',
              section: LandingSection.Community,
              targetId: 'c-request',
              position: 1,
              copy: { blurb: 'request only' },
            }),
          ];
        },
      );
      communities.find.mockResolvedValue([
        makeCommunity({ id: 'c-public', slug: 'public-community' }),
        makeCommunity({
          id: 'c-request',
          slug: 'request-community',
          accessTier: AccessTier.Request,
        }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.communities.map((community) => community.slug)).toEqual([
        'public-community',
      ]);
    });

    it('drops a featured community that is a space (has a parentId)', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Community) return [];
          return [
            makeFeature({
              id: 'f-top-level',
              section: LandingSection.Community,
              targetId: 'c-top-level',
              position: 0,
              copy: { blurb: 'a real top-level community' },
            }),
            makeFeature({
              id: 'f-space',
              section: LandingSection.Community,
              targetId: 'c-space',
              position: 1,
              copy: { blurb: 'a space inside another community' },
            }),
          ];
        },
      );
      communities.find.mockResolvedValue([
        makeCommunity({ id: 'c-top-level', slug: 'top-level-community' }),
        makeCommunity({
          id: 'c-space',
          slug: 'a-space',
          parentId: 'c-top-level',
        }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.communities.map((community) => community.slug)).toEqual([
        'top-level-community',
      ]);
    });

    it('drops a featured community that is unlisted or taken down by slug or id', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Community) return [];
          return ['c-listed', 'c-unlisted', 'c-slug-down', 'c-id-down'].map(
            (targetId, position) =>
              makeFeature({
                id: `f-${targetId}`,
                section: LandingSection.Community,
                targetId,
                position,
                copy: { blurb: 'a community' },
              }),
          );
        },
      );
      communities.find.mockResolvedValue([
        makeCommunity({ id: 'c-listed', slug: 'listed-community' }),
        makeCommunity({
          id: 'c-unlisted',
          slug: 'unlisted-community',
          isPubliclyListed: false,
        }),
        makeCommunity({ id: 'c-slug-down', slug: 'slug-down-community' }),
        makeCommunity({ id: 'c-id-down', slug: 'id-down-community' }),
      ]);
      contentModeration.find.mockResolvedValue([
        {
          subjectId: 'slug-down-community',
          hiddenAt: new Date(),
          removedAt: null,
        },
        { subjectId: 'c-id-down', hiddenAt: null, removedAt: new Date() },
      ]);

      const result = await service.getPublicFeatures();

      expect(result.communities.map((community) => community.slug)).toEqual([
        'listed-community',
      ]);
      expect(contentModeration.find).toHaveBeenCalledTimes(1);
      const [moderationQuery] = contentModeration.find.mock.calls[0] as [
        { where: { subjectType: string } },
      ];
      expect(moderationQuery.where.subjectType).toBe('community');
    });

    it('drops a changemaker that is not Published', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Changemaker) return [];
          return [
            makeFeature({
              id: 'f-published',
              section: LandingSection.Changemaker,
              targetId: 'cm-published',
              position: 0,
              copy: { cause: 'Housing', blurb: 'Fights for housing.' },
            }),
            makeFeature({
              id: 'f-draft',
              section: LandingSection.Changemaker,
              targetId: 'cm-draft',
              position: 1,
              copy: { cause: 'Health', blurb: 'Fights for health.' },
            }),
          ];
        },
      );
      changemakers.find.mockResolvedValue([
        makeChangemaker({ id: 'cm-published', slug: 'published-changemaker' }),
        makeChangemaker({
          id: 'cm-draft',
          slug: 'draft-changemaker',
          status: ChangemakerStatus.Draft,
        }),
      ]);

      const result = await service.getPublicFeatures();

      expect(
        result.changemakers.map((changemaker) => changemaker.slug),
      ).toEqual(['published-changemaker']);
    });

    it('orders survivors by position ascending within each section', async () => {
      // Simulates what `IDX_landing_feature_section_active_position` already
      // guarantees at the DB layer (`ORDER BY position ASC`): the service
      // must preserve that order through filtering, with no re-sorting or
      // shuffling afterward.
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Member) return [];
          return [
            makeFeature({ id: 'f-a', targetId: 'p-a', position: 0 }),
            makeFeature({ id: 'f-b', targetId: 'p-b', position: 1 }),
            makeFeature({ id: 'f-c', targetId: 'p-c', position: 2 }),
          ];
        },
      );
      profiles.find.mockResolvedValue([
        makeProfile({ userId: 'p-a', slug: 'member-a' }),
        makeProfile({ userId: 'p-b', slug: 'member-b' }),
        makeProfile({ userId: 'p-c', slug: 'member-c' }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.members.map((member) => member.slug)).toEqual([
        'member-a',
        'member-b',
        'member-c',
      ]);
    });

    it('roster faces skip private, hidden and suspended members', async () => {
      // The ranked subquery itself does the skipping in Postgres; this spec
      // runs against a mocked `dataSource.query`, so the assertion checks the
      // generated SQL text carries the join and every filter, mirroring how
      // `isPublicFace`'s SQL twin is meant to read.
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Community) return [];
          return [
            makeFeature({
              id: 'f-c',
              section: LandingSection.Community,
              targetId: 'c-1',
              position: 0,
              copy: { blurb: 'a community' },
            }),
          ];
        },
      );
      communities.find.mockResolvedValue([makeCommunity({ id: 'c-1' })]);

      await service.getPublicFeatures();

      expect(dataSource.query).toHaveBeenCalledTimes(1);
      const [sql, params] = dataSource.query.mock.calls[0] as [
        string,
        unknown[],
      ];
      expect(sql).toContain('JOIN users u ON u.id = m.user_id');
      expect(sql).toContain('u.status = $3');
      expect(sql).toContain(`p.visibility = 'open'`);
      expect(sql).toContain(
        '(p.hidden_until IS NULL OR p.hidden_until <= now())',
      );
      expect(params[0]).toEqual(['c-1']);
      expect(params[2]).toBe(UserStatus.Active);
    });

    it('a member who hid their photo appears with a null avatar', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Community) return [];
          return [
            makeFeature({
              id: 'f-c',
              section: LandingSection.Community,
              targetId: 'c-1',
              position: 0,
              copy: { blurb: 'a community' },
            }),
          ];
        },
      );
      communities.find.mockResolvedValue([
        makeCommunity({ id: 'c-1', rosterVisible: true }),
      ]);
      dataSource.query.mockResolvedValue([
        {
          communityId: 'c-1',
          firstName: 'Hidden',
          lastName: 'Photo',
          avatarUrl: 'avatar-key.jpg',
          photoVisible: false,
        },
      ]);

      const result = await service.getPublicFeatures();

      const community = result.communities[0];
      if (!community) throw new Error('expected a featured community');
      expect(community.faces).toEqual([
        { name: 'Hidden Photo', avatarUrl: null },
      ]);
    });

    it('owner face is null when the owner profile is private', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Community) return [];
          return [
            makeFeature({
              id: 'f-c',
              section: LandingSection.Community,
              targetId: 'c-1',
              position: 0,
              copy: { blurb: 'a community' },
            }),
          ];
        },
      );
      communities.find.mockResolvedValue([
        makeCommunity({ id: 'c-1', ownerId: 'owner-1' }),
      ]);
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'owner-1',
          slug: 'the-owner',
          visibility: ProfileVisibility.Network,
        }),
      ]);

      const result = await service.getPublicFeatures();

      const community = result.communities[0];
      if (!community) throw new Error('expected a featured community');
      expect(community.owner).toBeNull();
    });

    it('a public, active owner renders by name with no avatar, even with the photo visible', async () => {
      // Guards the positive path against a regression in `isPublicFace` (or
      // its wiring in `getPublicFeatures`) that would drop every owner
      // indiscriminately, well past the ones the gate is meant to catch. The
      // owner never agreed to the homepage, so the card shows initials.
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Community) return [];
          return [
            makeFeature({
              id: 'f-c',
              section: LandingSection.Community,
              targetId: 'c-1',
              position: 0,
              copy: { blurb: 'a community' },
            }),
          ];
        },
      );
      communities.find.mockResolvedValue([
        makeCommunity({ id: 'c-1', ownerId: 'owner-1' }),
      ]);
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'owner-1',
          slug: 'the-owner',
          firstName: 'Open',
          lastName: 'Owner',
          avatarUrl: 'https://example.com/owner-avatar.jpg',
          photoVisible: true,
        }),
      ]);

      const result = await service.getPublicFeatures();

      const community = result.communities[0];
      if (!community) throw new Error('expected a featured community');
      expect(community.owner).toEqual({
        name: 'Open Owner',
        avatarUrl: null,
      });
    });

    it('roster faces carry no avatar, even for a member who shows their photo', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Community) return [];
          return [
            makeFeature({
              id: 'f-c',
              section: LandingSection.Community,
              targetId: 'c-1',
              copy: { blurb: 'a community' },
            }),
          ];
        },
      );
      communities.find.mockResolvedValue([
        makeCommunity({ id: 'c-1', rosterVisible: true }),
      ]);
      dataSource.query.mockResolvedValue([
        { communityId: 'c-1', firstName: 'Shown', lastName: 'Photo' },
      ]);

      const result = await service.getPublicFeatures();

      expect(result.communities[0]?.faces).toEqual([
        { name: 'Shown Photo', avatarUrl: null },
      ]);
      const [sql] = dataSource.query.mock.calls[0] as [string];
      expect(sql).not.toContain('avatar_url');
    });

    it('a community card shows its homepage copy of the cover while the cover is unchanged', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Community) return [];
          return [
            makeFeature({
              id: 'f-c',
              section: LandingSection.Community,
              targetId: 'c-1',
              copy: {
                blurb: 'a community',
                imageKey: STORED_LANDING_KEY,
                imageSourceKey: COMMUNITY_COVER_KEY,
              },
            }),
            makeFeature({
              id: 'f-c-stale',
              section: LandingSection.Community,
              targetId: 'c-2',
              position: 1,
              copy: {
                imageKey: STORED_LANDING_KEY,
                imageSourceKey: 'community-covers/old.webp',
              },
            }),
          ];
        },
      );
      communities.find.mockResolvedValue([
        makeCommunity({ id: 'c-1', coverImageUrl: COMMUNITY_COVER_KEY }),
        makeCommunity({
          id: 'c-2',
          slug: 'changed-cover',
          coverImageUrl: COMMUNITY_COVER_KEY,
        }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.communities.map((card) => card.coverImageUrl)).toEqual([
        `${API_BASE_URL}/files/${STORED_LANDING_KEY}`,
        null,
      ]);
    });

    it('a featured member with the photo off ships a null avatar', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Member) return [];
          return [makeFeature({ id: 'f-1', targetId: 'p-1', position: 0 })];
        },
      );
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'p-1',
          slug: 'photo-off-member',
          avatarUrl: 'avatar-key.jpg',
          photoVisible: false,
        }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.members).toHaveLength(1);
      const member = result.members[0];
      if (!member) throw new Error('expected a featured member');
      expect(member.avatarUrl).toBeNull();
    });

    it('a suspended featured member is dropped', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Member) return [];
          return [makeFeature({ id: 'f-1', targetId: 'p-1', position: 0 })];
        },
      );
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'p-1',
          slug: 'suspended-member',
          user: makeUser({ id: 'p-1', status: UserStatus.Suspended }),
        }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.members).toEqual([]);
    });

    it('keeps only public, published, upcoming gatherings that are not taken down', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Gathering) return [];
          return [
            'e-open',
            'e-members',
            'e-invite',
            'e-community',
            'e-cancelled',
            'e-draft',
            'e-ended',
            'e-taken-down',
            'e-deleted',
          ].map((targetId, position) =>
            makeFeature({
              id: `f-${targetId}`,
              section: LandingSection.Gathering,
              targetId,
              position,
              copy: {},
            }),
          );
        },
      );
      events.find.mockResolvedValue([
        makeEvent({ id: 'e-open', slug: 'open-gathering' }),
        makeEvent({
          id: 'e-members',
          slug: 'members-gathering',
          visibility: EventVisibility.Members,
        }),
        makeEvent({
          id: 'e-invite',
          slug: 'invite-gathering',
          visibility: EventVisibility.InviteOnly,
        }),
        makeEvent({
          id: 'e-community',
          slug: 'community-gathering',
          visibility: EventVisibility.Community,
        }),
        makeEvent({
          id: 'e-cancelled',
          slug: 'cancelled-gathering',
          status: EventStatus.Cancelled,
        }),
        makeEvent({
          id: 'e-draft',
          slug: 'draft-gathering',
          status: EventStatus.Draft,
        }),
        makeEvent({
          id: 'e-ended',
          slug: 'ended-gathering',
          startAt: new Date(Date.now() - 2 * ONE_DAY_MS),
          endAt: new Date(Date.now() - ONE_DAY_MS),
        }),
        makeEvent({ id: 'e-taken-down', slug: 'taken-down-gathering' }),
      ]);
      contentModeration.find.mockResolvedValue([
        { subjectId: 'e-taken-down', hiddenAt: new Date(), removedAt: null },
      ]);

      const result = await service.getPublicFeatures();

      expect(result.gatherings.map((gathering) => gathering.slug)).toEqual([
        'open-gathering',
      ]);
      // Batched: one entity query and one moderation query for the section.
      expect(events.find).toHaveBeenCalledTimes(1);
      expect(contentModeration.find).toHaveBeenCalledTimes(1);
    });

    // F47: the homepage is read signed out, so a space's public event never
    // shows; an event a top-level community leads still does.
    it("drops a space's public gathering and keeps a top-level community's", async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Gathering) return [];
          return ['e-space', 'e-top-level'].map((targetId, position) =>
            makeFeature({
              id: `f-${targetId}`,
              section: LandingSection.Gathering,
              targetId,
              position,
              copy: {},
            }),
          );
        },
      );
      events.find.mockResolvedValue([
        makeEvent({
          id: 'e-space',
          slug: 'space-gathering',
          communityId: 'space-1',
        }),
        makeEvent({
          id: 'e-top-level',
          slug: 'top-level-gathering',
          communityId: 'parent-1',
        }),
      ]);
      communities.find.mockResolvedValue([
        { id: 'space-1', parentId: 'parent-1' },
      ]);

      const result = await service.getPublicFeatures();

      expect(result.gatherings.map((gathering) => gathering.slug)).toEqual([
        'top-level-gathering',
      ]);
      // One community read for the whole section.
      expect(communities.find).toHaveBeenCalledTimes(1);
    });

    it('keeps a gathering that has started and is still running', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Gathering) return [];
          return [
            makeFeature({
              section: LandingSection.Gathering,
              targetId: 'e-running',
              copy: {},
            }),
          ];
        },
      );
      events.find.mockResolvedValue([
        makeEvent({
          id: 'e-running',
          slug: 'running-gathering',
          startAt: new Date(Date.now() - ONE_DAY_MS),
          endAt: new Date(Date.now() + ONE_DAY_MS),
        }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.gatherings.map((gathering) => gathering.slug)).toEqual([
        'running-gathering',
      ]);
    });

    it('a public gathering card carries the area only, with no address, venue, host or attendees', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Gathering) return [];
          return [
            makeFeature({
              id: 'f-gathering',
              section: LandingSection.Gathering,
              targetId: 'e-1',
              copy: { blurb: 'Editor pick' },
            }),
          ];
        },
      );
      const startAt = new Date(Date.now() + ONE_DAY_MS);
      events.find.mockResolvedValue([
        makeEvent({ id: 'e-1', slug: 'supper-club', startAt }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.gatherings).toEqual([
        {
          id: 'f-gathering',
          slug: 'supper-club',
          title: 'Some Gathering',
          startAt: startAt.toISOString(),
          timezone: 'Europe/Lisbon',
          area: 'Arroios',
          isOnline: false,
          coverImageUrl: null,
          blurb: 'Editor pick',
        },
      ]);
    });

    it("a gathering card never emits the gathering's own cover key", async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Gathering) return [];
          return [
            makeFeature({
              id: 'f-no-copy',
              section: LandingSection.Gathering,
              targetId: 'e-1',
              copy: {},
            }),
            makeFeature({
              id: 'f-copy',
              section: LandingSection.Gathering,
              targetId: 'e-2',
              position: 1,
              copy: {
                imageKey: STORED_LANDING_KEY,
                imageSourceKey: EVENT_COVER_KEY,
              },
            }),
          ];
        },
      );
      events.find.mockResolvedValue([
        makeEvent({ id: 'e-1', coverImageUrl: EVENT_COVER_KEY }),
        makeEvent({ id: 'e-2', coverImageUrl: EVENT_COVER_KEY }),
      ]);

      const result = await service.getPublicFeatures();

      expect(result.gatherings.map((card) => card.coverImageUrl)).toEqual([
        null,
        `${API_BASE_URL}/files/${STORED_LANDING_KEY}`,
      ]);
    });

    it('keeps only published stories and credits the byline as printed', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Story) return [];
          return ['a-live', 'a-draft', 'a-scheduled', 'a-deleted'].map(
            (targetId, position) =>
              makeFeature({
                id: `f-${targetId}`,
                section: LandingSection.Story,
                targetId,
                position,
                copy: {},
              }),
          );
        },
      );
      articles.find.mockResolvedValue([
        makeArticle({ id: 'a-live', slug: 'live-story' }),
        makeArticle({ id: 'a-draft', slug: 'draft-story', publishedAt: null }),
        makeArticle({
          id: 'a-scheduled',
          slug: 'scheduled-story',
          publishedAt: new Date(Date.now() + ONE_DAY_MS),
        }),
      ]);
      authors.find.mockResolvedValue([makeAuthor({ name: 'Inês Duarte' })]);

      const result = await service.getPublicFeatures();

      expect(result.stories).toEqual([
        {
          id: 'f-a-live',
          slug: 'live-story',
          title: 'Some Story',
          dek: 'A short dek',
          coverImageUrl: null,
          authorName: 'Inês Duarte',
          readMinutes: 6,
          blurb: null,
        },
      ]);
      // Batched: one article query and one byline query for the section.
      expect(articles.find).toHaveBeenCalledTimes(1);
      expect(authors.find).toHaveBeenCalledTimes(1);
    });
  });

  describe('createFeature', () => {
    it('rejects an ineligible member target with BadRequestException', async () => {
      profiles.findOne.mockResolvedValue(
        makeProfile({ userId: 'p-1', visibility: ProfileVisibility.Network }),
      );

      const refusal = await refusalOf(
        service.createFeature('admin-1', {
          section: LandingSection.Member,
          targetId: 'p-1',
          copy: { quote: 'Hello' },
        }),
        BadRequestException,
      );
      expect(refusal).toMatchObject({
        code: 'landing_target_ineligible',
        hiddenReason: 'went_private',
      });
      // Ineligibility is caught before the position-assigning transaction is
      // ever opened.
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('rejects a book club target with BadRequestException', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({
          id: 'c-book-club',
          accessTier: AccessTier.Public,
          archivedAt: null,
          parentId: null,
          kind: CommunityKind.BookClub,
        }),
      );

      const refusal = await refusalOf(
        service.createFeature('admin-1', {
          section: LandingSection.Community,
          targetId: 'c-book-club',
          copy: {},
        }),
        BadRequestException,
      );
      expect(refusal.code).toBe('landing_target_ineligible');
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('rejects a community a moderator took down', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ id: 'c-1', slug: 'taken-down-community' }),
      );
      contentModeration.find.mockResolvedValue([
        {
          subjectId: 'taken-down-community',
          hiddenAt: new Date(),
          removedAt: null,
        },
      ]);

      const refusal = await refusalOf(
        service.createFeature('admin-1', {
          section: LandingSection.Community,
          targetId: 'c-1',
          copy: {},
        }),
        BadRequestException,
      );
      expect(refusal).toMatchObject({
        code: 'landing_target_ineligible',
        hiddenReason: 'not_public',
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('rejects an unlisted community', async () => {
      communities.findOne.mockResolvedValue(
        makeCommunity({ id: 'c-1', isPubliclyListed: false }),
      );

      const refusal = await refusalOf(
        service.createFeature('admin-1', {
          section: LandingSection.Community,
          targetId: 'c-1',
          copy: {},
        }),
        BadRequestException,
      );
      expect(refusal).toMatchObject({
        code: 'landing_target_ineligible',
        hiddenReason: 'not_public',
      });
    });

    it('rejects a duplicate (section, target) as a ConflictException', async () => {
      profiles.findOne.mockResolvedValue(makeProfile({ userId: 'p-1' }));
      const uniqueViolation = Object.assign(new Error('duplicate key'), {
        driverError: {
          code: '23505',
          constraint: 'UQ_landing_feature_section_target',
        },
      });
      manager.save.mockRejectedValue(uniqueViolation);

      const refusal = await refusalOf(
        service.createFeature('admin-1', {
          section: LandingSection.Member,
          targetId: 'p-1',
          copy: { quote: 'Hello' },
        }),
        ConflictException,
      );
      expect(refusal.code).toBe('landing_target_already_featured');
    });

    it('assigns position = current max + 1 within the section', async () => {
      profiles.findOne.mockResolvedValue(makeProfile({ userId: 'p-1' }));
      // The transactional manager issues two `createQueryBuilder` calls: the
      // section-row lock (`getMany`, irrelevant here, defaults to `[]`) and
      // the `MAX(position)` read, both served by fresh stubs off the same
      // implementation, so both see the same `maxPosition`.
      manager.createQueryBuilder.mockImplementation(() => {
        const qb = qbStub();
        qb.getRawOne!.mockResolvedValue({ maxPosition: '3' });
        return qb;
      });

      const created = await service.createFeature('admin-1', {
        section: LandingSection.Member,
        targetId: 'p-1',
        copy: { quote: 'Hello' },
      });

      expect(created.position).toBe(4);
      expect(manager.save).toHaveBeenCalledWith(
        expect.objectContaining({ position: 4 }),
      );
      expect(manager.insert).toHaveBeenCalledWith(
        ModAuditLog,
        expect.objectContaining({
          actorId: 'admin-1',
          action: 'landing_feature_created',
          targetUserId: 'p-1',
        }),
      );
    });

    it("copies the member's avatar to a homepage photo when the slot is created", async () => {
      profiles.findOne.mockResolvedValue(
        makeProfile({
          userId: 'p-1',
          avatarUrl: PROFILE_AVATAR_KEY,
          photoFraming: STORED_FRAMING,
        }),
      );

      const created = await service.createFeature('admin-1', {
        section: LandingSection.Member,
        targetId: 'p-1',
        copy: { quote: 'Hello' },
      });

      expect(storage.copyObjectToHomepageLandingScope).toHaveBeenCalledWith(
        PROFILE_AVATAR_KEY,
      );
      const [savedFeature] = manager.save.mock.calls.at(-1) as [LandingFeature];
      const savedCopy = savedFeature.copy as LandingMemberCopy;
      expect(savedCopy).toEqual({
        quote: 'Hello',
        photoKey: FRESH_LANDING_KEY,
        photoSource: 'avatar',
        photoSourceKey: PROFILE_AVATAR_KEY,
        photoConsentedAt: savedCopy.photoConsentedAt,
        photoConsentedBy: 'admin-1',
        photoFraming: STORED_FRAMING,
        photoFramedKey: FRESH_LANDING_KEY,
      });
      expect(created.copy).toEqual({ quote: 'Hello' });
      expect(created.memberOverrides).toMatchObject({
        hasLandingPhoto: true,
        photoSource: 'avatar',
        landingPhotoUrl: `${API_BASE_URL}/files/${FRESH_LANDING_KEY}`,
        photoFraming: STORED_FRAMING,
      });
    });

    it('records an external avatar with no copy, and the slot shows that URL', async () => {
      profiles.findOne.mockResolvedValue(
        makeProfile({ userId: 'p-1', avatarUrl: GOOGLE_AVATAR_URL }),
      );

      const created = await service.createFeature('admin-1', {
        section: LandingSection.Member,
        targetId: 'p-1',
        copy: { quote: 'Hello' },
      });

      expect(storage.copyObjectToHomepageLandingScope).not.toHaveBeenCalled();
      const [savedFeature] = manager.save.mock.calls.at(-1) as [LandingFeature];
      expect(savedFeature.copy).toEqual({
        quote: 'Hello',
        photoSource: 'avatar',
        photoSourceKey: GOOGLE_AVATAR_URL,
      });
      expect(created.memberOverrides?.landingPhotoUrl).toBe(GOOGLE_AVATAR_URL);
    });

    it('records the avatar with no copy when its object is missing', async () => {
      profiles.findOne.mockResolvedValue(
        makeProfile({ userId: 'p-1', avatarUrl: PROFILE_AVATAR_KEY }),
      );
      storage.copyObjectToHomepageLandingScope.mockRejectedValue(
        Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' }),
      );

      await service.createFeature('admin-1', {
        section: LandingSection.Member,
        targetId: 'p-1',
        copy: { quote: 'Hello' },
      });

      const [savedFeature] = manager.save.mock.calls.at(-1) as [LandingFeature];
      expect(savedFeature.copy).toEqual({
        quote: 'Hello',
        photoSource: 'avatar',
        photoSourceKey: PROFILE_AVATAR_KEY,
      });
    });

    it('saves the slot with no photo fields when the avatar copy fails for a passing reason', async () => {
      profiles.findOne.mockResolvedValue(
        makeProfile({ userId: 'p-1', avatarUrl: PROFILE_AVATAR_KEY }),
      );
      storage.copyObjectToHomepageLandingScope.mockRejectedValue(
        Object.assign(new Error('socket hang up'), { name: 'TimeoutError' }),
      );

      await service.createFeature('admin-1', {
        section: LandingSection.Member,
        targetId: 'p-1',
        copy: { quote: 'Hello' },
      });

      const [savedFeature] = manager.save.mock.calls.at(-1) as [LandingFeature];
      expect(savedFeature.copy).toEqual({ quote: 'Hello' });
    });

    it('a duplicate create deletes the avatar copy it minted', async () => {
      profiles.findOne.mockResolvedValue(
        makeProfile({ userId: 'p-1', avatarUrl: PROFILE_AVATAR_KEY }),
      );
      manager.save.mockRejectedValue(
        Object.assign(new Error('duplicate key'), {
          driverError: {
            code: '23505',
            constraint: 'UQ_landing_feature_section_target',
          },
        }),
      );

      await refusalOf(
        service.createFeature('admin-1', {
          section: LandingSection.Member,
          targetId: 'p-1',
          copy: { quote: 'Hello' },
        }),
        ConflictException,
      );

      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(FRESH_LANDING_KEY);
    });
  });

  describe('createFeature (gatherings and stories)', () => {
    const ineligibleGatherings: Array<[string, Partial<Event>]> = [
      ['members-only', { visibility: EventVisibility.Members }],
      ['private to a network', { visibility: EventVisibility.Network }],
      ['cancelled', { status: EventStatus.Cancelled }],
      [
        'already over',
        {
          startAt: new Date(Date.now() - 2 * ONE_DAY_MS),
          endAt: new Date(Date.now() - ONE_DAY_MS),
        },
      ],
    ];

    it.each(ineligibleGatherings)(
      'rejects a gathering that is %s',
      async (_label, overrides) => {
        events.findOne.mockResolvedValue(
          makeEvent({ id: 'e-1', ...overrides }),
        );

        const refusal = await refusalOf(
          service.createFeature('admin-1', {
            section: LandingSection.Gathering,
            targetId: 'e-1',
            copy: {},
          }),
          BadRequestException,
        );
        expect(refusal.code).toBe('landing_target_ineligible');
        expect(dataSource.transaction).not.toHaveBeenCalled();
      },
    );

    it('rejects a gathering a moderator took down', async () => {
      events.findOne.mockResolvedValue(makeEvent({ id: 'e-1' }));
      contentModeration.find.mockResolvedValue([
        { subjectId: 'e-1', hiddenAt: null, removedAt: new Date() },
      ]);

      const refusal = await refusalOf(
        service.createFeature('admin-1', {
          section: LandingSection.Gathering,
          targetId: 'e-1',
          copy: {},
        }),
        BadRequestException,
      );
      expect(refusal).toMatchObject({
        code: 'landing_target_ineligible',
        hiddenReason: 'not_public',
      });
    });

    // F47: the admin hears the space is the cause.
    it("rejects a space's public gathering with the space_event reason", async () => {
      events.findOne.mockResolvedValue(
        makeEvent({ id: 'e-1', communityId: 'space-1' }),
      );
      communities.find.mockResolvedValue([
        { id: 'space-1', parentId: 'parent-1' },
      ]);

      const refusal = await refusalOf(
        service.createFeature('admin-1', {
          section: LandingSection.Gathering,
          targetId: 'e-1',
          copy: {},
        }),
        BadRequestException,
      );
      expect(refusal).toMatchObject({
        code: 'landing_target_ineligible',
        hiddenReason: 'space_event',
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('creates a feature for a public upcoming gathering', async () => {
      events.findOne.mockResolvedValue(
        makeEvent({ id: 'e-1', slug: 'supper-club' }),
      );

      const created = await service.createFeature('admin-1', {
        section: LandingSection.Gathering,
        targetId: 'e-1',
        copy: { blurb: 'Editor pick' },
      });

      expect(created.eligible).toBe(true);
      expect(created.target?.slug).toBe('supper-club');
    });

    it("copies a gathering's cover to a homepage image when the slot is created", async () => {
      events.findOne.mockResolvedValue(
        makeEvent({ id: 'e-1', coverImageUrl: EVENT_COVER_KEY }),
      );

      const created = await service.createFeature('admin-1', {
        section: LandingSection.Gathering,
        targetId: 'e-1',
        copy: { blurb: 'Editor pick' },
      });

      expect(storage.copyObjectToHomepageLandingScope).toHaveBeenCalledWith(
        EVENT_COVER_KEY,
      );
      const [savedFeature] = manager.save.mock.calls.at(-1) as [LandingFeature];
      expect(savedFeature.copy).toEqual({
        blurb: 'Editor pick',
        imageKey: FRESH_LANDING_KEY,
        imageSourceKey: EVENT_COVER_KEY,
      });
      expect(created.copy).toEqual({ blurb: 'Editor pick' });
    });

    it('rejects a story that is not published yet', async () => {
      articles.findOne.mockResolvedValue(
        makeArticle({ id: 'a-1', publishedAt: null }),
      );

      const refusal = await refusalOf(
        service.createFeature('admin-1', {
          section: LandingSection.Story,
          targetId: 'a-1',
          copy: {},
        }),
        BadRequestException,
      );
      expect(refusal).toMatchObject({
        code: 'landing_target_ineligible',
        hiddenReason: 'unpublished',
      });
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('rejects a published translation so each piece is featured once', async () => {
      articles.findOne.mockResolvedValue(
        makeArticle({ id: 'a-pt', translationOfArticleId: 'a-en' }),
      );

      const refusal = await refusalOf(
        service.createFeature('admin-1', {
          section: LandingSection.Story,
          targetId: 'a-pt',
          copy: {},
        }),
        BadRequestException,
      );
      expect(refusal.code).toBe('landing_target_ineligible');
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe('stories and translations', () => {
    it('drops a curated translation from the public read', async () => {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Story) return [];
          return ['a-en', 'a-pt'].map((targetId, position) =>
            makeFeature({
              id: `f-${targetId}`,
              section: LandingSection.Story,
              targetId,
              position,
              copy: {},
            }),
          );
        },
      );
      articles.find.mockResolvedValue([
        makeArticle({ id: 'a-en', slug: 'original-story' }),
        makeArticle({
          id: 'a-pt',
          slug: 'historia-traduzida',
          translationOfArticleId: 'a-en',
        }),
      ]);
      authors.find.mockResolvedValue([makeAuthor({})]);

      const result = await service.getPublicFeatures();

      expect(result.stories.map((story) => story.slug)).toEqual([
        'original-story',
      ]);
    });

    it('labels a curated translation not_public on the admin roster', async () => {
      landingFeatures.find.mockResolvedValue([
        makeFeature({
          id: 'f-pt',
          section: LandingSection.Story,
          targetId: 'a-pt',
          copy: {},
        }),
      ]);
      articles.find.mockResolvedValue([
        makeArticle({ id: 'a-pt', translationOfArticleId: 'a-en' }),
      ]);

      const roster = await service.listAdminFeatures(LandingSection.Story);

      expect(roster.map((row) => [row.eligible, row.hiddenReason])).toEqual([
        [false, 'not_public'],
      ]);
    });

    it('offers no book club in the homepage community picker', async () => {
      const communityQuery = qbStub();
      communities.createQueryBuilder.mockReturnValue(communityQuery);

      await service.listEligible(LandingSection.Community);

      expect(communityQuery.andWhere).toHaveBeenCalledWith(
        'community.kind = :communityKindFilter',
        { communityKindFilter: 'community' },
      );
    });

    it('offers only listed communities clear of a takedown in the homepage community picker', async () => {
      const communityQuery = qbStub();
      communities.createQueryBuilder.mockReturnValue(communityQuery);

      await service.listEligible(LandingSection.Community);

      expect(communityQuery.andWhere).toHaveBeenCalledWith(
        '"community"."is_publicly_listed" = true',
      );
      expect(communityQuery.andWhere).toHaveBeenCalledWith(
        expect.stringContaining(
          `"community_moderation"."subject_id" IN ("community"."slug", "community"."id"::text)`,
        ),
        { communitySubjectType: 'community' },
      );
    });

    it('keeps translations out of the story picker query', async () => {
      const storyQuery = qbStub();
      articles.createQueryBuilder.mockReturnValue(storyQuery);

      await service.listEligible(LandingSection.Story);

      expect(storyQuery.andWhere).toHaveBeenCalledWith(
        '"story"."translation_of_article_id" IS NULL',
      );
    });

    it('listEligible for the member section returns a null avatarUrl for a member with photoVisible false', async () => {
      const memberQuery = qbStub();
      memberQuery.getMany!.mockResolvedValue([
        makeProfile({
          userId: 'p-hidden',
          slug: 'hidden-photo',
          avatarUrl: PROFILE_AVATAR_KEY,
          photoVisible: false,
        }),
        makeProfile({
          userId: 'p-shown',
          slug: 'shown-photo',
          avatarUrl: PROFILE_AVATAR_KEY,
        }),
      ]);
      profiles.createQueryBuilder.mockReturnValue(memberQuery);

      const eligible = await service.listEligible(LandingSection.Member);

      expect(eligible.map((entity) => [entity.slug, entity.avatarUrl])).toEqual(
        [
          ['hidden-photo', null],
          ['shown-photo', `${API_BASE_URL}/files/${PROFILE_AVATAR_KEY}`],
        ],
      );
    });
  });

  describe('listAdminFeatures (gatherings)', () => {
    it('labels a cancelled gathering and an ended one with their reasons', async () => {
      landingFeatures.find.mockResolvedValue([
        makeFeature({
          id: 'f-cancelled',
          section: LandingSection.Gathering,
          targetId: 'e-cancelled',
          copy: {},
        }),
        makeFeature({
          id: 'f-ended',
          section: LandingSection.Gathering,
          targetId: 'e-ended',
          copy: {},
        }),
      ]);
      events.find.mockResolvedValue([
        makeEvent({ id: 'e-cancelled', status: EventStatus.Cancelled }),
        makeEvent({
          id: 'e-ended',
          startAt: new Date(Date.now() - ONE_DAY_MS),
        }),
      ]);

      const rows = await service.listAdminFeatures(LandingSection.Gathering);

      expect(rows.map((row) => [row.eligible, row.hiddenReason])).toEqual([
        [false, 'cancelled'],
        [false, 'ended'],
      ]);
    });

    it('labels a featured gathering whose lead is a space with space_event (F47)', async () => {
      landingFeatures.find.mockResolvedValue([
        makeFeature({
          id: 'f-space',
          section: LandingSection.Gathering,
          targetId: 'e-space',
          copy: {},
        }),
      ]);
      events.find.mockResolvedValue([
        makeEvent({ id: 'e-space', communityId: 'space-1' }),
      ]);
      communities.find.mockResolvedValue([
        { id: 'space-1', parentId: 'parent-1' },
      ]);

      const rows = await service.listAdminFeatures(LandingSection.Gathering);

      expect(rows.map((row) => [row.eligible, row.hiddenReason])).toEqual([
        [false, 'space_event'],
      ]);
    });
  });

  describe('reorderFeatures', () => {
    it('rewrites positions to contiguous 0..n-1 in the given id order', async () => {
      const featuresStore: LandingFeature[] = [
        makeFeature({
          id: 'f-a',
          section: LandingSection.Community,
          targetId: 'c-a',
          position: 5,
        }),
        makeFeature({
          id: 'f-b',
          section: LandingSection.Community,
          targetId: 'c-b',
          position: 6,
        }),
        makeFeature({
          id: 'f-c',
          section: LandingSection.Community,
          targetId: 'c-c',
          position: 7,
        }),
      ];
      // `listAdminFeatures` re-reads the section via the outer `landingFeatures`
      // repo AFTER the transaction commits, kept in sync with the same
      // `featuresStore` the transactional lock/update below mutate.
      landingFeatures.find.mockImplementation(
        ({
          where,
          order,
        }: {
          where: { section: LandingSection };
          order?: { position: 'ASC' };
        }) => {
          const rows = featuresStore.filter(
            (feature) => feature.section === where.section,
          );
          return order?.position === 'ASC'
            ? [...rows].sort((a, b) => a.position - b.position)
            : rows;
        },
      );
      // The in-transaction lock+validate read (`manager.createQueryBuilder(...)
      // .getMany()`) reads from the same store.
      manager.createQueryBuilder.mockImplementation(() => {
        const qb = qbStub();
        qb.getMany = jest
          .fn()
          .mockImplementation(() =>
            Promise.resolve(
              featuresStore.filter(
                (feature) => feature.section === LandingSection.Community,
              ),
            ),
          );
        return qb;
      });
      const updateSpy = jest.fn(
        (
          _entity: unknown,
          criteria: { id: string },
          partial: Partial<LandingFeature>,
        ) => {
          const row = featuresStore.find(
            (feature) => feature.id === criteria.id,
          );
          if (row) Object.assign(row, partial);
        },
      );
      manager.update = updateSpy;
      communities.find.mockResolvedValue([
        makeCommunity({ id: 'c-a', slug: 'community-a' }),
        makeCommunity({ id: 'c-b', slug: 'community-b' }),
        makeCommunity({ id: 'c-c', slug: 'community-c' }),
      ]);

      const result = await service.reorderFeatures(
        {
          section: LandingSection.Community,
          orderedIds: ['f-c', 'f-a', 'f-b'],
        },
        STAFF_USER_ID,
      );

      expect(updateSpy).toHaveBeenCalledTimes(3);
      expect(manager.insert).toHaveBeenCalledWith(
        ModAuditLog,
        expect.objectContaining({
          actorId: STAFF_USER_ID,
          action: 'landing_features_reordered',
          targetUserId: null,
          note: 'section=community order=f-c,f-a,f-b',
        }),
      );
      expect(result.map((feature) => feature.id)).toEqual([
        'f-c',
        'f-a',
        'f-b',
      ]);
      expect(result.map((feature) => feature.position)).toEqual([0, 1, 2]);
    });

    it("rejects when orderedIds does not match the section's current feature ids", async () => {
      // Validation now happens INSIDE the transaction (under the row lock),
      // so the read it validates against comes from `manager`, the
      // transactional handle used throughout this test.
      manager.createQueryBuilder.mockImplementation(() => {
        const qb = qbStub();
        qb.getMany = jest
          .fn()
          .mockResolvedValue([
            makeFeature({ id: 'f-a', section: LandingSection.Community }),
            makeFeature({ id: 'f-b', section: LandingSection.Community }),
          ]);
        return qb;
      });

      const refusal = await refusalOf(
        service.reorderFeatures(
          {
            section: LandingSection.Community,
            orderedIds: ['f-a'], // missing f-b
          },
          STAFF_USER_ID,
        ),
        BadRequestException,
      );
      expect(refusal.code).toBe('landing_order_mismatch');
      // The transaction DOES open (the lock+validate read happens inside it),
      // it just never reaches the position-rewrite loop.
      expect(dataSource.transaction).toHaveBeenCalled();
      expect(manager.update).not.toHaveBeenCalled();
      expect(manager.insert).not.toHaveBeenCalled();
    });
  });

  describe('member slot homepage overrides (public read)', () => {
    function featureMember(copy: LandingMemberCopy, profile: Profile) {
      landingFeatures.find.mockImplementation(
        ({ where }: { where: { section: LandingSection } }) => {
          if (where.section !== LandingSection.Member) return [];
          return [makeFeature({ id: 'f-1', targetId: 'p-1', copy })];
        },
      );
      profiles.find.mockResolvedValue([profile]);
    }

    it('getPublicFeatures returns the subtitle override as the tagline', async () => {
      featureMember(
        { quote: 'Real words', subtitle: 'Poet and dinner host' },
        makeProfile({ userId: 'p-1', tagline: 'Profile tagline' }),
      );

      const result = await service.getPublicFeatures();

      expect(result.members[0]?.tagline).toBe('Poet and dinner host');
    });

    it('getPublicFeatures returns the landing photo URL and its framing', async () => {
      featureMember(
        {
          quote: 'Real words',
          photoKey: STORED_LANDING_KEY,
          photoFraming: STORED_FRAMING,
          photoFramedKey: STORED_LANDING_KEY,
        },
        makeProfile({ userId: 'p-1', avatarUrl: PROFILE_AVATAR_KEY }),
      );

      const result = await service.getPublicFeatures();

      expect(result.members[0]?.avatarUrl).toBe(
        `${API_BASE_URL}/files/${STORED_LANDING_KEY}`,
      );
      expect(result.members[0]?.photoFraming).toEqual(STORED_FRAMING);
    });

    it('getPublicFeatures returns a null avatarUrl and null photoFraming when the member hid their photo, even with a landing photo', async () => {
      featureMember(
        {
          quote: 'Real words',
          photoKey: STORED_LANDING_KEY,
          photoFraming: STORED_FRAMING,
          photoFramedKey: STORED_LANDING_KEY,
        },
        makeProfile({
          userId: 'p-1',
          avatarUrl: PROFILE_AVATAR_KEY,
          photoVisible: false,
        }),
      );

      const result = await service.getPublicFeatures();

      expect(result.members).toHaveLength(1);
      expect(result.members[0]?.avatarUrl).toBeNull();
      expect(result.members[0]?.photoFraming).toBeNull();
    });

    it("getPublicFeatures never falls back to the profile's private avatar key", async () => {
      featureMember(
        {
          quote: 'Real words',
          photoFraming: STORED_FRAMING,
          photoFramedKey: PROFILE_AVATAR_KEY,
        },
        makeProfile({ userId: 'p-1', avatarUrl: PROFILE_AVATAR_KEY }),
      );

      const result = await service.getPublicFeatures();

      expect(result.members).toHaveLength(1);
      expect(result.members[0]?.avatarUrl).toBeNull();
      expect(result.members[0]?.photoFraming).toBeNull();
      expect(JSON.stringify(result)).not.toContain(PROFILE_AVATAR_KEY);
    });

    it('getPublicFeatures shows the avatar copy while the profile still stores the avatar it was made from', async () => {
      featureMember(
        {
          quote: 'Real words',
          photoKey: STORED_LANDING_KEY,
          photoSource: 'avatar',
          photoSourceKey: PROFILE_AVATAR_KEY,
          photoFraming: STORED_FRAMING,
          photoFramedKey: STORED_LANDING_KEY,
        },
        makeProfile({ userId: 'p-1', avatarUrl: PROFILE_AVATAR_KEY }),
      );

      const result = await service.getPublicFeatures();

      expect(result.members[0]?.avatarUrl).toBe(
        `${API_BASE_URL}/files/${STORED_LANDING_KEY}`,
      );
      expect(result.members[0]?.photoFraming).toEqual(STORED_FRAMING);
    });

    it('getPublicFeatures shows no photo once the member changed the avatar the copy was made from', async () => {
      featureMember(
        {
          quote: 'Real words',
          photoKey: STORED_LANDING_KEY,
          photoSource: 'avatar',
          photoSourceKey: PROFILE_AVATAR_KEY,
        },
        makeProfile({
          userId: 'p-1',
          avatarUrl:
            'avatars/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/dddddddd-dddd-4ddd-8ddd-dddddddddddd.webp',
        }),
      );

      const result = await service.getPublicFeatures();

      expect(result.members[0]?.avatarUrl).toBeNull();
    });

    it('getPublicFeatures emits an external Google avatar as it is', async () => {
      featureMember(
        { quote: 'Real words' },
        makeProfile({ userId: 'p-1', avatarUrl: GOOGLE_AVATAR_URL }),
      );

      const result = await service.getPublicFeatures();

      expect(result.members[0]?.avatarUrl).toBe(GOOGLE_AVATAR_URL);
    });
  });

  describe('member slot homepage overrides (admin read)', () => {
    const storedCopy: LandingMemberCopy = {
      quote: 'Real words',
      subtitle: 'Poet and dinner host',
      photoKey: STORED_LANDING_KEY,
      photoConsentedAt: '2026-12-01T10:00:00.000Z',
      photoConsentedBy: STAFF_USER_ID,
      photoFraming: STORED_FRAMING,
      photoFramedKey: STORED_LANDING_KEY,
    };

    it('listAdminFeatures returns member copy with only quote and subtitle', async () => {
      landingFeatures.find.mockResolvedValue([
        makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }),
      ]);
      profiles.find.mockResolvedValue([makeProfile({ userId: 'p-1' })]);

      const [row] = await service.listAdminFeatures(LandingSection.Member);

      expect(row?.copy).toEqual({
        quote: 'Real words',
        subtitle: 'Poet and dinner host',
      });
      for (const serverField of [
        'photoKey',
        'photoConsentedAt',
        'photoConsentedBy',
        'photoFraming',
        'photoFramedKey',
      ]) {
        expect(row?.copy).not.toHaveProperty(serverField);
      }
      expect(row?.memberOverrides).toMatchObject({
        subtitle: 'Poet and dinner host',
        hasLandingPhoto: true,
        photoSource: 'staff',
        landingPhotoUrl: `${API_BASE_URL}/files/${STORED_LANDING_KEY}`,
        photoFraming: STORED_FRAMING,
      });
    });

    it('listAdminFeatures names an avatar copy as the profile photo source', async () => {
      landingFeatures.find.mockResolvedValue([
        makeFeature({
          id: 'f-1',
          targetId: 'p-1',
          copy: {
            quote: 'Real words',
            photoKey: STORED_LANDING_KEY,
            photoSource: 'avatar',
            photoSourceKey: PROFILE_AVATAR_KEY,
          },
        }),
      ]);
      profiles.find.mockResolvedValue([
        makeProfile({ userId: 'p-1', avatarUrl: PROFILE_AVATAR_KEY }),
      ]);

      const [row] = await service.listAdminFeatures(LandingSection.Member);

      expect(row?.copy).toEqual({ quote: 'Real words' });
      expect(row?.memberOverrides).toMatchObject({
        hasLandingPhoto: true,
        photoSource: 'avatar',
        landingPhotoUrl: `${API_BASE_URL}/files/${STORED_LANDING_KEY}`,
      });
    });

    it('listAdminFeatures keeps the server image fields of a community slot out of its copy', async () => {
      landingFeatures.find.mockResolvedValue([
        makeFeature({
          id: 'f-c',
          section: LandingSection.Community,
          targetId: 'c-1',
          copy: {
            blurb: 'a community',
            imageKey: STORED_LANDING_KEY,
            imageSourceKey: COMMUNITY_COVER_KEY,
          },
        }),
      ]);
      communities.find.mockResolvedValue([makeCommunity({ id: 'c-1' })]);

      const [row] = await service.listAdminFeatures(LandingSection.Community);

      expect(row?.copy).toEqual({ blurb: 'a community' });
    });

    it('listAdminFeatures fills memberOverrides with isProfilePhotoHidden and a null landingPhotoUrl for a hidden photo', async () => {
      landingFeatures.find.mockResolvedValue([
        makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }),
      ]);
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'p-1',
          tagline: 'Profile tagline',
          avatarUrl: PROFILE_AVATAR_KEY,
          photoVisible: false,
        }),
      ]);

      const [row] = await service.listAdminFeatures(LandingSection.Member);

      expect(row?.memberOverrides).toEqual({
        profileTagline: 'Profile tagline',
        profileAvatarUrl: null,
        isProfilePhotoHidden: true,
        subtitle: 'Poet and dinner host',
        hasLandingPhoto: true,
        photoSource: 'staff',
        landingPhotoUrl: null,
        photoFraming: null,
      });
      // The staff roster honours "Show your photo" too.
      expect(row?.target?.avatarUrl).toBeNull();
    });

    it('listAdminFeatures returns a null landingPhotoUrl while the member is ineligible', async () => {
      landingFeatures.find.mockResolvedValue([
        makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }),
      ]);
      profiles.find.mockResolvedValue([
        makeProfile({
          userId: 'p-1',
          avatarUrl: PROFILE_AVATAR_KEY,
          featuredConsent: false,
        }),
      ]);

      const [row] = await service.listAdminFeatures(LandingSection.Member);

      expect(row?.eligible).toBe(false);
      expect(row?.memberOverrides).toMatchObject({
        profileAvatarUrl: `${API_BASE_URL}/files/${PROFILE_AVATAR_KEY}`,
        hasLandingPhoto: true,
        landingPhotoUrl: null,
        photoFraming: null,
      });
    });
  });

  describe('updateFeature (member slot overrides)', () => {
    const storedCopy: LandingMemberCopy = {
      quote: 'Real words',
      photoKey: STORED_LANDING_KEY,
      photoConsentedAt: '2026-12-01T10:00:00.000Z',
      photoConsentedBy: STAFF_USER_ID,
      photoFraming: STORED_FRAMING,
      photoFramedKey: STORED_LANDING_KEY,
    };

    /** The slot both the outer read and the locked read inside the
     *  transaction return, and the profile both member reads resolve. */
    function storeSlot(feature: LandingFeature, profile?: Profile): void {
      landingFeatures.findOne.mockResolvedValue(feature);
      manager.createQueryBuilder.mockImplementation(() => {
        const qb = qbStub();
        qb.getOne = jest.fn().mockResolvedValue({ ...feature });
        return qb;
      });
      profiles.findOne.mockResolvedValue(
        profile ?? makeProfile({ userId: feature.targetId }),
      );
    }

    function savedCopy(): LandingMemberCopy {
      const [savedFeature] = manager.save.mock.calls.at(-1) as [LandingFeature];
      return savedFeature.copy as LandingMemberCopy;
    }

    it('answers landing_feature_not_found for a missing slot', async () => {
      const refusal = await refusalOf(
        service.updateFeature('missing', { active: false }, STAFF_USER_ID),
        NotFoundException,
      );
      expect(refusal.code).toBe('landing_feature_not_found');
    });

    it('a copy-only PATCH keeps photoKey, photoFraming and photoFramedKey', async () => {
      storeSlot(makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }));

      await service.updateFeature(
        'f-1',
        {
          copy: {
            quote: 'New words',
            subtitle: 'Poet',
            photoKey: 'homepage-landing/forged.webp',
          },
        },
        STAFF_USER_ID,
      );

      expect(savedCopy()).toEqual({
        ...storedCopy,
        quote: 'New words',
        subtitle: 'Poet',
      });
      expect(storage.copyObjectToHomepageLandingScope).not.toHaveBeenCalled();
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
    });

    it('audits an update with the changed field names and no quote text', async () => {
      storeSlot(makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }));

      await service.updateFeature(
        'f-1',
        { copy: { quote: 'New words' }, active: false },
        STAFF_USER_ID,
      );

      expect(manager.insert).toHaveBeenCalledTimes(1);
      const [, auditRow] = manager.insert.mock.calls[0] as [
        unknown,
        { actorId: string; action: string; note: string },
      ];
      expect(auditRow.actorId).toBe(STAFF_USER_ID);
      expect(auditRow.action).toBe('landing_feature_updated');
      expect(auditRow.note).toContain('feature=f-1');
      expect(auditRow.note).toContain('changed=copy.quote,active');
      expect(auditRow.note).not.toContain('New words');
      expect(auditRow.note).not.toContain('Real words');
    });

    it('replacing a photo requires consent', async () => {
      storeSlot(makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }));

      const refusal = await refusalOf(
        service.updateFeature(
          'f-1',
          { photo: { imageKey: STAFF_UPLOAD_KEY, consent: false } },
          STAFF_USER_ID,
        ),
        BadRequestException,
      );

      expect(refusal.code).toBe('landing_photo_consent_required');
      expect(storage.copyObjectToHomepageLandingScope).not.toHaveBeenCalled();
    });

    it("refuses another member's upload", async () => {
      storeSlot(makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }));

      const refusal = await refusalOf(
        service.updateFeature(
          'f-1',
          { photo: { imageKey: OTHER_UPLOAD_KEY, consent: true } },
          STAFF_USER_ID,
        ),
        ForbiddenException,
      );

      expect(refusal.code).toBe('landing_photo_not_yours');
      expect(storage.copyObjectToHomepageLandingScope).not.toHaveBeenCalled();
    });

    it('refuses a work upload of the caller that is not an image', async () => {
      storeSlot(makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }));

      const refusal = await refusalOf(
        service.updateFeature(
          'f-1',
          {
            photo: {
              imageKey: `work/${STAFF_USER_ID}/44444444-4444-4444-8444-444444444444.pdf`,
              consent: true,
            },
          },
          STAFF_USER_ID,
        ),
        ForbiddenException,
      );

      expect(refusal.code).toBe('landing_photo_not_yours');
      expect(storage.copyObjectToHomepageLandingScope).not.toHaveBeenCalled();
    });

    it('answers landing_photo_upload_missing when the upload is gone', async () => {
      storeSlot(makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }));
      storage.copyObjectToHomepageLandingScope.mockRejectedValue(
        Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' }),
      );

      const refusal = await refusalOf(
        service.updateFeature(
          'f-1',
          { photo: { imageKey: STAFF_UPLOAD_KEY, consent: true } },
          STAFF_USER_ID,
        ),
        BadRequestException,
      );

      expect(refusal.code).toBe('landing_photo_upload_missing');
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('copies the upload, stores the new key and resets framing', async () => {
      storeSlot(
        makeFeature({
          id: 'f-1',
          targetId: 'p-1',
          copy: {
            quote: 'Real words',
            photoFraming: STORED_FRAMING,
            photoFramedKey: PROFILE_AVATAR_KEY,
          },
        }),
        makeProfile({ userId: 'p-1', avatarUrl: PROFILE_AVATAR_KEY }),
      );

      const updated = await service.updateFeature(
        'f-1',
        { photo: { imageKey: STAFF_UPLOAD_KEY, consent: true } },
        STAFF_USER_ID,
      );

      expect(storage.copyObjectToHomepageLandingScope).toHaveBeenCalledWith(
        STAFF_UPLOAD_KEY,
      );
      const copy = savedCopy();
      expect(copy).toEqual({
        quote: 'Real words',
        photoKey: FRESH_LANDING_KEY,
        photoSource: 'staff',
        photoConsentedAt: copy.photoConsentedAt,
        photoConsentedBy: STAFF_USER_ID,
      });
      expect(Number.isNaN(Date.parse(copy.photoConsentedAt ?? ''))).toBe(false);
      expect(updated.copy).toEqual({ quote: 'Real words' });
      expect(updated.memberOverrides).toMatchObject({
        hasLandingPhoto: true,
        landingPhotoUrl: `${API_BASE_URL}/files/${FRESH_LANDING_KEY}`,
        photoFraming: null,
      });
    });

    it('stores a framing sent with the photo against the fresh copy', async () => {
      storeSlot(makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }));

      await service.updateFeature(
        'f-1',
        {
          photo: { imageKey: STAFF_UPLOAD_KEY, consent: true },
          photoFraming: { focusX: 0.6, focusY: 0.4, zoom: 1.5 },
        },
        STAFF_USER_ID,
      );

      expect(savedCopy()).toMatchObject({
        photoKey: FRESH_LANDING_KEY,
        photoFraming: { focusX: 0.6, focusY: 0.4, zoom: 1.5 },
        photoFramedKey: FRESH_LANDING_KEY,
      });
    });

    it('replacing a photo deletes the previous copy after commit', async () => {
      storeSlot(makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }));

      await service.updateFeature(
        'f-1',
        { photo: { imageKey: STAFF_UPLOAD_KEY, consent: true } },
        STAFF_USER_ID,
      );

      expect(storage.deleteObjectByKey).toHaveBeenCalledTimes(1);
      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(
        STORED_LANDING_KEY,
      );
      expect(transactionCommitted).toHaveBeenCalledTimes(1);
      const [commitOrder] = transactionCommitted.mock.invocationCallOrder;
      const [deleteOrder] = storage.deleteObjectByKey.mock.invocationCallOrder;
      expect(deleteOrder).toBeGreaterThan(commitOrder ?? Infinity);
    });

    it('a failed write discards the fresh copy', async () => {
      storeSlot(makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }));
      manager.save.mockRejectedValue(new Error('connection reset'));

      await expect(
        service.updateFeature(
          'f-1',
          { photo: { imageKey: STAFF_UPLOAD_KEY, consent: true } },
          STAFF_USER_ID,
        ),
      ).rejects.toThrow('connection reset');

      expect(storage.deleteObjectByKey).toHaveBeenCalledTimes(1);
      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(FRESH_LANDING_KEY);
    });

    it('photo: null with no profile avatar leaves no photo and deletes the stored copy', async () => {
      storeSlot(makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }));

      await service.updateFeature('f-1', { photo: null }, STAFF_USER_ID);

      expect(savedCopy()).toEqual({ quote: 'Real words' });
      expect(storage.copyObjectToHomepageLandingScope).not.toHaveBeenCalled();
      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(
        STORED_LANDING_KEY,
      );
    });

    it('photo: null replaces the staff upload with a fresh copy of the profile avatar', async () => {
      storeSlot(
        makeFeature({ id: 'f-1', targetId: 'p-1', copy: storedCopy }),
        makeProfile({
          userId: 'p-1',
          avatarUrl: PROFILE_AVATAR_KEY,
          photoFraming: STORED_FRAMING,
        }),
      );

      const updated = await service.updateFeature(
        'f-1',
        { photo: null },
        STAFF_USER_ID,
      );

      expect(storage.copyObjectToHomepageLandingScope).toHaveBeenCalledWith(
        PROFILE_AVATAR_KEY,
      );
      const copy = savedCopy();
      expect(copy).toEqual({
        quote: 'Real words',
        photoKey: FRESH_LANDING_KEY,
        photoSource: 'avatar',
        photoSourceKey: PROFILE_AVATAR_KEY,
        photoConsentedAt: copy.photoConsentedAt,
        photoConsentedBy: STAFF_USER_ID,
        photoFraming: STORED_FRAMING,
        photoFramedKey: FRESH_LANDING_KEY,
      });
      expect(storage.deleteObjectByKey).toHaveBeenCalledTimes(1);
      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(
        STORED_LANDING_KEY,
      );
      expect(updated.memberOverrides).toMatchObject({
        photoSource: 'avatar',
        landingPhotoUrl: `${API_BASE_URL}/files/${FRESH_LANDING_KEY}`,
      });
    });

    it('activating a member slot with no photo copies the profile avatar', async () => {
      storeSlot(
        makeFeature({
          id: 'f-1',
          targetId: 'p-1',
          active: false,
          copy: { quote: 'Real words' },
        }),
        makeProfile({ userId: 'p-1', avatarUrl: PROFILE_AVATAR_KEY }),
      );

      await service.updateFeature('f-1', { active: true }, STAFF_USER_ID);

      expect(storage.copyObjectToHomepageLandingScope).toHaveBeenCalledWith(
        PROFILE_AVATAR_KEY,
      );
      expect(savedCopy()).toMatchObject({
        photoKey: FRESH_LANDING_KEY,
        photoSource: 'avatar',
        photoSourceKey: PROFILE_AVATAR_KEY,
      });
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
    });

    it('activating a member slot with a staff photo copies nothing', async () => {
      storeSlot(
        makeFeature({
          id: 'f-1',
          targetId: 'p-1',
          active: false,
          copy: storedCopy,
        }),
        makeProfile({ userId: 'p-1', avatarUrl: PROFILE_AVATAR_KEY }),
      );

      await service.updateFeature('f-1', { active: true }, STAFF_USER_ID);

      expect(storage.copyObjectToHomepageLandingScope).not.toHaveBeenCalled();
      expect(savedCopy()).toEqual(storedCopy);
    });

    it('a text save on a community slot keeps its homepage image fields', async () => {
      const communityCopy = {
        blurb: 'old blurb',
        imageKey: STORED_LANDING_KEY,
        imageSourceKey: COMMUNITY_COVER_KEY,
      };
      storeSlot(
        makeFeature({
          id: 'f-c',
          section: LandingSection.Community,
          targetId: 'c-1',
          copy: communityCopy,
        }),
      );
      communities.findOne.mockResolvedValue(makeCommunity({ id: 'c-1' }));

      const updated = await service.updateFeature(
        'f-c',
        {
          copy: {
            blurb: 'new blurb',
            imageKey: 'homepage-landing/forged.webp',
          },
        },
        STAFF_USER_ID,
      );

      const [savedFeature] = manager.save.mock.calls.at(-1) as [LandingFeature];
      expect(savedFeature.copy).toEqual({
        blurb: 'new blurb',
        imageKey: STORED_LANDING_KEY,
        imageSourceKey: COMMUNITY_COVER_KEY,
      });
      expect(updated.copy).toEqual({ blurb: 'new blurb' });
    });

    it('photoFraming on a community slot is landing_override_member_only', async () => {
      storeSlot(
        makeFeature({
          id: 'f-c',
          section: LandingSection.Community,
          targetId: 'c-1',
          copy: {},
        }),
      );

      const refusal = await refusalOf(
        service.updateFeature(
          'f-c',
          { photoFraming: { focusX: 0.5, focusY: 0.5, zoom: 1 } },
          STAFF_USER_ID,
        ),
        BadRequestException,
      );

      expect(refusal.code).toBe('landing_override_member_only');
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe('deleteFeature', () => {
    it("deleteFeature deletes the slot's landing photo copy", async () => {
      const lockQuery = qbStub();
      lockQuery.getOne = jest.fn().mockResolvedValue(
        makeFeature({
          id: 'f-1',
          targetId: 'p-1',
          copy: { quote: 'Real words', photoKey: STORED_LANDING_KEY },
        }),
      );
      manager.createQueryBuilder.mockReturnValue(lockQuery);

      await service.deleteFeature('f-1', STAFF_USER_ID);

      expect(lockQuery.setLock).toHaveBeenCalledWith('pessimistic_write');
      expect(manager.insert).toHaveBeenCalledWith(
        ModAuditLog,
        expect.objectContaining({
          actorId: STAFF_USER_ID,
          action: 'landing_feature_deleted',
          targetUserId: 'p-1',
        }),
      );
      expect(manager.delete).toHaveBeenCalledWith(LandingFeature, {
        id: 'f-1',
      });
      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(
        STORED_LANDING_KEY,
      );
      const [commitOrder] = transactionCommitted.mock.invocationCallOrder;
      const [deleteOrder] = storage.deleteObjectByKey.mock.invocationCallOrder;
      expect(deleteOrder).toBeGreaterThan(commitOrder ?? Infinity);
    });

    it("deleteFeature deletes a gathering slot's cover copy", async () => {
      const lockQuery = qbStub();
      lockQuery.getOne = jest.fn().mockResolvedValue(
        makeFeature({
          id: 'f-g',
          section: LandingSection.Gathering,
          targetId: 'e-1',
          copy: {
            imageKey: STORED_LANDING_KEY,
            imageSourceKey: EVENT_COVER_KEY,
          },
        }),
      );
      manager.createQueryBuilder.mockReturnValue(lockQuery);

      await service.deleteFeature('f-g', STAFF_USER_ID);

      expect(storage.deleteObjectByKey).toHaveBeenCalledWith(
        STORED_LANDING_KEY,
      );
    });

    it('answers landing_feature_not_found for a missing slot', async () => {
      const refusal = await refusalOf(
        service.deleteFeature('missing', STAFF_USER_ID),
        NotFoundException,
      );

      expect(refusal.code).toBe('landing_feature_not_found');
      expect(manager.delete).not.toHaveBeenCalled();
      expect(storage.deleteObjectByKey).not.toHaveBeenCalled();
    });
  });
});
