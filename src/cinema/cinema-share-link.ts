import {
  isOwnOriginPathUrl,
  postTextWithoutStudioShareLink,
  textWithoutStudioShareLink,
  trimShareLinkCandidate,
} from '../studio/studio-share-link';
import { CINEMA_LIMITS } from './cinema.constants';

/**
 * Cinema share links: the backend reader of a link to one film. A film link is
 * an absolute URL on one of this deployment's frontend origins, or a
 * root-relative path, shaped `/cinema/films/<slug>` with an optional
 * `/watch` ending. The query and fragment are ignored. Filmmaker pages, the
 * Cinema home and every other `/cinema` path stay plain links.
 *
 * This module imports only the Studio share-link helpers and the Cinema
 * constants, so feed, push, digest and link preview can read it without
 * pulling in any Cinema service.
 */

export interface CinemaShareLink {
  kind: 'film';
  slug: string;
  /** The canonical root-relative form: `/cinema/films/<slug>`. */
  path: string;
}

/** A Cinema link found in free text: the link, the exact substring and where it starts. */
export interface CinemaShareLinkMatch {
  link: CinemaShareLink;
  url: string;
  index: number;
}

export const CINEMA_FILM_LINK_PATH_PATTERN =
  /^\/cinema\/films\/([a-z0-9]+(?:-[a-z0-9]+)*)(?:\/watch)?$/;

const RELATIVE_PATH_PREFIX = '/cinema/';

/** Resolves a root-relative path. The placeholder host is never read. */
const RELATIVE_PATH_BASE = 'http://cinema-share.invalid';

/**
 * A URL candidate in free text: a run of non-whitespace that starts with
 * `http://`, `https://` or `/cinema/`, at the start of the text or after
 * whitespace or an opening bracket or quote (`«` included for European
 * Portuguese). The boundary keeps `example.com/cinema/films/a` (another host
 * typed without a scheme) from reading as a root-relative path.
 */
const URL_CANDIDATE_PATTERN =
  /(?<=^|[\s([{<«'"])(?:https?:\/\/|\/cinema\/)\S*/gi;

const CINEMA_PATH_PATTERN = /^\/cinema(?:\/|$)/i;

/** One URL to a Cinema film link, or null when it is anything else. */
export function parseCinemaShareLink(
  url: string,
  origins: readonly string[],
): CinemaShareLink | null {
  return parseWithOriginSet(url, toOriginSet(origins));
}

/**
 * The first Cinema film link in free text, with the exact substring (trailing
 * punctuation trimmed) and its start index. A candidate that does not parse
 * is skipped, so the first link that does parse wins.
 */
export function findCinemaShareLinkMatch(
  text: string,
  origins: readonly string[],
): CinemaShareLinkMatch | null {
  const originSet = toOriginSet(origins);
  for (const candidate of text.matchAll(URL_CANDIDATE_PATTERN)) {
    const url = trimShareLinkCandidate(candidate[0]);
    const link = parseWithOriginSet(url, originSet);
    if (link) {
      return { link, url, index: candidate.index };
    }
  }
  return null;
}

/** The text with the matched link taken out, read as Studio notes are read. */
export function textWithoutCinemaShareLink(
  text: string,
  match: CinemaShareLinkMatch,
): string {
  return textWithoutStudioShareLink(text, {
    url: match.url,
    index: match.index,
  });
}

/** The post-surface reading: a markdown link around the match reads as its label. */
export function postTextWithoutCinemaShareLink(
  text: string,
  match: CinemaShareLinkMatch,
): string {
  return postTextWithoutStudioShareLink(text, {
    url: match.url,
    index: match.index,
  });
}

/**
 * The text with its first Cinema film link taken out (post-surface reading).
 * Text with no Cinema film link comes back as is.
 */
export function textWithoutFirstCinemaShareLink(
  text: string,
  origins: readonly string[],
): string {
  const match = findCinemaShareLinkMatch(text, origins);
  return match ? postTextWithoutCinemaShareLink(text, match) : text;
}

/** True for any `/cinema` path on one of `origins`, encoded spellings included. */
export function isOwnOriginCinemaUrl(
  url: string,
  origins: readonly string[],
): boolean {
  return isOwnOriginPathUrl(url, origins, CINEMA_PATH_PATTERN);
}

function parseWithOriginSet(
  url: string,
  originSet: ReadonlySet<string>,
): CinemaShareLink | null {
  const parsed = parsedOnOwnOrigin(url.trim(), originSet);
  if (!parsed) {
    return null;
  }
  const pathMatch = CINEMA_FILM_LINK_PATH_PATTERN.exec(parsed.pathname);
  const slug = pathMatch?.[1];
  if (
    slug === undefined ||
    slug.length < 1 ||
    slug.length > CINEMA_LIMITS.slugMaxLength
  ) {
    return null;
  }
  return { kind: 'film', slug, path: `/cinema/films/${slug}` };
}

function parsedOnOwnOrigin(
  url: string,
  originSet: ReadonlySet<string>,
): URL | null {
  if (url.startsWith(RELATIVE_PATH_PREFIX)) {
    return parsedUrlOrNull(url, RELATIVE_PATH_BASE);
  }
  const parsed = parsedUrlOrNull(url);
  const hasUserinfo =
    parsed !== null && (parsed.username !== '' || parsed.password !== '');
  return parsed && !hasUserinfo && originSet.has(parsed.origin) ? parsed : null;
}

/** Each configured origin in `URL.origin` form; one that does not parse names nothing. */
function toOriginSet(origins: readonly string[]): Set<string> {
  const originSet = new Set<string>();
  for (const origin of origins) {
    const parsed = parsedUrlOrNull(origin.trim());
    if (parsed && parsed.origin !== 'null') {
      originSet.add(parsed.origin);
    }
  }
  return originSet;
}

function parsedUrlOrNull(url: string, base?: string): URL | null {
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
}
