// Lives in `src/database` beside the other Postgres specs.
import { DataSource } from 'typeorm';
import { SnakeNamingStrategy } from 'typeorm-naming-strategies';
import { CommunityGift } from '../community-badges/entities/community-gift.entity';
import {
  AccessTier,
  Community,
  CommunityType,
} from '../communities/entities/community.entity';
import { CommunityPost } from '../communities/entities/community-post.entity';
import { ReportSubjectResolverService } from '../moderation/report-subject-resolver.service';
import {
  Report,
  ReportSeverity,
  ReportStatus,
  ReportSubjectType,
} from '../reports/entities/report.entity';
import { Profile } from '../users/entities/profile.entity';
import { User, UserStatus } from '../users/entities/user.entity';

/**
 * The report subject resolver on real Postgres: every lookup statement runs
 * against a schema synchronized from the entities, so a table or column a
 * statement names and no entity owns fails here. Skipped unless
 * `STUDIO_MIGRATIONS_DATABASE_URL` names a database whose name ends in
 * `_test` (it drops and synchronizes the schema from the entities).
 */
const DATABASE_URL = process.env.STUDIO_MIGRATIONS_DATABASE_URL;
const describeWithDatabase = DATABASE_URL ? describe : describe.skip;

const MEMBER_BY_ID = 'c7000000-0000-4000-8000-000000000001';
const MEMBER_BY_SLUG = 'c7000000-0000-4000-8000-000000000002';
const COMMUNITY_OWNER = 'c7000000-0000-4000-8000-000000000003';
const SEEDED_USERS = [MEMBER_BY_ID, MEMBER_BY_SLUG, COMMUNITY_OWNER];

const MEMBER_SLUG = 'philippine-harbour';

const COMMUNITY_ID = 'c7100000-0000-4000-8000-000000000001';
const COMMUNITY_POST_ID = 'c7200000-0000-4000-8000-000000000001';
const COMMUNITY_GIFT_ID = 'c7300000-0000-4000-8000-000000000001';

// Never seeded: the smoke and the venue case address subjects nobody wrote.
const UNKNOWN_UUID = 'c7900000-0000-4000-8000-000000000099';
const UNKNOWN_SLUG = 'no-such-subject-anywhere';
const UNLINKED_VENUE_ID = `unlinked:${UNKNOWN_UUID}`;

// Markdown-lite marks on three lines: bold, italic, a bullet with a link and
// a quote. The resolver strips them and collapses the lines into one.
const MARKED_UP_POST_BODY = [
  '**Heads up** about the *Friday* swap',
  '- bring [snacks](https://example.test/snacks)',
  '> see you there',
].join('\n');
const PLAIN_POST_EXCERPT =
  'Heads up about the Friday swap bring snacks see you there';

const GIFT_NOTE = 'thank you for hosting the swap';

const reportFor = (
  reportId: string,
  subjectType: ReportSubjectType,
  subjectId: string,
): Report => ({
  id: reportId,
  subjectType,
  subjectId,
  reasonCode: 'harassment',
  detail: null,
  anonymous: false,
  contactEmail: null,
  anonymousReporterKey: null,
  evidence: null,
  severity: ReportSeverity.High,
  slaDueAt: new Date('2026-01-02T00:00:00.000Z'),
  status: ReportStatus.Open,
  reporterId: null,
  assignedModeratorId: null,
  assignedAt: null,
  resolvedAt: null,
  resolutionActorId: null,
  resolutionAction: null,
  resolutionDuration: null,
  resolutionNote: null,
  resolutionNotified: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
});

