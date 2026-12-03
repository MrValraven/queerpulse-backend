import { isPublicCopyKey } from '../storage/storage-key';
import {
  COMMUNITY_PUBLIC_COPY_CANDIDATES,
  COMMUNITY_PUBLIC_COPY_SQL,
} from './eligibility/community.eligibility';
import {
  PERSONA_PUBLIC_COPY_CANDIDATES,
  PERSONA_PUBLIC_COPY_SQL,
} from './eligibility/persona.eligibility';
import {
  PROFILE_PUBLIC_COPY_CANDIDATES,
  PROFILE_PUBLIC_COPY_SQL,
} from './eligibility/profile.eligibility';
import type { PublicCopyCandidateSource } from './eligibility/public-copy-candidate-source';
import {
  PUBLIC_FACES_PUBLIC_COPY_CANDIDATES,
  PUBLIC_FACES_PUBLIC_COPY_SQL,
} from './eligibility/public-faces.eligibility';

/**
 * Whether the `public_copies` row aliased `pc` may be served to a signed-out
 * visitor right now: an OR of one fragment per surface family. Each fragment
 * checks the surface's own public gate (the same conditions its public read
 * applies) and that `pc.source_key` still equals the live column value, so a
 * surface that turns private, or a source that is replaced, stops serving on
 * the next request. Takes no parameters, so the files route and the nightly
 * prune share it.
 */
export const PUBLIC_COPY_ELIGIBLE_SQL = `(
  ${PROFILE_PUBLIC_COPY_SQL}
  OR ${COMMUNITY_PUBLIC_COPY_SQL}
  OR ${PERSONA_PUBLIC_COPY_SQL}
  OR ${PUBLIC_FACES_PUBLIC_COPY_SQL}
)`;

/** Every surface's backfill targets, in the order the CLI walks them. */
export const PUBLIC_COPY_CANDIDATE_SOURCES: readonly PublicCopyCandidateSource[] =
  [
    ...PROFILE_PUBLIC_COPY_CANDIDATES,
    ...COMMUNITY_PUBLIC_COPY_CANDIDATES,
    ...PERSONA_PUBLIC_COPY_CANDIDATES,
    ...PUBLIC_FACES_PUBLIC_COPY_CANDIDATES,
  ];

/** The one method this check needs from a TypeORM runner. */
export interface PublicCopyQueryable {
  query: (sql: string, params: unknown[]) => Promise<unknown[]>;
}

/** The statement `isServablePublicCopyKey` runs, exported for its spec. */
export const SERVABLE_PUBLIC_COPY_SQL = `SELECT 1 FROM "public_copies" "pc"
  WHERE "pc"."public_key" = $1
    AND ${PUBLIC_COPY_ELIGIBLE_SQL}
  LIMIT 1`;

/**
 * `GET /files/*` for a `public-copies/` key: true only while a row names the
 * key and its surface is still public with the same source. A value that is
 * no public copy key answers false without a query. Plain SQL through any
 * runner, so the files route needs no import of this module.
 */
export async function isServablePublicCopyKey(
  queryable: PublicCopyQueryable,
  publicKey: string,
): Promise<boolean> {
  if (!isPublicCopyKey(publicKey)) {
    return false;
  }
  const rows = await queryable.query(SERVABLE_PUBLIC_COPY_SQL, [publicKey]);
  return rows.length > 0;
}
