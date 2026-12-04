// Lives in `src/database` beside the other Postgres specs.
import { DataSource } from 'typeorm';
import { SnakeNamingStrategy } from 'typeorm-naming-strategies';
import { ContentModeration } from '../content-moderation/entities/content-moderation.entity';
import { ContentModerationService } from '../content-moderation/content-moderation.service';
import {
  MEMBER_MODERATION_SUBJECT_TYPE,
  PERSONA_MODERATION_SUBJECT,
  PERSONA_MODERATION_SUBJECT_TYPE,
} from '../content-moderation/moderation-subject';
import {
  Subprofile,
  SubprofileKind,
  SubprofileLinkVisibility,
  SubprofileStatus,
  SubprofileVisibility,
} from '../subprofiles/entities/subprofile.entity';
import {
  isPersonaPubliclyVisible,
  personaPublicVisibilitySql,
  PersonaPublicVisibilityVariant,
  PersonaVisibilityFacts,
  PersonaVisibilitySqlOptions,
} from '../subprofiles/persona-public-visibility';
import { User, UserStatus } from '../users/entities/user.entity';

/**
 * `PERSONA_PUBLIC_VISIBILITY` on real Postgres. For every variant three
 * answers select the same personas: the fragment each caller ran at the
 * run's start commit `5c0cf0e9` (pasted below as frozen text), the new
 * `personaPublicVisibilitySql` under the caller's own aliases, and the row
 * form `isPersonaPubliclyVisible` over facts loaded from the same rows.
 * Skipped unless `STUDIO_MIGRATIONS_DATABASE_URL` names a database whose name
 * ends in `_test` (it drops and synchronizes the schema from the entities).
 */
const DATABASE_URL = process.env.STUDIO_MIGRATIONS_DATABASE_URL;
const describeWithDatabase = DATABASE_URL ? describe : describe.skip;

const ACTIVE_CREATOR = 'c1000000-0000-4000-8000-000000000001';
const SUSPENDED_CREATOR = 'c1000000-0000-4000-8000-000000000002';
const PAUSED_CREATOR = 'c1000000-0000-4000-8000-000000000003';

// Published, open, unlinked, with a handle, present, active creator, no
// takedown: the one persona every variant but linkedActivity shows.
const PUBLIC_UNLINKED = 'c2000000-0000-4000-8000-000000000001';
// The linked twin: every variant but signedOutPage shows it.
const PUBLIC_LINKED = 'c2000000-0000-4000-8000-000000000002';
// Each persona below differs from PUBLIC_LINKED (or PUBLIC_UNLINKED where
// it says unlinked) in one clause.
const DRAFT = 'c2000000-0000-4000-8000-000000000003';
const REMOVED = 'c2000000-0000-4000-8000-000000000004';
const NULL_HANDLE = 'c2000000-0000-4000-8000-000000000005';
// Unlinked with no handle: signedOutPage reads no handle.
const UNLINKED_NULL_HANDLE = 'c2000000-0000-4000-8000-000000000006';
const NETWORK = 'c2000000-0000-4000-8000-000000000007';
const PRIVATE = 'c2000000-0000-4000-8000-000000000008';
// Unlinked, its creator suspended.
const SUSPENDED_CREATOR_PERSONA = 'c2000000-0000-4000-8000-000000000009';
// Linked, its creator paused (deactivated).
const PAUSED_CREATOR_PERSONA = 'c2000000-0000-4000-8000-000000000010';
// Linked, a hidden takedown keyed by its id.
const HIDDEN_TAKEDOWN = 'c2000000-0000-4000-8000-000000000011';
// Unlinked, a removed takedown keyed by its id.
const REMOVED_TAKEDOWN = 'c2000000-0000-4000-8000-000000000012';
// Linked, a hidden takedown keyed by its slug: personas are keyed by id, so
// it does not count.
const SLUG_TAKEDOWN = 'c2000000-0000-4000-8000-000000000013';
const SLUG_TAKEDOWN_SLUG = 'slug-takedown';
// Linked, a hidden takedown filed as a member under its id: does not count.
const OTHER_TYPE_TAKEDOWN = 'c2000000-0000-4000-8000-000000000014';
// Linked, a moderation row with both columns cleared (a lifted takedown).
const LIFTED_TAKEDOWN = 'c2000000-0000-4000-8000-000000000015';

