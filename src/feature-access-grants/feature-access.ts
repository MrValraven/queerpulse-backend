import { HttpException } from '@nestjs/common';
import { EntityTarget } from 'typeorm';
import { MemberRef } from '../common/member-ref';
import { NotificationType } from '../notifications/entities/notification.entity';
import { UserStatus } from '../users/entities/user.entity';

/**
 * Feature access grants: a member asks for a gated feature (Studio, Cinema),
 * staff read the waiting list and grant or dismiss, and the grant row is the
 * access. One row per member in each table; deleting the grant row revokes.
 *
 * A feature declares everything that varies in one `defineFeatureAccess`
 * spec. The plain classes beside this file (`FeatureGrantLedger`,
 * `FeatureAccessRequestQueue`, `grantGuard`, `notifyGrantedMember`,
 * `fileFeatureAccessRequestForInvite`) read that spec and send the same SQL
 * for every feature, so the Studio and Cinema services stay thin facades.
 */

/** The grant row both features store. */
export interface FeatureAccessGrantRow {
  userId: string;
  grantedById: string | null;
  createdAt: Date;
}

/** The four refusals every feature names `<feature>_<refusal>`. */
export type FeatureAccessRefusal =
  | 'access_required'
  | 'access_already_granted'
  | 'access_request_exists'
  | 'access_request_not_found';

export type FeatureAccessErrorCode<Feature extends string> =
  `${Feature}_${FeatureAccessRefusal}`;

/**
 * The priority column a feature may keep on its requests: Studio's artist
 * flag. A request files it, the waiting list sorts it first and counts it
 * as `artist_count`, and the keyset cursor carries it.
 */
export type FeatureAccessPriorityColumn = 'wants_to_release';

/** The raw columns the waiting page selects. */
export interface WaitingRequestRow {
  id: string;
  user_id: string;
  created_at: Date;
  is_from_invite: boolean;
  wants_to_release?: boolean;
}

/** A keyset position on the waiting list. `isPriority` is null for a feature with no priority column. */
export interface WaitingRequestPosition {
  isPriority: boolean | null;
  createdAt: Date;
  id: string;
}

export interface FeatureAccessSpec<
  Feature extends string,
  Row extends WaitingRequestRow,
  Item,
> {
  feature: Feature;
  tables: { grants: string; requests: string };
  grantEntity: EntityTarget<FeatureAccessGrantRow>;
  /**
   * `mod_audit_logs.action` values. A null `requestDismissed` dismisses a
   * request quietly: one delete, no transaction and no audit row. A value
   * dismisses inside a transaction and audits the member only when a row went.
   */
  auditActions: {
    granted: string;
    revoked: string;
    requestDismissed: string | null;
  };
  /** Emitted after the grant transaction commits, for a new grant only. */
  grantedEvent: string;
  error(code: FeatureAccessErrorCode<Feature>): HttpException;
  memberNotFound(): HttpException;
  requests: {
    priorityColumn: FeatureAccessPriorityColumn | null;
    pageSize: number;
    /** Never throws: anything malformed reads as null (the first page). */
    decodeCursor(cursor: string | undefined): WaitingRequestPosition | null;
    encodeCursor(position: WaitingRequestPosition): string;
    toItem(row: Row, memberRef: MemberRef | null): Item;
  };
  /**
   * The join request sources whose redeemed invite files a request at
   * signup. `prioritySource` files the priority column true when any of the
   * invite's join requests came from it. `skipsGrantHolders` files nothing
   * for a member who already holds a grant.
   */
  inviteFiling: {
    sources: readonly string[];
    prioritySource: string | null;
    skipsGrantHolders: boolean;
  };
  alert: { notificationType: NotificationType; backgroundErrorTag: string };
}

/** Every statement a feature sends, built once from its spec. */
export interface FeatureAccessSql {
  /** `$1` the member, `$2` the priority flag when the feature has one. Empty when a grant or a request exists. */
  requestInsert: string;
  /** `$1` the member. Cancels a request, and clears it inside the grant transaction. */
  requestDeleteByMember: string;
  /** `$1` the member: the caller's own waiting request. */
  requestOwn: string;
  /** `$1` the member: one row while a request waits. */
  requestPending: string;
  /** `$1` the request id. */
  requestFindById: string;
  /** `$1` the request id. Returns the member when the feature audits dismissals. */
  requestDismiss: string;
  /** The waiting page. Parameters: the cursor position, then the limit (page size + 1). */
  waitingPage: string;
  /** The waiting counts under the page filter: `total_count`, plus `artist_count` with a priority column. */
  waitingCount: string;
  /** `$1` the invite, `$2` the new member. */
  inviteFiling: string;
  /** `$1` the member. One row while the grant stands and the account is active. */
  grantedAlert: string;
  /** `$1` the member. One indexed read of the grant. */
  grantExists: string;
}

