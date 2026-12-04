import type {
  ContentModerationService,
  ContentModerationState,
} from './content-moderation.service';

/**
 * One typed source per moderation subject for both forms of the takedown
 * check: the SQL fragment a query splices in, and the row check a service
 * runs on rows it already holds. A caller names the subject and the row; the
 * subject types, the key columns and their casts, the hidden and removed
 * columns and the `content_moderation` read stay behind this module.
 *
 * Rules:
 * - `withheld`: hidden or removed. The rule of every public read that drops
 *   a taken-down subject entirely (personas, listings, members).
 * - `removed`: removed only. Counts that keep hidden content but drop a
 *   tombstone (community badge counts).
 * Hidden but not removed stays `ContentModerationService.excludeHidden`, the
 *   in-query rule of the reads that still render a tombstone.
 *
 * Both rules are monotone over `statesForAnyType`'s merged state (a subject
 * matches when any of its types matches), so the row form agrees with the SQL
 * `IN (types)` form. A rule that is not monotone (hidden and not removed)
 * would need unmerged reads, which is why it is not offered here.
 */
export type TakedownRule = 'withheld' | 'removed';

/**
 * Where the subject row sits in SQL. A plain alias renders its key columns as
 * `"alias"."column"`. A function hands back a ready SQL expression per key
 * column, for TypeORM `Raw` callbacks whose column path TypeORM quotes itself;
 * a uuid key then renders as `CAST(<expression> AS text)`, since TypeORM
 * quotes a property path only when a space, `=`, `)` or `,` follows it.
 */
export type SubjectRowSql = string | ((column: string) => string);

export interface SubjectSqlOptions {
  /** Defaults to `withheld`. */
  rule?: TakedownRule;
  /** The alias of the inner `content_moderation` row. Defaults to
   *  `<alias>_moderation` for an alias row; required for an expression row. */
  innerAlias?: string;
}

export interface BoundSubjectSqlOptions extends SubjectSqlOptions {
  /** The TypeORM parameter the subject type (or types) binds to. */
  parameterName: string;
}

/** A TypeORM `where` pair: `qb.andWhere(where.sql, where.parameters)`. */
export interface BoundSubjectSql {
  sql: string;
  parameters: Record<string, string | string[]>;
}

/** One key column of a subject: how SQL names it and how a row holds it. */
interface SubjectKey<KeyRow> {
  column: string;
  isUuid: boolean;
  valueOf: (row: KeyRow) => string;
}

export interface ModerationSubject<KeyRow> {
  /** The `content_moderation.subject_type` values a takedown is filed under. */
  readonly subjectTypes: readonly [string, ...string[]];
  /** True when the row carries no takedown under `rule`; subject types inlined. */
  notTakenDownSql(row: SubjectRowSql, options?: SubjectSqlOptions): string;
  /** True when the row carries a takedown under `rule`; for a SELECT column
   *  or an "is withdrawn" test. */
  takenDownSql(row: SubjectRowSql, options?: SubjectSqlOptions): string;
  /** `notTakenDownSql` with the subject type bound as a TypeORM parameter. */
  whereNotTakenDown(
    row: SubjectRowSql,
    options: BoundSubjectSqlOptions,
  ): BoundSubjectSql;
  /** The row check for one subject. */
  isTakenDown(
    moderation: ContentModerationService,
    row: KeyRow,
    rule?: TakedownRule,
  ): Promise<boolean>;
  /** The rows among `rows` that carry a takedown. One read; none for `[]`. */
  takenDownAmong<Row extends KeyRow>(
    moderation: ContentModerationService,
    rows: readonly Row[],
    rule?: TakedownRule,
  ): Promise<Set<Row>>;
  /** The rows among `rows` that carry no takedown, in input order. */
  dropTakenDown<Row extends KeyRow>(
    moderation: ContentModerationService,
    rows: readonly Row[],
    rule?: TakedownRule,
  ): Promise<Row[]>;
}