const TAKEDOWN_TIME = new Date('2026-11-20T09:00:00.000Z');

/** The personas each variant shows on the fixture. */
const EXPECTED_IDS: Record<PersonaPublicVisibilityVariant, string[]> = {
  listenableState: [
    PUBLIC_UNLINKED,
    PUBLIC_LINKED,
    SUSPENDED_CREATOR_PERSONA,
    PAUSED_CREATOR_PERSONA,
    SLUG_TAKEDOWN,
    OTHER_TYPE_TAKEDOWN,
    LIFTED_TAKEDOWN,
  ],
  listenable: [
    PUBLIC_UNLINKED,
    PUBLIC_LINKED,
    SLUG_TAKEDOWN,
    OTHER_TYPE_TAKEDOWN,
    LIFTED_TAKEDOWN,
  ],
  previewable: [
    PUBLIC_UNLINKED,
    PUBLIC_LINKED,
    DRAFT,
    NULL_HANDLE,
    UNLINKED_NULL_HANDLE,
    NETWORK,
    PRIVATE,
    SUSPENDED_CREATOR_PERSONA,
    PAUSED_CREATOR_PERSONA,
    SLUG_TAKEDOWN,
    OTHER_TYPE_TAKEDOWN,
    LIFTED_TAKEDOWN,
  ],
  teamEligible: [
    PUBLIC_UNLINKED,
    PUBLIC_LINKED,
    NETWORK,
    SLUG_TAKEDOWN,
    OTHER_TYPE_TAKEDOWN,
    LIFTED_TAKEDOWN,
  ],
  signedOutPage: [PUBLIC_UNLINKED, UNLINKED_NULL_HANDLE],
  followedByViewer: [
    PUBLIC_UNLINKED,
    PUBLIC_LINKED,
    NULL_HANDLE,
    UNLINKED_NULL_HANDLE,
    SLUG_TAKEDOWN,
    OTHER_TYPE_TAKEDOWN,
    LIFTED_TAKEDOWN,
  ],
  linkedActivity: [
    PUBLIC_LINKED,
    NULL_HANDLE,
    SLUG_TAKEDOWN,
    OTHER_TYPE_TAKEDOWN,
    LIFTED_TAKEDOWN,
  ],
};

// The fragments below are frozen copies of each caller at commit 5c0cf0e9,
// with every template expression written out as its literal:
// SubprofileStatus.Published = 'published', SubprofileVisibility.Open =
// 'open', SubprofileVisibility.Network = 'network',
// SubprofileLinkVisibility.Unlinked = 'unlinked', UserStatus.Active =
// 'active', SUBPROFILE_MODERATION_SUBJECT_TYPE = 'subprofile', and
// `personaCreatorActiveSql(alias)` written out from
// src/subprofiles/persona-creator-gates.ts lines 74-80.

// src/studio/studio-visibility.ts lines 53-67, `listenablePersonaStateSql('persona')`.
const TODAY_LISTENABLE_STATE_SQL = `("persona"."status" = 'published'
    AND "persona"."removed_at" IS NULL
    AND "persona"."handle" IS NOT NULL
    AND "persona"."visibility" = 'open'
    AND NOT EXISTS (
      SELECT 1 FROM "content_moderation" "studio_persona_moderation"
       WHERE "studio_persona_moderation"."subject_type" = 'subprofile'
         AND "studio_persona_moderation"."subject_id" = "persona"."id"::text
         AND (
           "studio_persona_moderation"."hidden_at" IS NOT NULL
           OR "studio_persona_moderation"."removed_at" IS NOT NULL
         )
    ))`;

