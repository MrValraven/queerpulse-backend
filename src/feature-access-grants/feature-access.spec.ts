import { ConflictException, HttpException } from '@nestjs/common';
import { CINEMA_ACCESS } from '../cinema/cinema-access.feature';
import { NotificationType } from '../notifications/entities/notification.entity';
import { STUDIO_ACCESS } from '../studio/studio-access.feature';
import {
  FeatureAccessErrorCode,
  FeatureAccessPriorityColumn,
  FeatureAccessSpec,
  FeatureAccessSql,
  WaitingRequestRow,
  defineFeatureAccess,
} from './feature-access';

function normalizedSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function normalizedStatements(sql: FeatureAccessSql): FeatureAccessSql {
  return {
    requestInsert: normalizedSql(sql.requestInsert),
    requestDeleteByMember: normalizedSql(sql.requestDeleteByMember),
    requestOwn: normalizedSql(sql.requestOwn),
    requestPending: normalizedSql(sql.requestPending),
    requestFindById: normalizedSql(sql.requestFindById),
    requestDismiss: normalizedSql(sql.requestDismiss),
    waitingPage: normalizedSql(sql.waitingPage),
    waitingCount: normalizedSql(sql.waitingCount),
    inviteFiling: normalizedSql(sql.inviteFiling),
    grantedAlert: normalizedSql(sql.grantedAlert),
    grantExists: normalizedSql(sql.grantExists),
  };
}

// The statements the Studio and Cinema services sent before the shared
// module, with whitespace collapsed (see `feature-access-sql.pin.spec.ts`).
const STUDIO_STATEMENTS = {
  requestInsert: `INSERT INTO "studio_access_requests" ("user_id", "wants_to_release") SELECT $1::uuid, $2::boolean WHERE NOT EXISTS (SELECT 1 FROM "studio_access_grants" WHERE "user_id" = $1::uuid) ON CONFLICT ("user_id") DO NOTHING RETURNING "created_at"`,
  requestDeleteByMember: `DELETE FROM "studio_access_requests" WHERE "user_id" = $1`,
  requestOwn: `SELECT "wants_to_release", "created_at" FROM "studio_access_requests" WHERE "user_id" = $1`,
  requestPending: `SELECT 1 FROM "studio_access_requests" WHERE "user_id" = $1`,
  requestFindById: `SELECT "user_id" FROM "studio_access_requests" WHERE "id" = $1`,
  requestDismiss: `DELETE FROM "studio_access_requests" WHERE "id" = $1 RETURNING "user_id"`,
  waitingPage: `SELECT "request"."id", "request"."user_id", "request"."wants_to_release", "request"."is_from_invite", "request"."created_at" FROM "studio_access_requests" "request" INNER JOIN "users" "member" ON "member"."id" = "request"."user_id" WHERE "member"."status" = 'active' AND NOT EXISTS (SELECT 1 FROM "studio_access_grants" "grant" WHERE "grant"."user_id" = "request"."user_id") AND ($1::boolean IS NULL OR "request"."wants_to_release" < $1::boolean OR ("request"."wants_to_release" = $1::boolean AND ("request"."created_at", "request"."id") > ($2::timestamptz, $3::uuid))) ORDER BY "request"."wants_to_release" DESC, "request"."created_at" ASC, "request"."id" ASC LIMIT $4`,
  waitingCount: `SELECT COUNT(*)::int AS "total_count", COUNT(*) FILTER (WHERE "request"."wants_to_release")::int AS "artist_count" FROM "studio_access_requests" "request" INNER JOIN "users" "member" ON "member"."id" = "request"."user_id" WHERE "member"."status" = 'active' AND NOT EXISTS (SELECT 1 FROM "studio_access_grants" "grant" WHERE "grant"."user_id" = "request"."user_id")`,
  inviteFiling: `INSERT INTO "studio_access_requests" ("user_id", "wants_to_release", "is_from_invite") SELECT $2::uuid, bool_or("join_request"."source" = 'studio_artist'), true FROM "join_requests" "join_request" WHERE "join_request"."invite_id" = $1 AND "join_request"."source" IN ('studio_landing', 'studio_artist') HAVING count(*) > 0 ON CONFLICT ("user_id") DO NOTHING`,
  grantedAlert: `SELECT "member_account"."id" AS "user_id" FROM "studio_access_grants" "access_grant" INNER JOIN "users" "member_account" ON "member_account"."id" = "access_grant"."user_id" WHERE "access_grant"."user_id" = $1 AND "member_account"."status" = 'active'`,
  grantExists: `SELECT 1 FROM "studio_access_grants" WHERE "user_id" = $1 LIMIT 1`,
} satisfies Record<keyof FeatureAccessSql, string>;