export interface FeatureAccess<
  Feature extends string = string,
  Row extends WaitingRequestRow = WaitingRequestRow,
  Item = unknown,
> {
  readonly spec: FeatureAccessSpec<Feature, Row, Item>;
  readonly sql: FeatureAccessSql;
  /**
   * `EXISTS (SELECT 1 FROM "<grants>" "<alias>" WHERE "<alias>"."user_id" = <userIdSql>)`.
   * `userIdSql` is trusted SQL (a column or a parameter); `alias` must be a
   * plain lower case identifier.
   */
  holdsGrantSql(alias: string, userIdSql: string): string;
  /** The feature's refusal for `<feature>_<refusal>`. */
  refuse(refusal: FeatureAccessRefusal): HttpException;
}

const SQL_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;

/** The alias the waiting count reads the priority column under. */
const PRIORITY_COUNT_ALIAS = 'artist_count';

function assertSqlIdentifier(value: string, role: string): void {
  if (!SQL_IDENTIFIER_PATTERN.test(value)) {
    throw new Error(
      `Feature access ${role} "${value}" must match ${String(SQL_IDENTIFIER_PATTERN)} to be written into SQL`,
    );
  }
}

function assertSpecIsWritable<
  Feature extends string,
  Row extends WaitingRequestRow,
  Item,
>(spec: FeatureAccessSpec<Feature, Row, Item>): void {
  assertSqlIdentifier(spec.feature, 'feature');
  assertSqlIdentifier(spec.tables.grants, 'grants table');
  assertSqlIdentifier(spec.tables.requests, 'requests table');
  const { sources, prioritySource } = spec.inviteFiling;
  if (sources.length === 0) {
    throw new Error(
      `Feature access "${spec.feature}" files invite requests from no join request source`,
    );
  }
  for (const source of sources) {
    assertSqlIdentifier(source, 'invite filing source');
  }
  if (prioritySource !== null) {
    if (spec.requests.priorityColumn === null) {
      throw new Error(
        `Feature access "${spec.feature}" names a priority source but has no priority column to file it in`,
      );
    }
    if (!sources.includes(prioritySource)) {
      throw new Error(
        `Feature access "${spec.feature}" priority source "${prioritySource}" is missing from its invite filing sources`,
      );
    }
  }
}

function buildHoldsGrantSql(grantsTable: string) {
  return (alias: string, userIdSql: string): string => {
    assertSqlIdentifier(alias, 'grant alias');
    return `EXISTS (SELECT 1 FROM "${grantsTable}" "${alias}" WHERE "${alias}"."user_id" = ${userIdSql})`;
  };
}