// src/studio/studio-visibility.ts lines 38-41, `listenablePersonaSql('persona')`:
// the state fragment above, then the creator gate.
const TODAY_LISTENABLE_SQL = `(("persona"."status" = 'published'
    AND "persona"."removed_at" IS NULL
    AND "persona"."handle" IS NOT NULL
    AND "persona"."visibility" = 'open'
    AND NOT EXISTS (
      SELECT 1 FROM "content_moderation" "studio_persona_moderation"
       WHERE "studio_persona_moderation"."subject_type" = 'subprofile'
         AND "studio_persona_moderation"."subject_id" = "persona"."id"::text
         AND (
           "studio_persona_moderation"."hidden_at" IS NOT NULL
           OR "studio_persona_moderation"."removed_at" IS NOT NULL
         )
    ))
    AND EXISTS (
    SELECT 1 FROM "users" "persona_creator"
    WHERE "persona_creator"."id" = "persona"."user_id"
      AND "persona_creator"."status" = 'active'
  ))`;

// src/subprofiles/subprofile-made-together.service.ts lines 142-158, the
// persona conditions of `loadWindow` over `sp` (the item join, the section
// filters and the block filter left out), each `andWhere` in parentheses
// with its bound value substituted.
const TODAY_MADE_TOGETHER_SQL = `("sp"."status" = 'published')
      AND ("sp"."visibility" = 'open')
      AND ("sp"."removed_at" IS NULL)
      AND ("sp"."handle" IS NOT NULL)
      AND (NOT EXISTS (
          SELECT 1 FROM "content_moderation" "cm"
          WHERE "cm"."subject_type" = 'subprofile'
            AND "cm"."subject_id" = "sp"."id"::text
            AND ("cm"."hidden_at" IS NOT NULL OR "cm"."removed_at" IS NOT NULL)
        ))
      AND (EXISTS (
    SELECT 1 FROM "users" "persona_creator"
    WHERE "persona_creator"."id" = "sp"."user_id"
      AND "persona_creator"."status" = 'active'
  ))`;

// src/studio/studio-visibility.ts lines 110-122, `previewablePersonaSql('persona')`.
const TODAY_PREVIEWABLE_SQL = `("persona"."removed_at" IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM "content_moderation" "preview_persona_moderation"
       WHERE "preview_persona_moderation"."subject_type" = 'subprofile'
         AND "preview_persona_moderation"."subject_id" = "persona"."id"::text
         AND (
           "preview_persona_moderation"."hidden_at" IS NOT NULL
           OR "preview_persona_moderation"."removed_at" IS NOT NULL
         )
    ))`;

// src/listings/listing-team-visibility.ts lines 50-61,
// `eligiblePersonaSql('persona')` (the clauses joined with ' AND ').
const TODAY_TEAM_ELIGIBLE_SQL = `"persona"."status" = 'published' AND "persona"."removed_at" IS NULL AND "persona"."handle" IS NOT NULL AND "persona"."visibility" IN ('open', 'network') AND NOT EXISTS (SELECT 1 FROM "content_moderation" "persona_moderation" WHERE "persona_moderation"."subject_type" = 'subprofile' AND "persona_moderation"."subject_id" = "persona"."id"::text AND ("persona_moderation"."hidden_at" IS NOT NULL OR "persona_moderation"."removed_at" IS NOT NULL)) AND EXISTS (SELECT 1 FROM "users" "persona_owner" WHERE "persona_owner"."id" = "persona"."user_id" AND "persona_owner"."status" = 'active')`;