const CINEMA_STATEMENTS = {
  requestInsert: `INSERT INTO "cinema_access_requests" ("user_id") SELECT $1::uuid WHERE NOT EXISTS (SELECT 1 FROM "cinema_access_grants" WHERE "user_id" = $1::uuid) ON CONFLICT ("user_id") DO NOTHING RETURNING "created_at"`,
  requestDeleteByMember: `DELETE FROM "cinema_access_requests" WHERE "user_id" = $1`,
  requestOwn: `SELECT "created_at" FROM "cinema_access_requests" WHERE "user_id" = $1`,
  requestPending: `SELECT 1 FROM "cinema_access_requests" WHERE "user_id" = $1`,
  requestFindById: `SELECT "user_id" FROM "cinema_access_requests" WHERE "id" = $1`,
  requestDismiss: `DELETE FROM "cinema_access_requests" WHERE "id" = $1 RETURNING "user_id"`,
  waitingPage: `SELECT "request"."id", "request"."user_id", "request"."created_at", "request"."is_from_invite" FROM "cinema_access_requests" "request" INNER JOIN "users" "member" ON "member"."id" = "request"."user_id" WHERE "member"."status" = 'active' AND NOT EXISTS (SELECT 1 FROM "cinema_access_grants" "grant" WHERE "grant"."user_id" = "request"."user_id") AND ($1::timestamptz IS NULL OR ("request"."created_at", "request"."id") > ($1::timestamptz, $2::uuid)) ORDER BY "request"."created_at" ASC, "request"."id" ASC LIMIT $3`,
  waitingCount: `SELECT COUNT(*)::int AS "total_count" FROM "cinema_access_requests" "request" INNER JOIN "users" "member" ON "member"."id" = "request"."user_id" WHERE "member"."status" = 'active' AND NOT EXISTS (SELECT 1 FROM "cinema_access_grants" "grant" WHERE "grant"."user_id" = "request"."user_id")`,
  inviteFiling: `INSERT INTO "cinema_access_requests" ("user_id", "is_from_invite") SELECT $2::uuid, true FROM "join_requests" "join_request" WHERE "join_request"."invite_id" = $1 AND "join_request"."source" = 'cinema_landing' AND NOT EXISTS (SELECT 1 FROM "cinema_access_grants" "grant" WHERE "grant"."user_id" = $2::uuid) HAVING count(*) > 0 ON CONFLICT ("user_id") DO NOTHING`,
  grantedAlert: `SELECT "member_account"."id" AS "user_id" FROM "cinema_access_grants" "access_grant" INNER JOIN "users" "member_account" ON "member_account"."id" = "access_grant"."user_id" WHERE "access_grant"."user_id" = $1 AND "member_account"."status" = 'active'`,
  grantExists: `SELECT 1 FROM "cinema_access_grants" WHERE "user_id" = $1 LIMIT 1`,
} satisfies Record<keyof FeatureAccessSql, string>;

interface SampleSpecOptions {
  priorityColumn: FeatureAccessPriorityColumn | null;
  sources: readonly string[];
  prioritySource: string | null;
  skipsGrantHolders: boolean;
  requestsTable?: string;
}

function sampleSpec(
  options: SampleSpecOptions,
): FeatureAccessSpec<'sample', WaitingRequestRow, WaitingRequestRow> {
  return {
    feature: 'sample',
    tables: {
      grants: 'sample_access_grants',
      requests: options.requestsTable ?? 'sample_access_requests',
    },
    grantEntity: 'sample_access_grants',
    auditActions: {
      granted: 'sample_access_granted',
      revoked: 'sample_access_revoked',
      requestDismissed: null,
    },
    grantedEvent: 'sample.access.granted',
    error: (code: FeatureAccessErrorCode<'sample'>) =>
      new ConflictException({ code }),
    memberNotFound: () => new ConflictException({ code: 'member' }),
    requests: {
      priorityColumn: options.priorityColumn,
      pageSize: 30,
      decodeCursor: () => null,
      encodeCursor: (position) => position.id,
      toItem: (row) => row,
    },
    inviteFiling: {
      sources: options.sources,
      prioritySource: options.prioritySource,
      skipsGrantHolders: options.skipsGrantHolders,
    },
    alert: {
      notificationType: NotificationType.StudioAccessGranted,
      backgroundErrorTag: 'sample-access-granted-alert',
    },
  };
}