function refuseUnlessTestDatabase(url: string): void {
  const databaseName = new URL(url).pathname.replace(/^\//, '');
  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Refusing to drop and synchronize "${databaseName}": the name must end in _test`,
    );
  }
}

describeWithDatabase('Report subject resolver on real Postgres', () => {
  let dataSource: DataSource;
  let resolver: ReportSubjectResolverService;

  beforeAll(async () => {
    refuseUnlessTestDatabase(DATABASE_URL!);
    dataSource = new DataSource({
      type: 'postgres',
      url: DATABASE_URL,
      entities: [`${__dirname}/../**/*.entity.ts`],
      namingStrategy: new SnakeNamingStrategy(),
      dropSchema: true,
      synchronize: true,
    });
    await dataSource.initialize();
    resolver = new ReportSubjectResolverService(dataSource);

    await dataSource.getRepository(User).insert(
      SEEDED_USERS.map((userId) => ({
        id: userId,
        googleId: `google-${userId}`,
        email: `${userId}@example.test`,
        status: UserStatus.Active,
      })),
    );
    await dataSource.getRepository(Profile).insert([
      {
        userId: MEMBER_BY_ID,
        slug: 'tiago-lisbon',
        firstName: 'Tiago',
        lastName: 'Costa',
      },
      {
        userId: MEMBER_BY_SLUG,
        slug: MEMBER_SLUG,
        firstName: 'Philippine',
        lastName: 'Harbour',
      },
    ]);
    await dataSource.getRepository(Community).insert({
      id: COMMUNITY_ID,
      slug: 'clothes-swap-lisbon',
      name: 'Clothes swap Lisbon',
      purpose: 'Swap clothes every month',
      type: CommunityType.Social,
      whoFor: 'Anyone with a wardrobe to share',
      tagline: 'Bring a bag, leave with a bag',
      accessTier: AccessTier.Public,
      ownerId: COMMUNITY_OWNER,
      ref: 'clothes-swap-lisbon-ref',
    });
    await dataSource.getRepository(CommunityPost).insert({
      id: COMMUNITY_POST_ID,
      communityId: COMMUNITY_ID,
      authorId: MEMBER_BY_ID,
      body: MARKED_UP_POST_BODY,
    });
    await dataSource.getRepository(CommunityGift).insert({
      id: COMMUNITY_GIFT_ID,
      communityId: COMMUNITY_ID,
      senderId: COMMUNITY_OWNER,
      recipientId: MEMBER_BY_SLUG,
      giftKey: 'heart',
      note: `  ${GIFT_NOTE}  `,
    });
  });

  afterAll(async () => {
    await dataSource?.destroy();
  });

  it.each(Object.values(ReportSubjectType))(
    '%s leaves an unknown uuid and an unknown slug absent without throwing',
    async (subjectType) => {
      const resolutions = await resolver.resolveMany([
        reportFor('report-unknown-uuid', subjectType, UNKNOWN_UUID),
        reportFor('report-unknown-slug', subjectType, UNKNOWN_SLUG),
      ]);

      expect(resolutions.has('report-unknown-uuid')).toBe(false);
      expect(resolutions.has('report-unknown-slug')).toBe(false);
    },
  );

  it('resolves a member addressed by user id and one addressed by slug', async () => {
    const resolutions = await resolver.resolveMany([
      reportFor('report-member-id', ReportSubjectType.Member, MEMBER_BY_ID),
      reportFor('report-member-slug', ReportSubjectType.Member, MEMBER_SLUG),
    ]);

    expect(resolutions.get('report-member-id')).toEqual({
      authorUserId: MEMBER_BY_ID,
      excerpt: null,
      communityId: null,
      isAuthorAmbiguous: false,
    });
    expect(resolutions.get('report-member-slug')).toEqual({
      authorUserId: MEMBER_BY_SLUG,
      excerpt: null,
      communityId: null,
      isAuthorAmbiguous: false,
    });
  });

  it('resolves a community post to a plain excerpt with its author and community', async () => {
    const resolution = await resolver.resolve(
      reportFor('report-post', ReportSubjectType.Post, COMMUNITY_POST_ID),
    );

    expect(resolution).toEqual({
      authorUserId: MEMBER_BY_ID,
      excerpt: PLAIN_POST_EXCERPT,
      communityId: COMMUNITY_ID,
      isAuthorAmbiguous: false,
    });
  });

  it('resolves a community gift to its sender with the trimmed note and no community', async () => {
    const resolution = await resolver.resolve(
      reportFor(
        'report-gift',
        ReportSubjectType.CommunityGift,
        COMMUNITY_GIFT_ID,
      ),
    );

    expect(resolution).toEqual({
      authorUserId: COMMUNITY_OWNER,
      excerpt: GIFT_NOTE,
      communityId: null,
      isAuthorAmbiguous: false,
    });
  });

  it('leaves an unlinked venue absent', async () => {
    const resolutions = await resolver.resolveMany([
      reportFor('report-venue', ReportSubjectType.Venue, UNLINKED_VENUE_ID),
    ]);

    expect(resolutions.has('report-venue')).toBe(false);
  });

  it('resolves every seeded subject of a mixed page in one call', async () => {
    const resolutions = await resolver.resolveMany([
      reportFor('page-member', ReportSubjectType.Member, MEMBER_SLUG),
      reportFor('page-post', ReportSubjectType.Post, COMMUNITY_POST_ID),
      reportFor(
        'page-gift',
        ReportSubjectType.CommunityGift,
        COMMUNITY_GIFT_ID,
      ),
      reportFor('page-venue', ReportSubjectType.Venue, UNLINKED_VENUE_ID),
    ]);

    expect([...resolutions.keys()].sort()).toEqual([
      'page-gift',
      'page-member',
      'page-post',
    ]);
    expect(resolutions.get('page-member')?.authorUserId).toBe(MEMBER_BY_SLUG);
    expect(resolutions.get('page-post')).toMatchObject({
      authorUserId: MEMBER_BY_ID,
      excerpt: PLAIN_POST_EXCERPT,
      communityId: COMMUNITY_ID,
    });
    expect(resolutions.get('page-gift')).toMatchObject({
      authorUserId: COMMUNITY_OWNER,
      excerpt: GIFT_NOTE,
    });
  });
});