/** Whether a resolved state counts as taken down under `rule`. A missing
 *  state (no row) is never taken down. */
export function isTakenDownState(
  state: ContentModerationState | undefined,
  rule: TakedownRule = 'withheld',
): boolean {
  if (!state) return false;
  return rule === 'removed' ? state.removed : state.hidden || state.removed;
}

const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertPlainIdentifier(identifier: string, role: string): void {
  if (!PLAIN_IDENTIFIER.test(identifier)) {
    throw new Error(
      `Moderation subject SQL refused: the ${role} "${identifier}" is not a plain SQL identifier`,
    );
  }
}

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function keySql<KeyRow>(row: SubjectRowSql, key: SubjectKey<KeyRow>): string {
  if (typeof row === 'string') {
    const column = `"${row}"."${key.column}"`;
    return key.isUuid ? `${column}::text` : column;
  }
  const expression = row(key.column);
  return key.isUuid ? `CAST(${expression} AS text)` : expression;
}

function innerAliasFor(
  row: SubjectRowSql,
  options?: SubjectSqlOptions,
): string {
  const innerAlias =
    options?.innerAlias ??
    (typeof row === 'string' ? `${row}_moderation` : undefined);
  if (innerAlias === undefined) {
    throw new Error(
      'Moderation subject SQL refused: an expression row needs an explicit innerAlias',
    );
  }
  assertPlainIdentifier(innerAlias, 'inner alias');
  return innerAlias;
}

function ruleSql(innerAlias: string, rule: TakedownRule): string {
  const removed = `"${innerAlias}"."removed_at" IS NOT NULL`;
  return rule === 'removed'
    ? removed
    : `("${innerAlias}"."hidden_at" IS NOT NULL OR ${removed})`;
}

function matchSql(values: readonly string[]): string {
  const [onlyValue] = values;
  return values.length === 1 && onlyValue !== undefined
    ? `= ${onlyValue}`
    : `IN (${values.join(', ')})`;
}

function defineSubject<KeyRow>(
  subjectTypes: readonly [string, ...string[]],
  keys: readonly [SubjectKey<KeyRow>, ...SubjectKey<KeyRow>[]],
): ModerationSubject<KeyRow> {
  const isSingleType = subjectTypes.length === 1;

  const existsBody = (
    row: SubjectRowSql,
    typeMatch: string,
    options?: SubjectSqlOptions,
  ): string => {
    if (typeof row === 'string') assertPlainIdentifier(row, 'alias');
    const innerAlias = innerAliasFor(row, options);
    const keyMatch = matchSql(keys.map((key) => keySql(row, key)));
    return `SELECT 1 FROM "content_moderation" "${innerAlias}" WHERE "${innerAlias}"."subject_type" ${typeMatch} AND "${innerAlias}"."subject_id" ${keyMatch} AND ${ruleSql(innerAlias, options?.rule ?? 'withheld')}`;
  };
  const literalTypeMatch = matchSql(subjectTypes.map(sqlLiteral));

  // Reads states the way today's callers do, so their mocks keep answering:
  // a single-key check on a one-type subject reads `stateFor`, a page of a
  // one-type subject reads `statesFor`, several types read
  // `statesForAnyType`.
  const readStates = async (
    moderation: ContentModerationService,
    keyValues: readonly string[],
    isSingleCheck: boolean,
  ): Promise<Map<string, ContentModerationState>> => {
    const [onlyKeyValue] = keyValues;
    if (
      isSingleType &&
      isSingleCheck &&
      keyValues.length === 1 &&
      onlyKeyValue !== undefined
    ) {
      return new Map([
        [
          onlyKeyValue,
          await moderation.stateFor(subjectTypes[0], onlyKeyValue),
        ],
      ]);
    }
    return isSingleType
      ? moderation.statesFor(subjectTypes[0], keyValues)
      : moderation.statesForAnyType(subjectTypes, keyValues);
  };

  const rowKeyValues = (row: KeyRow): string[] =>
    keys.map((key) => key.valueOf(row));

  const takenDownRows = async <Row extends KeyRow>(
    moderation: ContentModerationService,
    rows: readonly Row[],
    rule: TakedownRule,
    isSingleCheck: boolean,
  ): Promise<Set<Row>> => {
    if (!rows.length) return new Set();
    const states = await readStates(
      moderation,
      rows.flatMap(rowKeyValues),
      isSingleCheck,
    );
    return new Set(
      rows.filter((row) =>
        rowKeyValues(row).some((keyValue) =>
          isTakenDownState(states.get(keyValue), rule),
        ),
      ),
    );
  };

  return {
    subjectTypes,
    notTakenDownSql: (row, options) =>
      `NOT EXISTS (${existsBody(row, literalTypeMatch, options)})`,
    takenDownSql: (row, options) =>
      `EXISTS (${existsBody(row, literalTypeMatch, options)})`,
    whereNotTakenDown: (row, options) => {
      assertPlainIdentifier(options.parameterName, 'parameter name');
      const typeMatch = isSingleType
        ? `= :${options.parameterName}`
        : `IN (:...${options.parameterName})`;
      return {
        sql: `NOT EXISTS (${existsBody(row, typeMatch, options)})`,
        parameters: {
          [options.parameterName]: isSingleType
            ? subjectTypes[0]
            : [...subjectTypes],
        },
      };
    },
    isTakenDown: async (moderation, row, rule = 'withheld') =>
      (await takenDownRows(moderation, [row], rule, true)).size > 0,
    takenDownAmong: (moderation, rows, rule = 'withheld') =>
      takenDownRows(moderation, rows, rule, false),
    dropTakenDown: async (moderation, rows, rule = 'withheld') => {
      const takenDown = await takenDownRows(moderation, rows, rule, false);
      return rows.filter((row) => !takenDown.has(row));
    },
  };
}

