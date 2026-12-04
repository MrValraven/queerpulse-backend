// Lives in `src/database` beside the other Postgres specs.
import { DataSource, EntityTarget, ObjectLiteral, Raw } from 'typeorm';
import { SnakeNamingStrategy } from 'typeorm-naming-strategies';
import { CommunityPostReply } from '../communities/entities/community-post-reply.entity';
import { CommunityPost } from '../communities/entities/community-post.entity';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import {
  LISTING_MODERATION_SUBJECT,
  MEMBER_MODERATION_SUBJECT,
  ModerationSubject,
  PERSONA_MODERATION_SUBJECT,
  POST_MODERATION_SUBJECT,
  TakedownRule,
} from '../content-moderation/moderation-subject';
import { Listing } from '../listings/entities/listing.entity';
import {
  Subprofile,
  SubprofileKind,
} from '../subprofiles/entities/subprofile.entity';
import { Profile } from '../users/entities/profile.entity';
import { User, UserStatus } from '../users/entities/user.entity';

/**
 * Parity of the moderation subject module on real Postgres. For every
 * subject and rule, three answers keep the same rows: the fragment as it
 * stood at the run's start commit (TODAY), the module's SQL forms (NEW SQL:
 * `notTakenDownSql`, its `takenDownSql` complement, `whereNotTakenDown`
 * through a query builder and, for personas, the expression row form inside
 * a `Raw` find), and the row form over the real `ContentModerationService`
 * (ROW: `dropTakenDown` and `isTakenDown`). Skipped unless
 * `STUDIO_MIGRATIONS_DATABASE_URL` names a database whose name ends in
 * `_test` (it drops and synchronizes the schema from the entities).
 */
const DATABASE_URL = process.env.STUDIO_MIGRATIONS_DATABASE_URL;
const describeWithDatabase = DATABASE_URL ? describe : describe.skip;

const MODERATED_AT = new Date('2026-12-01T10:00:00.000Z');

const PERSONA_CREATOR = 'd1000000-0000-4000-8000-000000000001';
const MEMBER_CLEAR = 'd1000000-0000-4000-8000-000000000011';
const MEMBER_HIDDEN_BY_SLUG = 'd1000000-0000-4000-8000-000000000012';
const MEMBER_REMOVED_ONLY_BY_SLUG = 'd1000000-0000-4000-8000-000000000013';
const MEMBER_HIDDEN_AND_REMOVED_BY_USER_ID =
  'd1000000-0000-4000-8000-000000000014';
const MEMBER_HIDDEN_BY_USER_ID = 'd1000000-0000-4000-8000-000000000015';
const MEMBER_UNDER_UNRELATED_TYPE = 'd1000000-0000-4000-8000-000000000016';
const MEMBER_USERS = [
  MEMBER_CLEAR,
  MEMBER_HIDDEN_BY_SLUG,
  MEMBER_REMOVED_ONLY_BY_SLUG,
  MEMBER_HIDDEN_AND_REMOVED_BY_USER_ID,
  MEMBER_HIDDEN_BY_USER_ID,
  MEMBER_UNDER_UNRELATED_TYPE,
];
const MEMBER_SLUG_BY_USER: Record<string, string> = {
  [MEMBER_CLEAR]: 'tiago-lisbon',
  [MEMBER_HIDDEN_BY_SLUG]: 'philippine-harbour',
  [MEMBER_REMOVED_ONLY_BY_SLUG]: 'marta-porto',
  [MEMBER_HIDDEN_AND_REMOVED_BY_USER_ID]: 'ines-braga',
  [MEMBER_HIDDEN_BY_USER_ID]: 'rui-faro',
  [MEMBER_UNDER_UNRELATED_TYPE]: 'joana-coimbra',
};