describe('defineFeatureAccess', () => {
  it.each([
    ['studio', STUDIO_ACCESS.sql, STUDIO_STATEMENTS],
    ['cinema', CINEMA_ACCESS.sql, CINEMA_STATEMENTS],
  ])(
    'builds every %s statement as it was sent before the shared module',
    (_feature, sql, expectedStatements) => {
      expect(normalizedStatements(sql)).toEqual(expectedStatements);
    },
  );

  it('keeps the small statements on one line, as the service specs compare them unnormalized', () => {
    expect([
      STUDIO_ACCESS.sql.requestDeleteByMember,
      STUDIO_ACCESS.sql.requestDismiss,
      CINEMA_ACCESS.sql.requestDeleteByMember,
    ]).toEqual([
      STUDIO_STATEMENTS.requestDeleteByMember,
      STUDIO_STATEMENTS.requestDismiss,
      CINEMA_STATEMENTS.requestDeleteByMember,
    ]);
  });

  it('writes the grant holder check with the alias and the member SQL it is given', () => {
    expect(STUDIO_ACCESS.holdsGrantSql('grant', '"request"."user_id"')).toBe(
      'EXISTS (SELECT 1 FROM "studio_access_grants" "grant" WHERE "grant"."user_id" = "request"."user_id")',
    );
    expect(CINEMA_ACCESS.holdsGrantSql('held_grant', '$2::uuid')).toBe(
      'EXISTS (SELECT 1 FROM "cinema_access_grants" "held_grant" WHERE "held_grant"."user_id" = $2::uuid)',
    );
  });

  it.each(['Grant', 'grant"', '1grant', '', 'grant alias', 'grant;--'])(
    'refuses the grant alias %j',
    (alias) => {
      expect(() => STUDIO_ACCESS.holdsGrantSql(alias, '$1')).toThrow(
        /grant alias/,
      );
    },
  );

  it('writes one invite source as an equality and several as a list', () => {
    const oneSource = defineFeatureAccess(
      sampleSpec({
        priorityColumn: null,
        sources: ['sample_landing'],
        prioritySource: null,
        skipsGrantHolders: false,
      }),
    );
    const severalSources = defineFeatureAccess(
      sampleSpec({
        priorityColumn: 'wants_to_release',
        sources: ['sample_landing', 'sample_artist'],
        prioritySource: 'sample_artist',
        skipsGrantHolders: true,
      }),
    );
    expect(normalizedSql(oneSource.sql.inviteFiling)).toBe(
      `INSERT INTO "sample_access_requests" ("user_id", "is_from_invite") SELECT $2::uuid, true FROM "join_requests" "join_request" WHERE "join_request"."invite_id" = $1 AND "join_request"."source" = 'sample_landing' HAVING count(*) > 0 ON CONFLICT ("user_id") DO NOTHING`,
    );
    expect(normalizedSql(severalSources.sql.inviteFiling)).toBe(
      `INSERT INTO "sample_access_requests" ("user_id", "wants_to_release", "is_from_invite") SELECT $2::uuid, bool_or("join_request"."source" = 'sample_artist'), true FROM "join_requests" "join_request" WHERE "join_request"."invite_id" = $1 AND "join_request"."source" IN ('sample_landing', 'sample_artist') AND NOT EXISTS (SELECT 1 FROM "sample_access_grants" "grant" WHERE "grant"."user_id" = $2::uuid) HAVING count(*) > 0 ON CONFLICT ("user_id") DO NOTHING`,
    );
  });

  it('refuses a spec it cannot write into SQL', () => {
    const writableOptions: SampleSpecOptions = {
      priorityColumn: null,
      sources: ['sample_landing'],
      prioritySource: null,
      skipsGrantHolders: false,
    };
    expect(() =>
      defineFeatureAccess(
        sampleSpec({ ...writableOptions, requestsTable: 'sample"requests' }),
      ),
    ).toThrow(/requests table/);
    expect(() =>
      defineFeatureAccess(sampleSpec({ ...writableOptions, sources: [] })),
    ).toThrow(/no join request source/);
    expect(() =>
      defineFeatureAccess(
        sampleSpec({ ...writableOptions, sources: ["sample'landing"] }),
      ),
    ).toThrow(/invite filing source/);
    expect(() =>
      defineFeatureAccess(
        sampleSpec({ ...writableOptions, prioritySource: 'sample_landing' }),
      ),
    ).toThrow(/no priority column/);
    expect(() =>
      defineFeatureAccess(
        sampleSpec({
          ...writableOptions,
          priorityColumn: 'wants_to_release',
          prioritySource: 'sample_artist',
        }),
      ),
    ).toThrow(/missing from its invite filing sources/);
  });

  it.each([
    [
      'studio',
      () => STUDIO_ACCESS.refuse('access_request_exists'),
      'studio_access_request_exists',
    ],
    [
      'cinema',
      () => CINEMA_ACCESS.refuse('access_request_not_found'),
      'cinema_access_request_not_found',
    ],
  ])(
    'names each %s refusal with the feature prefix',
    (_feature, refuse, expectedCode) => {
      const refusal: HttpException = refuse();
      expect((refusal.getResponse() as { code?: string }).code).toBe(
        expectedCode,
      );
    },
  );
});