/** The `content_moderation.subject_type` a persona takedown is filed under. */
export const PERSONA_MODERATION_SUBJECT_TYPE = 'subprofile';

/**
 * A persona (`subprofiles`), keyed by its uuid as text. The uuid is what the
 * persona page reports with and survives every slug change and creator
 * transfer (migration `1824700000000-RekeyPersonaTakedownsToId`).
 */
export const PERSONA_MODERATION_SUBJECT: ModerationSubject<{ id: string }> =
  defineSubject(
    [PERSONA_MODERATION_SUBJECT_TYPE],
    [{ column: 'id', isUuid: true, valueOf: (row) => row.id }],
  );

/** The subject types a listing takedown can be filed under. */
export const LISTING_MODERATION_SUBJECT_TYPES = [
  'business',
  'listing',
] as const;

/** A directory listing (`listings`), keyed by its slug under either type. */
export const LISTING_MODERATION_SUBJECT: ModerationSubject<{ slug: string }> =
  defineSubject(LISTING_MODERATION_SUBJECT_TYPES, [
    { column: 'slug', isUuid: false, valueOf: (row) => row.slug },
  ]);

/** The subject type a member takedown is filed under. */
export const MEMBER_MODERATION_SUBJECT_TYPE = 'member';

/**
 * A member profile (`profiles`), keyed by its slug or its user id as text:
 * a report filed from the profile page stores the slug, one filed from a
 * member id stores the uuid, and either one takes the member down.
 */
export const MEMBER_MODERATION_SUBJECT: ModerationSubject<{
  slug: string;
  userId: string;
}> = defineSubject(
  [MEMBER_MODERATION_SUBJECT_TYPE],
  [
    { column: 'slug', isUuid: false, valueOf: (row) => row.slug },
    { column: 'user_id', isUuid: true, valueOf: (row) => row.userId },
  ],
);

/** A community post or reply, filed as `post` or `reply`, keyed by its uuid. */
export const POST_MODERATION_SUBJECT: ModerationSubject<{ id: string }> =
  defineSubject(
    ['post', 'reply'],
    [{ column: 'id', isUuid: true, valueOf: (row) => row.id }],
  );
