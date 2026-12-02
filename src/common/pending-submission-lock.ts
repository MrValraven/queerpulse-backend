import { Raw, type EntityManager } from 'typeorm';

/**
 * Serialises one member's submissions for one target until the surrounding
 * transaction ends (ENG-720, ENG-727).
 *
 * A pending dedupe is a read ("does this member already have a pending row
 * for this target?") followed by a write. Two requests sent at the same
 * moment would both read "no" and both write. Taking this lock first, inside
 * the transaction that does the read and the write, makes the second request
 * wait until the first one has committed, so its read sees the first row.
 *
 * Why a transaction-scoped advisory lock and no partial unique index: the
 * tables it guards already hold pending rows written while nothing refused a
 * duplicate, and a unique index over them would fail to build on deploy and
 * block every migration queued behind it. The lock needs no schema change.
 *
 * `scope` names the surface (`partner_application`, ...), and `targetKey` the
 * thing submitted about (a landlord id, a normalised business name). A
 * `hashtext` collision between two unrelated keys only makes those two
 * requests wait for each other; it never lets a duplicate through.
 */
export async function lockPendingSubmission(
  manager: Pick<EntityManager, 'query'>,
  scope: string,
  memberId: string,
  targetKey: string,
): Promise<void> {
  await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
    `${scope}:${memberId}:${targetKey}`,
  ]);
}

/**
 * The form a free-text target name is compared in: trimmed, inner runs of
 * whitespace folded to one space, lower case. Callers lock on it, and
 * `sameSubmissionName` compares a column in the same form.
 */
export function normalisedSubmissionName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * A `where` operator matching rows whose name column, normalised in SQL the
 * way `normalisedSubmissionName` normalises in TypeScript, equals `name`.
 * Equality only: a name carrying `%` or `_` is matched literally.
 *
 * `parameterName` must differ between two of these in one `where`, because
 * TypeORM merges every named parameter of a query into one map.
 */
export function sameSubmissionName(
  name: string,
  parameterName = 'pendingSubmissionName',
): ReturnType<typeof Raw> {
  return Raw(
    (columnAlias) =>
      `LOWER(REGEXP_REPLACE(BTRIM(${columnAlias}), '\\s+', ' ', 'g')) = :${parameterName}`,
    { [parameterName]: normalisedSubmissionName(name) },
  );
}