const PERSONA_CLEAR = 'd2000000-0000-4000-8000-000000000001';
const PERSONA_HIDDEN = 'd2000000-0000-4000-8000-000000000002';
const PERSONA_REMOVED_ONLY = 'd2000000-0000-4000-8000-000000000003';
const PERSONA_HIDDEN_AND_REMOVED = 'd2000000-0000-4000-8000-000000000004';
const PERSONA_UNDER_UNRELATED_TYPE = 'd2000000-0000-4000-8000-000000000005';
const PERSONA_KEYED_BY_SLUG = 'd2000000-0000-4000-8000-000000000006';
const PERSONA_SLUG_BY_ID: Record<string, string> = {
  [PERSONA_CLEAR]: 'clear-persona',
  [PERSONA_HIDDEN]: 'hidden-persona',
  [PERSONA_REMOVED_ONLY]: 'removed-only-persona',
  [PERSONA_HIDDEN_AND_REMOVED]: 'hidden-and-removed-persona',
  [PERSONA_UNDER_UNRELATED_TYPE]: 'unrelated-type-persona',
  [PERSONA_KEYED_BY_SLUG]: 'slug-keyed-persona',
};

const LISTING_CLEAR = 'd3000000-0000-4000-8000-000000000001';
const LISTING_HIDDEN_AS_BUSINESS = 'd3000000-0000-4000-8000-000000000002';
const LISTING_REMOVED_ONLY_AS_LISTING = 'd3000000-0000-4000-8000-000000000003';
const LISTING_HIDDEN_AND_REMOVED_AS_BUSINESS =
  'd3000000-0000-4000-8000-000000000004';
const LISTING_UNDER_UNRELATED_TYPE = 'd3000000-0000-4000-8000-000000000005';
const LISTING_HIDDEN_AS_BUSINESS_REMOVED_AS_LISTING =
  'd3000000-0000-4000-8000-000000000006';
const LISTING_SLUG_BY_ID: Record<string, string> = {
  [LISTING_CLEAR]: 'tasca-clear',
  [LISTING_HIDDEN_AS_BUSINESS]: 'tasca-hidden-business',
  [LISTING_REMOVED_ONLY_AS_LISTING]: 'tasca-removed-only-listing',
  [LISTING_HIDDEN_AND_REMOVED_AS_BUSINESS]: 'tasca-hidden-and-removed',
  [LISTING_UNDER_UNRELATED_TYPE]: 'tasca-unrelated-type',
  [LISTING_HIDDEN_AS_BUSINESS_REMOVED_AS_LISTING]: 'tasca-split-types',
};

const POST_CLEAR = 'd4000000-0000-4000-8000-000000000001';
const POST_HIDDEN_AS_POST = 'd4000000-0000-4000-8000-000000000002';
const POST_REMOVED_ONLY_AS_REPLY = 'd4000000-0000-4000-8000-000000000003';
const POST_HIDDEN_AND_REMOVED_AS_POST = 'd4000000-0000-4000-8000-000000000004';
const POST_UNDER_UNRELATED_TYPE = 'd4000000-0000-4000-8000-000000000005';
// F36p: hidden only under `post`, hidden and removed under `reply`. The
// merged state reads it as removed, so it stays as a tombstone.
const POST_HIDDEN_AS_POST_REMOVED_AS_REPLY =
  'd4000000-0000-4000-8000-000000000006';
const ALL_POSTS = [
  POST_CLEAR,
  POST_HIDDEN_AS_POST,
  POST_REMOVED_ONLY_AS_REPLY,
  POST_HIDDEN_AND_REMOVED_AS_POST,
  POST_UNDER_UNRELATED_TYPE,
  POST_HIDDEN_AS_POST_REMOVED_AS_REPLY,
];

const REPLY_CLEAR = 'd5000000-0000-4000-8000-000000000001';
const REPLY_HIDDEN_AS_REPLY = 'd5000000-0000-4000-8000-000000000002';
const REPLY_HIDDEN_AND_REMOVED_AS_REPLY =
  'd5000000-0000-4000-8000-000000000003';
