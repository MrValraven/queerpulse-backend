import type { EntityManager } from 'typeorm';
import {
  linkableCinemaPersonaSql,
  visibleCinemaTitleSql,
} from './cinema-visibility';

/**
 * Stamps `owners_notified_at` on every credit that is linked to a listenable
 * persona, sits on a visible title and has not yet been announced, and
 * returns the claimed credit ids. `$1` is a title id or null, `$2` a credit
 * id or null. Because the stamp is the claim, a restore after a take down or
 * a second publish sends no second notice for a credit already stamped.
 */
export const CLAIM_CREDIT_NOTICES_SQL = `UPDATE "cinema_title_credits" "credit"
   SET "owners_notified_at" = now()
  FROM "cinema_titles" "title", "subprofiles" "persona"
 WHERE "title"."id" = "credit"."title_id"
   AND "persona"."id" = "credit"."persona_id"
   AND "credit"."owners_notified_at" IS NULL
   AND ($1::uuid IS NULL OR "credit"."title_id" = $1::uuid)
   AND ($2::uuid IS NULL OR "credit"."id" = $2::uuid)
   AND ${visibleCinemaTitleSql('title')}
   AND ${linkableCinemaPersonaSql('persona')}
RETURNING "credit"."id"`;

interface ClaimedCreditRow {
  id: string;
}

/**
 * Claims the credit notices for one title (publish, restore) or one credit (a
 * persona linked on a visible title) inside the caller's transaction. The
 * caller emits the notice events after the transaction commits, one per
 * returned id.
 */
export async function claimCreditNoticesWithin(
  manager: EntityManager,
  scope: { titleId: string } | { creditId: string },
): Promise<string[]> {
  const titleId = 'titleId' in scope ? scope.titleId : null;
  const creditId = 'creditId' in scope ? scope.creditId : null;
  // Under the Postgres driver an UPDATE ... RETURNING resolves to
  // `[rows, affectedCount]`.
  const result = await manager.query<
    [ClaimedCreditRow[], number] | ClaimedCreditRow[]
  >(CLAIM_CREDIT_NOTICES_SQL, [titleId, creditId]);
  const rows = isUpdateResult(result) ? result[0] : result;
  return rows.map((row) => row.id);
}

function isUpdateResult(
  result: [ClaimedCreditRow[], number] | ClaimedCreditRow[],
): result is [ClaimedCreditRow[], number] {
  return Array.isArray(result[0]);
}
