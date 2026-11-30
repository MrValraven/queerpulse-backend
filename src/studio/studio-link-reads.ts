import { HttpException, HttpStatus } from '@nestjs/common';
import { Repository } from 'typeorm';
import {
  StudioLinkParam,
  studioLinkIdRange,
  studioLinkSlug,
} from './studio-link-param';
import { studioError } from './studio.constants';

/**
 * Studio readable links: how a read route finds its item from a link param.
 * A uuid param reads that id. A code param looks up every id that starts
 * with the code (a primary-key range search, at most
 * `STUDIO_LINK_CANDIDATE_LIMIT` rows), reads each candidate through the
 * route's own read, so today's visibility rules decide per candidate, and
 * picks one. A candidate the viewer cannot see answers like a missing id,
 * so a link never tells a viewer that a hidden item shares its code.
 */

export const STUDIO_LINK_CANDIDATE_LIMIT = 10;

export interface StudioLinkReadOptions<Response> {
  linkParam: StudioLinkParam;
  findCandidateIds: (code: string) => Promise<string[]>;
  readById: (id: string) => Promise<Response>;
  nameOf: (response: Response) => string;
  notFound: () => HttpException;
}

/** What one candidate read answered a viewer who can see it: the response,
 *  or the refusal it carries (a 410 for a withdrawn or withheld item). */
type VisibleCandidateOutcome<Response> =
  | { isReadable: true; response: Response }
  | { isReadable: false; error: HttpException };

/**
 * Reads the item a link param names, as the viewer may see it. With one
 * visible candidate the slug does not matter, so a renamed item keeps its
 * old links. With several, the slug picks the one whose name it spells, and
 * anything else answers `studio_link_ambiguous`.
 */
export async function readByStudioLinkParam<Response>(
  options: StudioLinkReadOptions<Response>,
): Promise<Response> {
  const { linkParam, findCandidateIds, readById, nameOf, notFound } = options;
  if (linkParam.kind === 'id') {
    return readById(linkParam.id);
  }
  const candidateIds = await findCandidateIds(linkParam.code);
  const visibleOutcomes: VisibleCandidateOutcome<Response>[] = [];
  // One read at a time: the limit keeps the loop short, and each read
  // stays as cheap as the uuid route it mirrors.
  for (const candidateId of candidateIds) {
    const outcome = await readVisibleCandidate(readById, candidateId);
    if (outcome) {
      visibleOutcomes.push(outcome);
    }
  }
  const [firstOutcome] = visibleOutcomes;
  if (!firstOutcome) {
    throw notFound();
  }
  if (visibleOutcomes.length === 1) {
    if (firstOutcome.isReadable) {
      return firstOutcome.response;
    }
    throw firstOutcome.error;
  }
  const slugMatches = visibleOutcomes.flatMap((outcome) =>
    outcome.isReadable &&
    studioLinkSlug(nameOf(outcome.response)) === linkParam.slug
      ? [outcome.response]
      : [],
  );
  const [onlySlugMatch] = slugMatches;
  if (slugMatches.length === 1 && onlySlugMatch !== undefined) {
    return onlySlugMatch;
  }
  throw studioError('studio_link_ambiguous');
}

/** One candidate read. A 404 is a candidate the viewer cannot see, so it
 *  answers null; any other HTTP refusal is a visible item. A non-HTTP error
 *  is a fault and goes up as it is. */
async function readVisibleCandidate<Response>(
  readById: (id: string) => Promise<Response>,
  candidateId: string,
): Promise<VisibleCandidateOutcome<Response> | null> {
  try {
    return { isReadable: true, response: await readById(candidateId) };
  } catch (error) {
    if (!(error instanceof HttpException)) {
      throw error;
    }
    if (error.getStatus() === Number(HttpStatus.NOT_FOUND)) {
      return null;
    }
    return { isReadable: false, error };
  }
}

/** The ids that start with `code`, lowest first, at most
 *  `STUDIO_LINK_CANDIDATE_LIMIT`. The range keeps the primary-key index in
 *  play. */
export async function findStudioLinkCandidateIds(
  repository: Repository<{ id: string }>,
  code: string,
): Promise<string[]> {
  const rows = await repository
    .createQueryBuilder('item')
    .select('item.id', 'id')
    .where('item.id BETWEEN :lowestId AND :highestId', studioLinkIdRange(code))
    .orderBy('item.id', 'ASC')
    .limit(STUDIO_LINK_CANDIDATE_LIMIT)
    .getRawMany<{ id: string }>();
  return rows.map((row) => row.id);
}