// src/public-copies/eligibility/persona.eligibility.ts lines 63-74,
// `PUBLIC_PERSONA_PAGE_WHERE_SQL` over `sp`, with `unlinkedPersonaSql('sp')`
// from src/subprofiles/persona-creator-gates.ts written out.
const TODAY_SIGNED_OUT_PAGE_SQL = `(EXISTS (
    SELECT 1 FROM "users" "persona_creator"
    WHERE "persona_creator"."id" = "sp"."user_id"
      AND "persona_creator"."status" = 'active'
  )
      AND "sp"."removed_at" IS NULL
      AND "sp"."status" = 'published'
      AND "sp"."visibility" = 'open'
      AND "sp"."link_visibility" = 'unlinked'
      AND NOT EXISTS (
        SELECT 1 FROM "content_moderation" "persona_moderation"
        WHERE "persona_moderation"."subject_type" = 'subprofile'
          AND "persona_moderation"."subject_id" = "sp"."id"::text
          AND ("persona_moderation"."hidden_at" IS NOT NULL
            OR "persona_moderation"."removed_at" IS NOT NULL)
      ))`;

// src/subprofiles/subprofile-followers.service.ts lines 322-340, the persona
// conditions of `listFollowedPersonaPage` over `sp` (the follower join, the
// block filter and the linked creator gate left out), each `andWhere` in
// parentheses with its bound value substituted.
const TODAY_FOLLOWED_BY_VIEWER_SQL = `("sp"."status" = 'published')
      AND ("sp"."visibility" = 'open')
      AND ("sp"."removed_at" IS NULL)
      AND (NOT EXISTS (
          SELECT 1 FROM "content_moderation" "cm"
          WHERE "cm"."subject_type" = 'subprofile'
            AND "cm"."subject_id" = "sp"."id"::text
            AND ("cm"."hidden_at" IS NOT NULL OR "cm"."removed_at" IS NOT NULL)
        ))
      AND (EXISTS (
    SELECT 1 FROM "users" "persona_creator"
    WHERE "persona_creator"."id" = "sp"."user_id"
      AND "persona_creator"."status" = 'active'
  ))`;

// src/profiles/activity-visibility.service.ts lines 436-453, the `where` of
// `publicPersonaIds` as TypeORM renders it over its `Subprofile` alias (the
// `IN (:...personaIds)` id list left out): the Raw takedown arm, then
// status, visibility, link visibility and `removedAt: IsNull()`, plus the
// creator gate F34 adds as a `userId: Raw(...)` arm with its bound status
// substituted.
const TODAY_LINKED_ACTIVITY_SQL = `(NOT EXISTS (
              SELECT 1 FROM "content_moderation" "cm"
              WHERE "cm"."subject_type" = 'subprofile'
                AND "cm"."subject_id" = CAST("Subprofile"."id" AS text)
                AND ("cm"."hidden_at" IS NOT NULL OR "cm"."removed_at" IS NOT NULL)
            ))
      AND "Subprofile"."status" = 'published'
      AND "Subprofile"."visibility" = 'open'
      AND "Subprofile"."link_visibility" = 'linked'
      AND "Subprofile"."removed_at" IS NULL
      AND EXISTS (SELECT 1 FROM "users" "persona_creator" WHERE "persona_creator"."id" = "Subprofile"."user_id" AND "persona_creator"."status" = 'active')`;

interface ParityCase {
  caller: string;
  variant: PersonaPublicVisibilityVariant;
  alias: string;
  options: PersonaVisibilitySqlOptions;
  todaySql: string;
}