const REPLY_REMOVED_ONLY_AS_POST = 'd5000000-0000-4000-8000-000000000004';
const REPLY_UNDER_UNRELATED_TYPE = 'd5000000-0000-4000-8000-000000000005';
const ALL_REPLIES = [
  REPLY_CLEAR,
  REPLY_HIDDEN_AS_REPLY,
  REPLY_HIDDEN_AND_REMOVED_AS_REPLY,
  REPLY_REMOVED_ONLY_AS_POST,
  REPLY_UNDER_UNRELATED_TYPE,
];

// TODAY: the fragments as they stood at commit 5c0cf0e9, pasted verbatim
// with the template expressions substituted by hand.

// src/studio/studio-visibility.ts lines 59 to 67 at 5c0cf0e9
// (`listenablePersonaStateSql`), with `${persona}` as "persona" and
// `${SUBPROFILE_MODERATION_SUBJECT_TYPE}` as subprofile.
const TODAY_PERSONA_WITHHELD_SQL = `NOT EXISTS (
      SELECT 1 FROM "content_moderation" "studio_persona_moderation"
       WHERE "studio_persona_moderation"."subject_type" = 'subprofile'
         AND "studio_persona_moderation"."subject_id" = "persona"."id"::text
         AND (
           "studio_persona_moderation"."hidden_at" IS NOT NULL
           OR "studio_persona_moderation"."removed_at" IS NOT NULL
         )
    )`;

// src/listings/listing-team-visibility.ts line 122 at 5c0cf0e9
// (`publiclyVisibleListingSql`), with `listingAlias` as listing, its
// moderation alias as listing_moderation and the subject types as
// 'business', 'listing'.
const TODAY_LISTING_WITHHELD_SQL = `NOT EXISTS (SELECT 1 FROM "content_moderation" "listing_moderation" WHERE "listing_moderation"."subject_type" IN ('business', 'listing') AND "listing_moderation"."subject_id" = "listing"."slug" AND ("listing_moderation"."hidden_at" IS NOT NULL OR "listing_moderation"."removed_at" IS NOT NULL))`;

// src/listings/listing-team-visibility.ts line 83 at 5c0cf0e9
// (`eligibleMemberSql`), with `profileAlias` as member_profile, its
// moderation alias as member_profile_moderation and
// `MEMBER_MODERATION_SUBJECT_TYPE` as member.
const TODAY_MEMBER_WITHHELD_SQL = `NOT EXISTS (SELECT 1 FROM "content_moderation" "member_profile_moderation" WHERE "member_profile_moderation"."subject_type" = 'member' AND "member_profile_moderation"."subject_id" IN ("member_profile"."slug", "member_profile"."user_id"::text) AND ("member_profile_moderation"."hidden_at" IS NOT NULL OR "member_profile_moderation"."removed_at" IS NOT NULL))`;

// src/community-badges/community-badge-counts.ts lines 57 to 58 at
// 5c0cf0e9 (the "posted" CTE of `COMMUNITY_MEMBER_COUNTS_CTE`), verbatim.
const TODAY_POST_REMOVED_SQL = `NOT EXISTS (SELECT 1 FROM "content_moderation" "cm"
      WHERE "cm"."subject_type" IN ('post', 'reply') AND "cm"."subject_id" = "p"."id"::text AND "cm"."removed_at" IS NOT NULL)`;

// src/community-badges/community-badge-counts.ts lines 66 to 67 at
// 5c0cf0e9 (the "replied" CTE of `COMMUNITY_MEMBER_COUNTS_CTE`), verbatim.
const TODAY_REPLY_REMOVED_SQL = `NOT EXISTS (SELECT 1 FROM "content_moderation" "cm"
      WHERE "cm"."subject_type" IN ('post', 'reply') AND "cm"."subject_id" = "rp"."id"::text AND "cm"."removed_at" IS NOT NULL)`;

type TakedownStamp = 'hidden' | 'removedOnly' | 'hiddenAndRemoved';

