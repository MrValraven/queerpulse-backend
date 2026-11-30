import type { EntityManager } from 'typeorm';

/**
 * Credit positions are unique per title and Postgres checks that index row by
 * row, so a reorder runs in two passes. The first moves every position out of
 * the way, the second writes the final 0-based order.
 */
export const SHIFT_CREDIT_POSITIONS_SQL = `UPDATE "cinema_title_credits" SET "position" = "position" + 1000 WHERE "title_id" = $1`;

export const ASSIGN_CREDIT_POSITIONS_SQL = `UPDATE "cinema_title_credits" "credit" SET "position" = "ordered"."ordinality" - 1
  FROM unnest($2::uuid[]) WITH ORDINALITY AS "ordered"("id", "ordinality")
 WHERE "credit"."id" = "ordered"."id" AND "credit"."title_id" = $1`;

/** Rewrites the positions of every credit of a title to match
 *  `orderedCreditIds` (the caller has already checked the list names each
 *  credit exactly once). Run it inside the caller's transaction. */
export async function rewriteCreditPositionsWithin(
  manager: EntityManager,
  titleId: string,
  orderedCreditIds: string[],
): Promise<void> {
  await manager.query(SHIFT_CREDIT_POSITIONS_SQL, [titleId]);
  await manager.query(ASSIGN_CREDIT_POSITIONS_SQL, [titleId, orderedCreditIds]);
}