/** One case per caller, under the outer and inner aliases it uses today. */
const PARITY_CASES: ParityCase[] = [
  {
    caller: 'listenablePersonaStateSql',
    variant: 'listenableState',
    alias: 'persona',
    options: { moderationAlias: 'studio_persona_moderation' },
    todaySql: TODAY_LISTENABLE_STATE_SQL,
  },
  {
    caller: 'listenablePersonaSql',
    variant: 'listenable',
    alias: 'persona',
    options: { moderationAlias: 'studio_persona_moderation' },
    todaySql: TODAY_LISTENABLE_SQL,
  },
  {
    caller: 'made-together window',
    variant: 'listenable',
    alias: 'sp',
    options: { moderationAlias: 'cm' },
    todaySql: TODAY_MADE_TOGETHER_SQL,
  },
  {
    caller: 'previewablePersonaSql',
    variant: 'previewable',
    alias: 'persona',
    options: { moderationAlias: 'preview_persona_moderation' },
    todaySql: TODAY_PREVIEWABLE_SQL,
  },
  {
    caller: 'eligiblePersonaSql',
    variant: 'teamEligible',
    alias: 'persona',
    options: {
      moderationAlias: 'persona_moderation',
      creatorAlias: 'persona_owner',
    },
    todaySql: TODAY_TEAM_ELIGIBLE_SQL,
  },
  {
    caller: 'PUBLIC_PERSONA_PAGE_WHERE_SQL',
    variant: 'signedOutPage',
    alias: 'sp',
    options: { moderationAlias: 'persona_moderation' },
    todaySql: TODAY_SIGNED_OUT_PAGE_SQL,
  },
  {
    caller: 'followed personas page',
    variant: 'followedByViewer',
    alias: 'sp',
    options: { moderationAlias: 'cm' },
    todaySql: TODAY_FOLLOWED_BY_VIEWER_SQL,
  },
  {
    caller: 'publicPersonaIds',
    variant: 'linkedActivity',
    alias: 'Subprofile',
    options: { moderationAlias: 'cm' },
    todaySql: TODAY_LINKED_ACTIVITY_SQL,
  },
];

const ALL_VARIANTS: readonly PersonaPublicVisibilityVariant[] = [
  'listenableState',
  'listenable',
  'previewable',
  'teamEligible',
  'signedOutPage',
  'followedByViewer',
  'linkedActivity',
];