// `subjectId` may come from a fixture record lookup; a missing key is a
// broken fixture, so it fails the setup by name.
function takedownRow(
  subjectType: string,
  subjectId: string | undefined,
  stamp: TakedownStamp,
): Partial<ContentModeration> {
  if (subjectId === undefined) {
    throw new Error(
      `Fixture refused: a ${subjectType} takedown row has no subject id in its fixture record`,
    );
  }
  return {
    subjectType,
    subjectId,
    hiddenAt: stamp === 'removedOnly' ? null : MODERATED_AT,
    removedAt: stamp === 'hidden' ? null : MODERATED_AT,
  };
}

function refuseUnlessTestDatabase(url: string): void {
  const databaseName = new URL(url).pathname.replace(/^\//, '');
  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Refusing to drop and synchronize "${databaseName}": the name must end in _test`,
    );
  }
}

const sortedIds = (ids: readonly string[]): string[] => [...ids].sort();

/** One table a moderation subject reads, and how its rows load. */
interface SubjectTable<KeyRow> {
  subject: ModerationSubject<KeyRow>;
  entity: EntityTarget<ObjectLiteral>;
  tableName: string;
  alias: string;
  idColumn: string;
  innerAlias: string | undefined;
  parameterName: string;
  allIds: readonly string[];
  loadRows: (dataSource: DataSource) => Promise<KeyRow[]>;
  rowIdOf: (row: KeyRow) => string;
}

interface ParityCase {
  rule: TakedownRule;
  todaySql: string | undefined;
  expectedKeptIds: string[];
}

describeWithDatabase('Moderation subject parity on real Postgres', () => {
  let dataSource: DataSource;
  let moderation: ContentModerationService;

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
    moderation = new ContentModerationService(
      dataSource.getRepository(ContentModeration),
    );

    await dataSource.getRepository(User).insert(
      [PERSONA_CREATOR, ...MEMBER_USERS].map((userId) => ({
        id: userId,
        googleId: `google-${userId}`,
        email: `${userId}@example.test`,
        status: UserStatus.Active,
      })),
    );
    await dataSource.getRepository(Profile).insert(
      MEMBER_USERS.map((userId) => ({
        userId,
        slug: MEMBER_SLUG_BY_USER[userId],
        firstName: 'Member',
        lastName: MEMBER_SLUG_BY_USER[userId],
      })),
    );
    await dataSource.getRepository(Subprofile).insert(
      Object.entries(PERSONA_SLUG_BY_ID).map(([personaId, slug]) => ({
        id: personaId,
        userId: PERSONA_CREATOR,
        slug,
        displayName: `Persona ${slug}`,
        kind: SubprofileKind.Generic,
      })),
    );
    await dataSource.getRepository(Listing).insert(
      Object.entries(LISTING_SLUG_BY_ID).map(([listingId, slug]) => ({
        id: listingId,
        ref: `ref-${slug}`,
        slug,
        name: `Listing ${slug}`,
      })),
    );
    await dataSource.getRepository(CommunityPost).insert(
      ALL_POSTS.map((postId) => ({
        id: postId,
        authorId: MEMBER_CLEAR,
        body: `Post ${postId}`,
      })),
    );
    await dataSource.getRepository(CommunityPostReply).insert(
      ALL_REPLIES.map((replyId) => ({
        id: replyId,
        postId: POST_CLEAR,
        authorId: MEMBER_CLEAR,
        text: `Reply ${replyId}`,
      })),
    );

    await dataSource.getRepository(ContentModeration).insert([
      // Personas: keyed by id under subprofile. The unrelated type and the
      // slug key must not count.
      takedownRow('subprofile', PERSONA_HIDDEN, 'hidden'),
      takedownRow('subprofile', PERSONA_REMOVED_ONLY, 'removedOnly'),
      takedownRow('subprofile', PERSONA_HIDDEN_AND_REMOVED, 'hiddenAndRemoved'),
      takedownRow('member', PERSONA_UNDER_UNRELATED_TYPE, 'hiddenAndRemoved'),
      takedownRow(
        'subprofile',
        PERSONA_SLUG_BY_ID[PERSONA_KEYED_BY_SLUG],
        'hiddenAndRemoved',
      ),
      // Listings: keyed by slug under business or listing.
      takedownRow(
        'business',
        LISTING_SLUG_BY_ID[LISTING_HIDDEN_AS_BUSINESS],
        'hidden',
      ),
      takedownRow(
        'listing',
        LISTING_SLUG_BY_ID[LISTING_REMOVED_ONLY_AS_LISTING],
        'removedOnly',
      ),
      takedownRow(
        'business',
        LISTING_SLUG_BY_ID[LISTING_HIDDEN_AND_REMOVED_AS_BUSINESS],
        'hiddenAndRemoved',
      ),
      takedownRow(
        'member',
        LISTING_SLUG_BY_ID[LISTING_UNDER_UNRELATED_TYPE],
        'hiddenAndRemoved',
      ),
      takedownRow(
        'business',
        LISTING_SLUG_BY_ID[LISTING_HIDDEN_AS_BUSINESS_REMOVED_AS_LISTING],
        'hidden',
      ),
      takedownRow(
        'listing',
        LISTING_SLUG_BY_ID[LISTING_HIDDEN_AS_BUSINESS_REMOVED_AS_LISTING],
        'removedOnly',
      ),
      // Members: keyed by slug or user id under member.
      takedownRow(
        'member',
        MEMBER_SLUG_BY_USER[MEMBER_HIDDEN_BY_SLUG],
        'hidden',
      ),
      takedownRow(
        'member',
        MEMBER_SLUG_BY_USER[MEMBER_REMOVED_ONLY_BY_SLUG],
        'removedOnly',
      ),
      takedownRow(
        'member',
        MEMBER_HIDDEN_AND_REMOVED_BY_USER_ID,
        'hiddenAndRemoved',
      ),
      takedownRow('member', MEMBER_HIDDEN_BY_USER_ID, 'hidden'),
      takedownRow(
        'subprofile',
        MEMBER_SLUG_BY_USER[MEMBER_UNDER_UNRELATED_TYPE],
        'hiddenAndRemoved',
      ),
      takedownRow(
        'subprofile',
        MEMBER_UNDER_UNRELATED_TYPE,
        'hiddenAndRemoved',
      ),
      // Posts and replies: keyed by id under post or reply.
      takedownRow('post', POST_HIDDEN_AS_POST, 'hidden'),
      takedownRow('reply', POST_REMOVED_ONLY_AS_REPLY, 'removedOnly'),
      takedownRow('post', POST_HIDDEN_AND_REMOVED_AS_POST, 'hiddenAndRemoved'),
      takedownRow('member', POST_UNDER_UNRELATED_TYPE, 'hiddenAndRemoved'),
      takedownRow('post', POST_HIDDEN_AS_POST_REMOVED_AS_REPLY, 'hidden'),
      takedownRow(
        'reply',
        POST_HIDDEN_AS_POST_REMOVED_AS_REPLY,
        'hiddenAndRemoved',
      ),
      takedownRow('reply', REPLY_HIDDEN_AS_REPLY, 'hidden'),
      takedownRow(
        'reply',
        REPLY_HIDDEN_AND_REMOVED_AS_REPLY,
        'hiddenAndRemoved',
      ),
      takedownRow('post', REPLY_REMOVED_ONLY_AS_POST, 'removedOnly'),
      takedownRow('listing', REPLY_UNDER_UNRELATED_TYPE, 'hiddenAndRemoved'),
    ]);
  });

  afterAll(async () => {
    await dataSource?.destroy();
  });

  const keptIdsWhere = async <KeyRow>(
    table: SubjectTable<KeyRow>,
    condition: string,
  ): Promise<string[]> => {
    const rows: { id: string }[] = await dataSource.query(
      `SELECT "${table.alias}"."${table.idColumn}" AS "id" FROM "${table.tableName}" "${table.alias}" WHERE ${condition} ORDER BY "${table.alias}"."${table.idColumn}"`,
    );
    return sortedIds(rows.map((row) => row.id));
  };

  const keptIdsThroughQueryBuilder = async <KeyRow>(
    table: SubjectTable<KeyRow>,
    rule: TakedownRule,
  ): Promise<string[]> => {
    const bound = table.subject.whereNotTakenDown(table.alias, {
      parameterName: table.parameterName,
      innerAlias: table.innerAlias,
      rule,
    });
    const rows = await dataSource
      .createQueryBuilder()
      .select(`"${table.alias}"."${table.idColumn}"`, 'id')
      .from(table.entity, table.alias)
      .where(bound.sql, bound.parameters)
      .getRawMany<{ id: string }>();
    return sortedIds(rows.map((row) => row.id));
  };

  const keptIdsThroughRowForm = async <KeyRow>(
    table: SubjectTable<KeyRow>,
    rule: TakedownRule,
  ): Promise<{ dropped: string[]; checkedOneByOne: string[] }> => {
    const rows = await table.loadRows(dataSource);
    const kept = await table.subject.dropTakenDown(moderation, rows, rule);
    const checkedOneByOne: string[] = [];
    for (const row of rows) {
      if (!(await table.subject.isTakenDown(moderation, row, rule))) {
        checkedOneByOne.push(table.rowIdOf(row));
      }
    }
    return {
      dropped: sortedIds(kept.map(table.rowIdOf)),
      checkedOneByOne: sortedIds(checkedOneByOne),
    };
  };

  const expectEveryFormToKeep = async <KeyRow>(
    table: SubjectTable<KeyRow>,
    parityCase: ParityCase,
  ): Promise<void> => {
    const { rule, todaySql, expectedKeptIds } = parityCase;
    const expected = sortedIds(expectedKeptIds);
    const sqlOptions = { rule, innerAlias: table.innerAlias };

    if (todaySql !== undefined) {
      expect(await keptIdsWhere(table, todaySql)).toEqual(expected);
    }

    const keptThroughNotTakenDown = await keptIdsWhere(
      table,
      table.subject.notTakenDownSql(table.alias, sqlOptions),
    );
    expect(keptThroughNotTakenDown).toEqual(expected);

    const takenDownThroughSql = await keptIdsWhere(
      table,
      table.subject.takenDownSql(table.alias, sqlOptions),
    );
    expect(
      takenDownThroughSql.filter((id) => keptThroughNotTakenDown.includes(id)),
    ).toEqual([]);
    expect(
      sortedIds([...takenDownThroughSql, ...keptThroughNotTakenDown]),
    ).toEqual(sortedIds(table.allIds));

    expect(await keptIdsThroughQueryBuilder(table, rule)).toEqual(expected);

    const rowForm = await keptIdsThroughRowForm(table, rule);
    expect(rowForm.dropped).toEqual(expected);
    expect(rowForm.checkedOneByOne).toEqual(expected);
  };

  const personaTable: SubjectTable<{ id: string }> = {
    subject: PERSONA_MODERATION_SUBJECT,
    entity: Subprofile,
    tableName: 'subprofiles',
    alias: 'persona',
    idColumn: 'id',
    innerAlias: 'studio_persona_moderation',
    parameterName: 'subprofileSubjectType',
    allIds: Object.keys(PERSONA_SLUG_BY_ID),
    loadRows: async (source) =>
      (
        await source.getRepository(Subprofile).find({ select: { id: true } })
      ).map((persona) => ({ id: persona.id })),
    rowIdOf: (row) => row.id,
  };

  const listingTable: SubjectTable<{ id: string; slug: string }> = {
    subject: LISTING_MODERATION_SUBJECT,
    entity: Listing,
    tableName: 'listings',
    alias: 'listing',
    idColumn: 'id',
    innerAlias: undefined,
    parameterName: 'listingSubjectTypes',
    allIds: Object.keys(LISTING_SLUG_BY_ID),
    loadRows: async (source) =>
      (
        await source
          .getRepository(Listing)
          .find({ select: { id: true, slug: true } })
      ).map((listing) => ({ id: listing.id, slug: listing.slug })),
    rowIdOf: (row) => row.id,
  };

  const memberTable: SubjectTable<{ slug: string; userId: string }> = {
    subject: MEMBER_MODERATION_SUBJECT,
    entity: Profile,
    tableName: 'profiles',
    alias: 'member_profile',
    idColumn: 'user_id',
    innerAlias: undefined,
    parameterName: 'memberSubjectType',
    allIds: MEMBER_USERS,
    loadRows: async (source) =>
      (
        await source
          .getRepository(Profile)
          .find({ select: { userId: true, slug: true } })
      ).map((profile) => ({ slug: profile.slug, userId: profile.userId })),
    rowIdOf: (row) => row.userId,
  };

  const postTable: SubjectTable<{ id: string }> = {
    subject: POST_MODERATION_SUBJECT,
    entity: CommunityPost,
    tableName: 'community_posts',
    alias: 'p',
    idColumn: 'id',
    innerAlias: 'cm',
    parameterName: 'postSubjectTypes',
    allIds: ALL_POSTS,
    loadRows: async (source) =>
      (
        await source.getRepository(CommunityPost).find({ select: { id: true } })
      ).map((post) => ({ id: post.id })),
    rowIdOf: (row) => row.id,
  };

  const replyTable: SubjectTable<{ id: string }> = {
    subject: POST_MODERATION_SUBJECT,
    entity: CommunityPostReply,
    tableName: 'community_post_replies',
    alias: 'rp',
    idColumn: 'id',
    innerAlias: 'cm',
    parameterName: 'replySubjectTypes',
    allIds: ALL_REPLIES,
    loadRows: async (source) =>
      (
        await source
          .getRepository(CommunityPostReply)
          .find({ select: { id: true } })
      ).map((reply) => ({ id: reply.id })),
    rowIdOf: (row) => row.id,
  };

  const personaCases: ParityCase[] = [
    {
      rule: 'withheld',
      todaySql: TODAY_PERSONA_WITHHELD_SQL,
      expectedKeptIds: [
        PERSONA_CLEAR,
        PERSONA_UNDER_UNRELATED_TYPE,
        PERSONA_KEYED_BY_SLUG,
      ],
    },
    {
      rule: 'removed',
      todaySql: undefined,
      expectedKeptIds: [
        PERSONA_CLEAR,
        PERSONA_HIDDEN,
        PERSONA_UNDER_UNRELATED_TYPE,
        PERSONA_KEYED_BY_SLUG,
      ],
    },
  ];

  it.each(personaCases)(
    'persona under the $rule rule keeps the same rows in every form',
    async (parityCase) => {
      await expectEveryFormToKeep(personaTable, parityCase);

      // The expression row form, inside a `Raw` find the way
      // `ActivityVisibilityService.publicPersonaIds` writes it.
      const personas = await dataSource.getRepository(Subprofile).find({
        where: {
          id: Raw((idColumn) =>
            PERSONA_MODERATION_SUBJECT.notTakenDownSql(() => idColumn, {
              innerAlias: 'cm',
              rule: parityCase.rule,
            }),
          ),
        },
        select: { id: true },
      });
      expect(sortedIds(personas.map((persona) => persona.id))).toEqual(
        sortedIds(parityCase.expectedKeptIds),
      );
    },
  );

  const listingCases: ParityCase[] = [
    {
      rule: 'withheld',
      todaySql: TODAY_LISTING_WITHHELD_SQL,
      expectedKeptIds: [LISTING_CLEAR, LISTING_UNDER_UNRELATED_TYPE],
    },
    {
      rule: 'removed',
      todaySql: undefined,
      expectedKeptIds: [
        LISTING_CLEAR,
        LISTING_HIDDEN_AS_BUSINESS,
        LISTING_UNDER_UNRELATED_TYPE,
      ],
    },
  ];

  it.each(listingCases)(
    'listing under the $rule rule keeps the same rows in every form',
    async (parityCase) => {
      await expectEveryFormToKeep(listingTable, parityCase);
    },
  );

  const memberCases: ParityCase[] = [
    {
      rule: 'withheld',
      todaySql: TODAY_MEMBER_WITHHELD_SQL,
      expectedKeptIds: [MEMBER_CLEAR, MEMBER_UNDER_UNRELATED_TYPE],
    },
    {
      rule: 'removed',
      todaySql: undefined,
      expectedKeptIds: [
        MEMBER_CLEAR,
        MEMBER_HIDDEN_BY_SLUG,
        MEMBER_HIDDEN_BY_USER_ID,
        MEMBER_UNDER_UNRELATED_TYPE,
      ],
    },
  ];

  it.each(memberCases)(
    'member under the $rule rule keeps the same rows in every form',
    async (parityCase) => {
      await expectEveryFormToKeep(memberTable, parityCase);
    },
  );

  const postCases: ParityCase[] = [
    {
      rule: 'removed',
      todaySql: TODAY_POST_REMOVED_SQL,
      expectedKeptIds: [
        POST_CLEAR,
        POST_HIDDEN_AS_POST,
        POST_UNDER_UNRELATED_TYPE,
      ],
    },
    {
      rule: 'withheld',
      todaySql: undefined,
      expectedKeptIds: [POST_CLEAR, POST_UNDER_UNRELATED_TYPE],
    },
  ];

  it.each(postCases)(
    'community post under the $rule rule keeps the same rows in every form',
    async (parityCase) => {
      await expectEveryFormToKeep(postTable, parityCase);
    },
  );

  // F36p: a post hidden only under `post` and hidden and removed under
  // `reply`. `excludeHidden` drops hidden content and keeps a tombstone, so
  // it keeps this post, and `statesForAnyType` merges both rows into the
  // same removed state the tombstone renders from.
  it('keeps a post hidden under one type and removed under the other as a tombstone in excludeHidden and statesForAnyType', async () => {
    const queryBuilder = dataSource
      .createQueryBuilder()
      .select('"post"."id"', 'id')
      .from(CommunityPost, 'post')
      .where('"post"."id" IN (:...candidatePostIds)', {
        candidatePostIds: [
          POST_HIDDEN_AS_POST_REMOVED_AS_REPLY,
          POST_HIDDEN_AS_POST,
          POST_CLEAR,
        ],
      });
    moderation.excludeHidden(queryBuilder, ['post', 'reply'], '"post"."id"');
    const keptRows = await queryBuilder.getRawMany<{ id: string }>();
    expect(sortedIds(keptRows.map((row) => row.id))).toEqual(
      sortedIds([POST_HIDDEN_AS_POST_REMOVED_AS_REPLY, POST_CLEAR]),
    );

    const states = await moderation.statesForAnyType(
      ['post', 'reply'],
      [POST_HIDDEN_AS_POST_REMOVED_AS_REPLY],
    );
    expect(states.get(POST_HIDDEN_AS_POST_REMOVED_AS_REPLY)).toEqual({
      hidden: true,
      removed: true,
    });
  });

  const replyCases: ParityCase[] = [
    {
      rule: 'removed',
      todaySql: TODAY_REPLY_REMOVED_SQL,
      expectedKeptIds: [
        REPLY_CLEAR,
        REPLY_HIDDEN_AS_REPLY,
        REPLY_UNDER_UNRELATED_TYPE,
      ],
    },
    {
      rule: 'withheld',
      todaySql: undefined,
      expectedKeptIds: [REPLY_CLEAR, REPLY_UNDER_UNRELATED_TYPE],
    },
  ];

  it.each(replyCases)(
    'community reply under the $rule rule keeps the same rows in every form',
    async (parityCase) => {
      await expectEveryFormToKeep(replyTable, parityCase);
    },
  );
});
