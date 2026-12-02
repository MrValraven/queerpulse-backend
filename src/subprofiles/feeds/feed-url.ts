import { isDefaultWebPort } from '../../link-preview/ssrf';
import { MAX_FEED_URL_LENGTH } from './feed-parse';

// The podcast-app pseudo-schemes a "subscribe" button hands out. Each wraps an
// ordinary web URL, with or without its own `http(s)://`.
const PODCAST_PSEUDO_SCHEME = /^(feed|itpc|pcast|podcast):(\/\/)?/i;

/**
 * Why a pasted feed address was refused, as the `code` of the 400 a preview or
 * connect answers.
 * - `FEED_URL_INVALID`: not an http(s) URL we could fetch (an empty value,
 *   another scheme, credentials in the URL, no host, too long).
 * - `FEED_URL_PORT_NOT_ALLOWED` (SEC-126): the URL names a port other than 80
 *   or 443. Feed fetches only ever dial those two, the rule SEC-45 set for
 *   link previews, so this refuses the address up front with its own reason.
 */
export const FEED_URL_INVALID = 'FEED_URL_INVALID';
export const FEED_URL_PORT_NOT_ALLOWED = 'FEED_URL_PORT_NOT_ALLOWED';
export type FeedUrlRejection =
  typeof FEED_URL_INVALID | typeof FEED_URL_PORT_NOT_ALLOWED;

export type FeedUrlCheck =
  | { isAccepted: true; url: string }
  | { isAccepted: false; reason: FeedUrlRejection };

/**
 * The URL a member pasted, as the absolute http(s) URL we fetch, or null when
 * it cannot be one. See {@link checkFeedUrl} for the rules; this is the same
 * check without the reason.
 */
export function normalizeFeedUrl(raw: string): string | null {
  const check = checkFeedUrl(raw);
  return check.isAccepted ? check.url : null;
}

/**
 * The URL a member pasted, as the absolute http(s) URL we fetch, or the reason
 * it cannot be one. A scheme-less value (`feeds.example.com/show`) and the
 * podcast pseudo-schemes (`feed://`, `itpc://`, `pcast://`, `podcast://`)
 * become https. Credentials in the URL are refused (they would be sent to
 * whatever host the feed redirects to) and the fragment is dropped (it never
 * reaches the server and would only split one feed into two "different"
 * URLs). A port other than 80 or 443 is refused (SEC-126). Whether the host is
 * public is decided at fetch time by the SSRF guard, never here.
 */
export function checkFeedUrl(raw: string): FeedUrlCheck {
  const invalid: FeedUrlCheck = { isAccepted: false, reason: FEED_URL_INVALID };
  let value = raw.trim();
  if (!value) return invalid;
  if (PODCAST_PSEUDO_SCHEME.test(value)) {
    value = value.replace(PODCAST_PSEUDO_SCHEME, '');
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
  } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    value = `https://${value}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return invalid;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return invalid;
  }
  if (parsed.username || parsed.password || !parsed.hostname) return invalid;
  if (!isDefaultWebPort(parsed)) {
    return { isAccepted: false, reason: FEED_URL_PORT_NOT_ALLOWED };
  }
  parsed.hash = '';
  const normalized = parsed.toString();
  return normalized.length <= MAX_FEED_URL_LENGTH
    ? { isAccepted: true, url: normalized }
    : invalid;
}