function refuseUnlessTestDatabase(url: string): void {
  const databaseName = new URL(url).pathname.replace(/^\//, '');
  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Refusing to drop and synchronize "${databaseName}": the name must end in _test`,
    );
  }
}

function sortedIds(ids: readonly string[]): string[] {
  return [...ids].sort();
}

describeWithDatabase('Persona visibility parity on real Postgres', () => {
  let dataSource: DataSource;
  let factsById: Map<string, PersonaVisibilityFacts>;

  const selectIds = async (
    alias: string,
    fragment: string,
  ): Promise<string[]> => {
    const rows: { id: string }[] = await dataSource.query(
      `SELECT "${alias}"."id" AS "id" FROM "subprofiles" "${alias}" WHERE ${fragment}`,
    );
    return sortedIds(rows.map((row) => row.id));
  };

  const rowVisibleIds = (variant: PersonaPublicVisibilityVariant): string[] =>
    sortedIds(
      [...factsById.entries()]
        .filter(([, facts]) => isPersonaPubliclyVisible(variant, facts))
        .map(([id]) => id),
    );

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

    const userStatuses: [string, UserStatus][] = [
      [ACTIVE_CREATOR, UserStatus.Active],
      [SUSPENDED_CREATOR, UserStatus.Suspended],
      [PAUSED_CREATOR, UserStatus.Deactivated],
    ];
    await dataSource.getRepository(User).insert(
      userStatuses.map(([userId, status]) => ({
        id: userId,
        googleId: `google-${userId}`,
        email: `${userId}@example.test`,
        status,
      })),
    );

    const persona = (
      id: string,
      slug: string,
      overrides: Partial<
        Pick<
          Subprofile,
          | 'userId'
          | 'status'
          | 'removedAt'
          | 'handle'
          | 'visibility'
          | 'linkVisibility'
        >
      > = {},
    ) => ({
      id,
      userId: ACTIVE_CREATOR,
      slug,
      displayName: `Persona ${slug}`,
      kind: SubprofileKind.Generic,
      status: SubprofileStatus.Published,
      removedAt: null,
      handle: `${slug}-handle`,
      visibility: SubprofileVisibility.Open,
      linkVisibility: SubprofileLinkVisibility.Linked,
      ...overrides,
    });
    await dataSource.getRepository(Subprofile).insert([
      persona(PUBLIC_UNLINKED, 'public-unlinked', {
        linkVisibility: SubprofileLinkVisibility.Unlinked,
      }),
      persona(PUBLIC_LINKED, 'public-linked'),
      persona(DRAFT, 'draft', { status: SubprofileStatus.Draft }),
      persona(REMOVED, 'removed', { removedAt: TAKEDOWN_TIME }),
      persona(NULL_HANDLE, 'null-handle', { handle: null }),
      persona(UNLINKED_NULL_HANDLE, 'unlinked-null-handle', {
        handle: null,
        linkVisibility: SubprofileLinkVisibility.Unlinked,
      }),
      persona(NETWORK, 'network', {
        visibility: SubprofileVisibility.Network,
      }),
      persona(PRIVATE, 'private', {
        visibility: SubprofileVisibility.Private,
      }),
      persona(SUSPENDED_CREATOR_PERSONA, 'suspended-creator', {
        userId: SUSPENDED_CREATOR,
        linkVisibility: SubprofileLinkVisibility.Unlinked,
      }),
      persona(PAUSED_CREATOR_PERSONA, 'paused-creator', {
        userId: PAUSED_CREATOR,
      }),
      persona(HIDDEN_TAKEDOWN, 'hidden-takedown'),
      persona(REMOVED_TAKEDOWN, 'removed-takedown', {
        linkVisibility: SubprofileLinkVisibility.Unlinked,
      }),
      persona(SLUG_TAKEDOWN, SLUG_TAKEDOWN_SLUG),
      persona(OTHER_TYPE_TAKEDOWN, 'other-type-takedown'),
      persona(LIFTED_TAKEDOWN, 'lifted-takedown'),
    ]);

    await dataSource.getRepository(ContentModeration).insert([
      {
        subjectType: PERSONA_MODERATION_SUBJECT_TYPE,
        subjectId: HIDDEN_TAKEDOWN,
        hiddenAt: TAKEDOWN_TIME,
        removedAt: null,
      },
      {
        subjectType: PERSONA_MODERATION_SUBJECT_TYPE,
        subjectId: REMOVED_TAKEDOWN,
        hiddenAt: null,
        removedAt: TAKEDOWN_TIME,
      },
      {
        subjectType: PERSONA_MODERATION_SUBJECT_TYPE,
        subjectId: SLUG_TAKEDOWN_SLUG,
        hiddenAt: TAKEDOWN_TIME,
        removedAt: null,
      },
      {
        subjectType: MEMBER_MODERATION_SUBJECT_TYPE,
        subjectId: OTHER_TYPE_TAKEDOWN,
        hiddenAt: TAKEDOWN_TIME,
        removedAt: null,
      },
      {
        subjectType: PERSONA_MODERATION_SUBJECT_TYPE,
        subjectId: LIFTED_TAKEDOWN,
        hiddenAt: null,
        removedAt: null,
      },
    ]);

    // The row form's inputs: each persona's own columns, its creator's
    // account status and its takedown as the service reads it.
    const moderation = new ContentModerationService(
      dataSource.getRepository(ContentModeration),
    );
    const users = await dataSource
      .getRepository(User)
      .find({ select: { id: true, status: true } });
    const statusByUserId = new Map(
      users.map((user): [string, UserStatus] => [user.id, user.status]),
    );
    const personas = await dataSource.getRepository(Subprofile).find();
    const factEntries = await Promise.all(
      personas.map(
        async (loadedPersona): Promise<[string, PersonaVisibilityFacts]> => [
          loadedPersona.id,
          {
            status: loadedPersona.status,
            removedAt: loadedPersona.removedAt,
            handle: loadedPersona.handle,
            visibility: loadedPersona.visibility,
            linkVisibility: loadedPersona.linkVisibility,
            isCreatorActive:
              statusByUserId.get(loadedPersona.userId) === UserStatus.Active,
            isTakenDown: await PERSONA_MODERATION_SUBJECT.isTakenDown(
              moderation,
              loadedPersona,
            ),
          },
        ],
      ),
    );
    factsById = new Map(factEntries);
  }, 120000);

  afterAll(async () => {
    await dataSource?.destroy();
  });

  it('loads facts for all fifteen personas', () => {
    expect(factsById.size).toBe(15);
  });

  it.each(ALL_VARIANTS)(
    'the row form of %s shows the expected personas',
    (variant) => {
      expect(rowVisibleIds(variant)).toEqual(sortedIds(EXPECTED_IDS[variant]));
    },
  );

  it.each(PARITY_CASES)(
    '$variant: today ($caller), the new SQL and the row form select the same personas',
    async ({ variant, alias, options, todaySql }) => {
      const expectedIds = sortedIds(EXPECTED_IDS[variant]);
      const todayIds = await selectIds(alias, todaySql);
      const newIds = await selectIds(
        alias,
        personaPublicVisibilitySql(variant, alias, options),
      );
      expect(todayIds).toEqual(expectedIds);
      expect(newIds).toEqual(expectedIds);
      expect(rowVisibleIds(variant)).toEqual(expectedIds);
    },
  );

  it.each(ALL_VARIANTS)(
    'the new SQL for %s with default inner aliases selects the same personas',
    async (variant) => {
      expect(
        await selectIds(
          'persona',
          personaPublicVisibilitySql(variant, 'persona'),
        ),
      ).toEqual(sortedIds(EXPECTED_IDS[variant]));
    },
  );

  it('two variants over two outer aliases in one statement keep their inner aliases apart', async () => {
    const rows: { outer_id: string; inner_id: string }[] =
      await dataSource.query(
        `SELECT "outer_persona"."id" AS "outer_id", "inner_persona"."id" AS "inner_id"
           FROM "subprofiles" "outer_persona"
          CROSS JOIN "subprofiles" "inner_persona"
          WHERE ${personaPublicVisibilitySql('signedOutPage', 'outer_persona')}
            AND ${personaPublicVisibilitySql('listenable', 'inner_persona')}
            AND ${personaPublicVisibilitySql('teamEligible', 'inner_persona', {
              creatorAlias: 'inner_persona_owner',
            })}`,
      );
    const expectedPairs = EXPECTED_IDS.signedOutPage.flatMap((outerId) =>
      EXPECTED_IDS.listenable
        .filter((innerId) => EXPECTED_IDS.teamEligible.includes(innerId))
        .map((innerId) => `${outerId}:${innerId}`),
    );
    expect(
      sortedIds(rows.map((row) => `${row.outer_id}:${row.inner_id}`)),
    ).toEqual(sortedIds(expectedPairs));
  });

  it('a persona fragment nested in a subquery of another keeps both scopes apart', async () => {
    const rows: { id: string }[] = await dataSource.query(
      `SELECT "outer_persona"."id" AS "id"
         FROM "subprofiles" "outer_persona"
        WHERE ${personaPublicVisibilitySql('linkedActivity', 'outer_persona')}
          AND EXISTS (
            SELECT 1 FROM "subprofiles" "inner_persona"
             WHERE "inner_persona"."user_id" = "outer_persona"."user_id"
               AND "inner_persona"."id" <> "outer_persona"."id"
               AND ${personaPublicVisibilitySql('signedOutPage', 'inner_persona')}
          )`,
    );
    // The active creator holds both signedOutPage personas and, through the
    // creator gate, every linkedActivity persona, so each one qualifies.
    const expectedIds = EXPECTED_IDS.linkedActivity;
    expect(sortedIds(rows.map((row) => row.id))).toEqual(
      sortedIds(expectedIds),
    );
  });
});
