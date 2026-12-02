import { BadRequestException } from '@nestjs/common';

/** The source label for a visit with no utm_source and no outside referrer. */
export const DIRECT_LANDING_SOURCE = 'direct';

/** Matches `landing_visit_daily.source` (varchar 64). */
export const LANDING_SOURCE_MAX_LENGTH = 64;

/**
 * Clamps a client-supplied source label into the stored shape: lowercase,
 * every character outside `[a-z0-9._-]` becomes `-`, leading and trailing
 * dashes are trimmed, and the result is cut to 64 characters. An empty result
 * becomes `direct`. Never rejects: any input maps to a valid label.
 *
 * The frontend applies the same rule before sending, so this is the server's
 * guarantee for clients that skip it.
 */
export function normalizeLandingSource(raw?: string): string {
  if (typeof raw !== 'string') return DIRECT_LANDING_SOURCE;
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, LANDING_SOURCE_MAX_LENGTH)
    .replace(/-+$/, '');
  return normalized.length > 0 ? normalized : DIRECT_LANDING_SOURCE;
}

/** The one bucket every source label outside the allowlist folds into. */
export const OTHER_LANDING_SOURCE = 'other';

/**
 * The source labels the counter keeps apart (ENG-718). The beacon sends a
 * `utm_source` tag, else the outside referrer's hostname without `www.`, else
 * `direct` (`computeLandingSource` in the frontend). Both utm tags and
 * hostnames are open-ended, so without this list every new label any script
 * sends would open a new daily row. The list holds the campaign tags the
 * team's own links use and the referrers a visitor really arrives from;
 * anything else is counted once under `other`, which keeps the table at a
 * fixed number of rows per day and the counts anonymous.
 */
export const LANDING_SOURCE_ALLOWLIST: ReadonlySet<string> = new Set([
  DIRECT_LANDING_SOURCE,
  // Campaign tags (`?utm_source=`) on the team's own links, flyers and posts.
  'ig',
  'instagram',
  'facebook',
  'x',
  'twitter',
  'tiktok',
  'linkedin',
  'bluesky',
  'threads',
  'mastodon',
  'whatsapp',
  'telegram',
  'signal',
  'newsletter',
  'email',
  'share',
  'flyer',
  'poster',
  'qr',
  'linktree',
  // Referrer hostnames, as the beacon sends them (no `www.`).
  'google.com',
  'google.pt',
  'bing.com',
  'duckduckgo.com',
  'search.yahoo.com',
  'ecosia.org',
  'search.brave.com',
  'instagram.com',
  'l.instagram.com',
  'facebook.com',
  'm.facebook.com',
  'l.facebook.com',
  'lm.facebook.com',
  't.co',
  'x.com',
  'twitter.com',
  'linkedin.com',
  'lnkd.in',
  'reddit.com',
  'old.reddit.com',
  'tiktok.com',
  'youtube.com',
  'threads.net',
  'bsky.app',
  'mastodon.social',
  'linktr.ee',
  'web.whatsapp.com',
  't.me',
  'web.telegram.org',
  'discord.com',
]);

/**
 * The label a visit is counted under: the normalized source when it is on
 * `LANDING_SOURCE_ALLOWLIST`, else `other`.
 */
export function landingSourceBucket(raw?: string): string {
  const normalized = normalizeLandingSource(raw);
  return LANDING_SOURCE_ALLOWLIST.has(normalized)
    ? normalized
    : OTHER_LANDING_SOURCE;
}

/** The pages that count visits. Matches `landing_visit_daily.page`. */
export const LANDING_VISIT_PAGES = ['home', 'studio'] as const;
export type LandingVisitPage = (typeof LANDING_VISIT_PAGES)[number];

/** The page a visit belongs to when the beacon or the admin read names none. */
export const DEFAULT_LANDING_VISIT_PAGE: LandingVisitPage = 'home';

/**
 * Reads a page name from a query string. An absent value reads `home`; any
 * other value outside `LANDING_VISIT_PAGES` is a 400 with reason
 * `invalid_page`, in the shape of the admin route's `invalid_range`.
 */
export function parseLandingVisitPage(
  raw: string | undefined,
): LandingVisitPage {
  if (raw === undefined) return DEFAULT_LANDING_VISIT_PAGE;
  const matchingPage = LANDING_VISIT_PAGES.find(
    (allowedPage) => allowedPage === raw,
  );
  if (matchingPage === undefined) {
    throw new BadRequestException({
      message: `page must be one of ${LANDING_VISIT_PAGES.join(', ')}.`,
      reason: 'invalid_page',
    });
  }
  return matchingPage;
}
