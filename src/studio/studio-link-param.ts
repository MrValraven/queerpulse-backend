/**
 * Studio readable links: the pure helpers behind the `/studio/<playlist|album|
 * track>/<name>-<8 hex code>` link shape. The frontend mirror is
 * `queerpulse/src/features/studio/studioLinkParam.ts`, and both sides
 * share one slug table in their specs. This module imports nothing.
 *
 * A link param is `<slug>-<code>` or a bare `<code>`, where the code is the
 * first 8 hex characters of the item uuid. A full uuid is also accepted as a
 * param, so an old link keeps resolving.
 */

export const STUDIO_LINK_SLUG_MAX_LENGTH = 60;
export const STUDIO_LINK_PARAM_MAX_LENGTH = 120;
export const STUDIO_LINK_CODE_LENGTH = 8;

export type StudioLinkParam =
  { kind: 'id'; id: string } | { kind: 'code'; code: string; slug: string };

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const CODE_PATTERN = /^[0-9a-f]{8}$/;

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const COMBINING_MARKS_PATTERN = /[\u0300-\u036f]/g;

const NON_ALPHANUMERIC_RUN_PATTERN = /[^a-z0-9]+/g;

const EDGE_HYPHENS_PATTERN = /^-+|-+$/g;

/**
 * The readable part of a link param for an item name: accents folded away,
 * lower-case, every run outside `a-z0-9` one hyphen. A name with no latin
 * letters or digits gives ''. A slug over 60 characters is cut at the last
 * hyphen inside the first 60 (or at 60 when that cut already ends a word,
 * and a hard cut when there is no hyphen to cut at).
 */
export function studioLinkSlug(name: string): string {
  const folded = name
    .normalize('NFKD')
    .replace(COMBINING_MARKS_PATTERN, '')
    .toLowerCase()
    .replace(NON_ALPHANUMERIC_RUN_PATTERN, '-')
    .replace(EDGE_HYPHENS_PATTERN, '');
  if (folded.length <= STUDIO_LINK_SLUG_MAX_LENGTH) {
    return folded;
  }
  let cut = folded.slice(0, STUDIO_LINK_SLUG_MAX_LENGTH);
  if (folded.charAt(STUDIO_LINK_SLUG_MAX_LENGTH) !== '-') {
    const lastHyphenIndex = cut.lastIndexOf('-');
    if (lastHyphenIndex > 0) {
      cut = cut.slice(0, lastHyphenIndex);
    }
  }
  return cut.replace(EDGE_HYPHENS_PATTERN, '');
}

/** The first 8 hex characters of an item uuid, lower-cased. */
export function studioLinkCode(id: string): string {
  return id.slice(0, STUDIO_LINK_CODE_LENGTH).toLowerCase();
}

/** `<slug>-<code>`, or the bare code when the name leaves no slug. */
export function buildStudioLinkParam(id: string, name: string): string {
  const slug = studioLinkSlug(name);
  const code = studioLinkCode(id);
  return slug ? `${slug}-${code}` : code;
}

/**
 * Reads one link param: a uuid, a bare code or `<slug>-<code>`. Lower-cases
 * first and checks the length cap, so an uppercase spelling reads like its
 * lower-case form. Answers null for anything else.
 */
export function parseStudioLinkParam(rawParam: string): StudioLinkParam | null {
  if (rawParam.length > STUDIO_LINK_PARAM_MAX_LENGTH) {
    return null;
  }
  const param = rawParam.toLowerCase();
  if (UUID_PATTERN.test(param)) {
    return { kind: 'id', id: param };
  }
  const lastHyphenIndex = param.lastIndexOf('-');
  if (lastHyphenIndex === -1) {
    return CODE_PATTERN.test(param)
      ? { kind: 'code', code: param, slug: '' }
      : null;
  }
  const code = param.slice(lastHyphenIndex + 1);
  const slug = param.slice(0, lastHyphenIndex);
  if (!CODE_PATTERN.test(code) || !SLUG_PATTERN.test(slug)) {
    return null;
  }
  return { kind: 'code', code, slug };
}

/** The lowest and highest uuid that start with `code`, for a range lookup. */
export function studioLinkIdRange(code: string): {
  lowestId: string;
  highestId: string;
} {
  return {
    lowestId: `${code}-0000-0000-0000-000000000000`,
    highestId: `${code}-ffff-ffff-ffff-ffffffffffff`,
  };
}