function buildSql<Feature extends string, Row extends WaitingRequestRow, Item>(
  spec: FeatureAccessSpec<Feature, Row, Item>,
  holdsGrantSql: (alias: string, userIdSql: string) => string,
): FeatureAccessSql {
  const requests = spec.tables.requests;
  const grants = spec.tables.grants;
  const priorityColumn = spec.requests.priorityColumn;
  const isDismissAudited = spec.auditActions.requestDismissed !== null;

  // The rows the waiting list shows: the member is active and holds no
  // grant. A grant deletes the row in its own transaction, so the second
  // rule only covers a request filed in the moment a grant committed.
  const waitingFromSql = `FROM "${requests}" "request"
  INNER JOIN "users" "member" ON "member"."id" = "request"."user_id"
 WHERE "member"."status" = '${UserStatus.Active}'
   AND NOT ${holdsGrantSql('grant', '"request"."user_id"')}`;

  // The insert skips a member who holds a grant by the time it runs, so a
  // grant that commits after the access check leaves no request behind to
  // resurface after a later revoke.
  const insertColumnsSql =
    priorityColumn === null ? '"user_id"' : `"user_id", "${priorityColumn}"`;
  const insertValuesSql =
    priorityColumn === null ? '$1::uuid' : '$1::uuid, $2::boolean';
  const requestInsert = `INSERT INTO "${requests}" (${insertColumnsSql})
  SELECT ${insertValuesSql}
  WHERE NOT EXISTS (SELECT 1 FROM "${grants}" WHERE "user_id" = $1::uuid)
  ON CONFLICT ("user_id") DO NOTHING
  RETURNING "created_at"`;

  // Each feature keeps the column order it has always selected.
  const waitingPage =
    priorityColumn === null
      ? `SELECT "request"."id", "request"."user_id", "request"."created_at", "request"."is_from_invite"
  ${waitingFromSql}
   AND ($1::timestamptz IS NULL OR ("request"."created_at", "request"."id") > ($1::timestamptz, $2::uuid))
 ORDER BY "request"."created_at" ASC, "request"."id" ASC
 LIMIT $3`
      : `SELECT "request"."id", "request"."user_id", "request"."${priorityColumn}",
        "request"."is_from_invite", "request"."created_at"
  ${waitingFromSql}
   AND ($1::boolean IS NULL
        OR "request"."${priorityColumn}" < $1::boolean
        OR ("request"."${priorityColumn}" = $1::boolean
            AND ("request"."created_at", "request"."id") > ($2::timestamptz, $3::uuid)))
 ORDER BY "request"."${priorityColumn}" DESC, "request"."created_at" ASC, "request"."id" ASC
 LIMIT $4`;

  const waitingCount =
    priorityColumn === null
      ? `SELECT COUNT(*)::int AS "total_count"
  ${waitingFromSql}`
      : `SELECT COUNT(*)::int AS "total_count",
        COUNT(*) FILTER (WHERE "request"."${priorityColumn}")::int AS "${PRIORITY_COUNT_ALIAS}"
  ${waitingFromSql}`;

  const { sources, prioritySource, skipsGrantHolders } = spec.inviteFiling;
  // One source reads `= 'a'`, several read `IN ('a', 'b')`.
  const quotedSourceList = sources.map((source) => `'${source}'`).join(', ');
  const sourceMatchSql =
    sources.length === 1 ? `= ${quotedSourceList}` : `IN (${quotedSourceList})`;
  const filingColumnsSql =
    prioritySource === null || priorityColumn === null
      ? '"user_id", "is_from_invite"'
      : `"user_id", "${priorityColumn}", "is_from_invite"`;
  const filingValuesSql =
    prioritySource === null || priorityColumn === null
      ? '$2::uuid, true'
      : `$2::uuid, bool_or("join_request"."source" = '${prioritySource}'), true`;
  const grantHolderFilterSql = skipsGrantHolders
    ? `\n   AND NOT ${holdsGrantSql('grant', '$2::uuid')}`
    : '';
  const inviteFiling = `INSERT INTO "${requests}" (${filingColumnsSql})
SELECT ${filingValuesSql}
  FROM "join_requests" "join_request"
 WHERE "join_request"."invite_id" = $1
   AND "join_request"."source" ${sourceMatchSql}${grantHolderFilterSql}
HAVING count(*) > 0
ON CONFLICT ("user_id") DO NOTHING`;

  return {
    requestInsert,
    requestDeleteByMember: `DELETE FROM "${requests}" WHERE "user_id" = $1`,
    requestOwn:
      priorityColumn === null
        ? `SELECT "created_at" FROM "${requests}" WHERE "user_id" = $1`
        : `SELECT "${priorityColumn}", "created_at" FROM "${requests}" WHERE "user_id" = $1`,
    requestPending: `SELECT 1 FROM "${requests}" WHERE "user_id" = $1`,
    requestFindById: `SELECT "user_id" FROM "${requests}" WHERE "id" = $1`,
    requestDismiss: isDismissAudited
      ? `DELETE FROM "${requests}" WHERE "id" = $1 RETURNING "user_id"`
      : `DELETE FROM "${requests}" WHERE "id" = $1`,
    waitingPage,
    waitingCount,
    inviteFiling,
    grantedAlert: `SELECT "member_account"."id" AS "user_id"
  FROM "${grants}" "access_grant"
 INNER JOIN "users" "member_account" ON "member_account"."id" = "access_grant"."user_id"
 WHERE "access_grant"."user_id" = $1
   AND "member_account"."status" = '${UserStatus.Active}'`,
    grantExists: `SELECT 1 FROM "${grants}" WHERE "user_id" = $1 LIMIT 1`,
  };
}

/**
 * Builds a feature's handle from its spec. Throws at load when a table,
 * source or the feature name is not a plain lower case identifier, or when
 * the invite filing spec cannot be written.
 */
export function defineFeatureAccess<
  Feature extends string,
  Row extends WaitingRequestRow,
  Item,
>(
  spec: FeatureAccessSpec<Feature, Row, Item>,
): FeatureAccess<Feature, Row, Item> {
  assertSpecIsWritable(spec);
  const holdsGrantSql = buildHoldsGrantSql(spec.tables.grants);
  return {
    spec,
    sql: buildSql(spec, holdsGrantSql),
    holdsGrantSql,
    refuse(refusal: FeatureAccessRefusal): HttpException {
      const code: FeatureAccessErrorCode<Feature> = `${spec.feature}_${refusal}`;
      return spec.error(code);
    },
  };
}
