import {
  findCinemaShareLinkMatch,
  isOwnOriginCinemaUrl,
  textWithoutFirstCinemaShareLink,
} from '../cinema/cinema-share-link';
import {
  findStudioShareLinkMatch,
  isOwnOriginStudioUrl,
  textWithoutEveryStudioPreviewLink,
  textWithoutStudioShareLink,
} from '../studio/studio-share-link';

/**
 * SEC-119 + SEC-121: the one place member text is made safe for a lock
 * screen. A film link carries the film's title in its slug, a Studio share
 * link can carry a track or release name, and a Studio preview link carries a
 * bearer token. None of them may reach a push body, an `l10n` param or the
 * notification history, whatever message kind carried the text (a plain
 * message, or an image, GIF or document caption).
 */

/**
 * The text with every Cinema film link taken out. Each pass removes one link
 * and shortens the text, so the loop ends.
 */
export function textWithoutEveryCinemaShareLink(
  text: string,
  origins: readonly string[],
): string {
  let remaining = text;
  while (findCinemaShareLinkMatch(remaining, origins)) {
    const next = textWithoutFirstCinemaShareLink(remaining, origins);
    if (next.length >= remaining.length) {
      break;
    }
    remaining = next;
  }
  return remaining;
}

/**
 * The text with every Studio share link taken out. Each pass removes one link
 * and shortens the text, so the loop ends.
 */
export function textWithoutEveryStudioShareLink(
  text: string,
  origins: readonly string[],
): string {
  let remaining = text;
  for (
    let match = findStudioShareLinkMatch(remaining, origins);
    match !== null;
    match = findStudioShareLinkMatch(remaining, origins)
  ) {
    const next = textWithoutStudioShareLink(remaining, match);
    if (next.length >= remaining.length) {
      break;
    }
    remaining = next;
  }
  return remaining;
}

/**
 * Member text (a message body or a caption) as a message push may show it:
 * every Studio share link, every Cinema film link and every Studio preview
 * link taken out by the note rules. Text with none of them comes back as is.
 * Every message push text path reads its text through this.
 */
export function pushSafeMessageText(
  text: string,
  origins: readonly string[],
): string {
  return textWithoutEveryStudioPreviewLink(
    textWithoutEveryCinemaShareLink(
      textWithoutEveryStudioShareLink(text, origins),
      origins,
    ),
    origins,
  );
}

const CUT_EXCERPT_ELLIPSIS = '…';

/** Where a link candidate may start inside a run of non-whitespace. */
const CUT_LINK_CANDIDATE_START = /(?:https?:\/\/|\/(?:cinema|studio)\/)/gi;

/** A character a link candidate may follow inside one run. */
const CUT_LINK_BOUNDARY = /[([{<«'"]/;

/** A root-relative Cinema or Studio path, read case-blind. */
const RELATIVE_CINEMA_OR_STUDIO_PATH = /^\/(?:cinema|studio)\//i;

/** Openers left behind once the cut link after them is gone. */
const TRAILING_OPENERS = /[\s([{<«'"]+$/;

/**
 * An excerpt the server already cut (ending in `…`), as a push may show it:
 * whole film and preview links taken out, then a Cinema or Studio link the
 * cut left half there at the tail dropped, so neither a partial film slug nor
 * a partial preview token shows. Studio share links stay, since an excerpt
 * of a public post may name the persona's own release. Answers '' when
 * nothing readable is left.
 */
export function pushSafeCutExcerpt(
  excerpt: string,
  origins: readonly string[],
): string {
  const redacted = textWithoutEveryStudioPreviewLink(
    textWithoutEveryCinemaShareLink(excerpt, origins),
    origins,
  );
  if (!redacted.endsWith(CUT_EXCERPT_ELLIPSIS)) {
    return redacted;
  }
  const beforeEllipsis = redacted.slice(0, -CUT_EXCERPT_ELLIPSIS.length);
  const lastRunStart = beforeEllipsis.search(/\S+$/);
  if (lastRunStart === -1) {
    return redacted;
  }
  const cutLinkStart = cutLinkStartIn(
    beforeEllipsis.slice(lastRunStart),
    origins,
  );
  if (cutLinkStart === -1) {
    return redacted;
  }
  const kept = beforeEllipsis
    .slice(0, lastRunStart + cutLinkStart)
    .replace(TRAILING_OPENERS, '');
  return kept === '' ? '' : `${kept}${CUT_EXCERPT_ELLIPSIS}`;
}

/** Where an own-origin Cinema or Studio link starts in `run`, or -1. */
function cutLinkStartIn(run: string, origins: readonly string[]): number {
  for (const candidate of run.matchAll(CUT_LINK_CANDIDATE_START)) {
    const startIndex = candidate.index;
    if (startIndex > 0 && !CUT_LINK_BOUNDARY.test(run.charAt(startIndex - 1))) {
      continue;
    }
    const cutLink = run.slice(startIndex);
    const isOwnLink = RELATIVE_CINEMA_OR_STUDIO_PATH.test(cutLink)
      ? true
      : isOwnOriginCinemaUrl(cutLink, origins) ||
        isOwnOriginStudioUrl(cutLink, origins);
    return isOwnLink ? startIndex : -1;
  }
  return -1;
}
