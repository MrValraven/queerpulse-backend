/**
 * Cinema records nothing about what a member watches, searches, filters by or
 * declares. The request log and the HTTP metrics skip every member Cinema
 * route, and Sentry drops their URL, query string and body, so no title slug,
 * search term, `madeBy` filter or identity tag sits beside a member id.
 * Screener URLs, submission notes and identity tags also ride staff routes
 * (submission review and credit edits), so Sentry drops those bodies too while
 * the staff routes stay in the request log as usual. A staff submission or
 * title search (`q`) rides the query string, so the request log and Sentry
 * drop the query string of `/admin/cinema/submissions*` and
 * `/admin/cinema/titles*` and keep the path.
 *
 * A film search rides the shared search route, and the film query runs for
 * `type=film` and for an untyped search too (the Cmd-K palette and the All
 * tab send no `type`). So the request log, the HTTP metrics and Sentry skip
 * every `/search` request except one typed to another result type
 * (`type=member`): no search term sits beside a member id (SEC-140).
 *
 * The Mux webhook (`/cinema/webhooks/...`) is a server-to-server call that
 * names no member, so it is logged as usual. Its body names a Mux asset, so
 * Sentry drops the body.
 *
 * This module imports nothing: `instrument.ts` reads it before `Sentry.init`.
 */

/** Any member Cinema path, with an optional `/v<n>` prefix, except the webhooks. */
const CINEMA_MEMBER_PATH_PATTERN =
  /^(?:\/v\d+)?\/cinema\/(?!webhooks(?:\/|$))/i;

/**
 * Saving or unsaving a film (`PUT` or `DELETE /me/saved/film:<id>`, the colon
 * possibly percent-encoded) names a film beside the member, so it is a member
 * Cinema route too.
 */
const CINEMA_SAVED_FILM_PATH_PATTERN =
  /^(?:\/v\d+)?\/me\/saved\/film(?::|%3A)[^/]+\/?$/i;

/** Routes whose bodies hold screener URLs, submission notes, identity tags or Mux ids. */
const CINEMA_PRIVATE_BODY_PATTERNS = [
  /^(?:\/v\d+)?\/cinema\/submissions\/?$/i,
  /^(?:\/v\d+)?\/cinema\/credits\/[^/]+\/identity-tags\/?$/i,
  /^(?:\/v\d+)?\/admin\/cinema\/submissions(?:\/|$)/i,
  /^(?:\/v\d+)?\/admin\/cinema\/credits(?:\/|$)/i,
  // The Mux webhook body names an asset, an upload and a playback id.
  /^(?:\/v\d+)?\/cinema\/webhooks(?:\/|$)/i,
];

/** Staff routes whose query string can hold a search term (`q`) or a filter. */
const CINEMA_STAFF_QUERY_PATTERN =
  /^(?:\/v\d+)?\/admin\/cinema\/(?:submissions|titles)(?:\/|$)/i;

/** What a staff Cinema query string is replaced with in the request log. */
export const REDACTED_CINEMA_STAFF_QUERY = '[query]';

/** The shared search route, with an optional `/v<n>` prefix. */
const SEARCH_PATH_PATTERN = /^(?:\/v\d+)?\/search\/?$/i;

/** A frontend page under `/cinema`, the hub included. */
const CINEMA_PAGE_PATTERN = /^(?:\/v\d+)?\/cinema(?:\/|$)/i;

/** The path of an absolute URL or of a path with a query string, or null when it cannot be read. */
function readPath(url: unknown): string | null {
  if (typeof url !== 'string' || url.length === 0) {
    return null;
  }
  if (url.startsWith('/') && !url.startsWith('//')) {
    const [path = ''] = url.split(/[?#]/);
    return path;
  }
  try {
    return new URL(url, 'http://placeholder.invalid').pathname;
  } catch {
    return null;
  }
}

/**
 * Answers whether a request URL is a member Cinema route: any `/cinema/...`
 * path (an optional `/v<n>` prefix, any query string) except
 * `/cinema/webhooks/...`, or a saved film path (`/me/saved/film:<id>`). Staff routes under `/admin/cinema/` answer false.
 */
export function isCinemaMemberRequest(url: string | undefined): boolean {
  const path = readPath(url);
  return (
    path !== null &&
    (CINEMA_MEMBER_PATH_PATTERN.test(path) ||
      CINEMA_SAVED_FILM_PATH_PATTERN.test(path))
  );
}

/** The `type` values of a query string (no leading `?`). */
function typeValuesOfQuery(query: string): string[] {
  return new URLSearchParams(query).getAll('type');
}

/** The `type` values of a URL's query string, or none when it has no query. */
function typeValuesOfUrl(url: string): string[] {
  const queryStartIndex = url.indexOf('?');
  if (queryStartIndex === -1) {
    return [];
  }
  const [query = ''] = url.slice(queryStartIndex + 1).split('#');
  return typeValuesOfQuery(query);
}

/** The `type` values of a Sentry `query_string` (string, pairs or object). */
function typeValuesOfQueryString(queryString: unknown): unknown[] {
  if (typeof queryString === 'string') {
    return typeValuesOfQuery(queryString.replace(/^\?/, ''));
  }
  const toList = (value: unknown): unknown[] =>
    Array.isArray(value) ? value : [value];
  if (Array.isArray(queryString)) {
    return queryString.flatMap((pair: unknown) =>
      Array.isArray(pair) && pair[0] === 'type' ? toList(pair[1]) : [],
    );
  }
  if (queryString && typeof queryString === 'object') {
    const value = (queryString as Record<string, unknown>).type;
    return value === undefined ? [] : toList(value);
  }
  return [];
}

/**
 * Whether a search with these `type` values runs the film query. The search
 * service runs it when `type` is absent or `film`, so no `type` at all, any
 * `film` value (any casing, repeated `type` included) or a value that cannot
 * be read as another result type (empty or not a string) answers true. Only a
 * search typed to other result types (`type=member`) answers false.
 */
function runsFilmQuery(typeValues: readonly unknown[]): boolean {
  if (typeValues.length === 0) {
    return true;
  }
  return typeValues.some(
    (value) =>
      typeof value !== 'string' ||
      value.length === 0 ||
      value.toLowerCase() === 'film',
  );
}

/**
 * Answers whether a request URL is a Cinema film search: the shared search
 * route (`/search`, an optional `/v<n>` prefix) whose query runs the film
 * query, that is an untyped search or one with `type=film` (SEC-140).
 */
export function isCinemaSearchRequest(url: unknown): boolean {
  const path = readPath(url);
  if (typeof url !== 'string' || path === null) {
    return false;
  }
  if (!SEARCH_PATH_PATTERN.test(path)) {
    return false;
  }
  return runsFilmQuery(typeValuesOfUrl(url));
}

/**
 * Answers whether a request body can hold a screener URL, a submission note
 * or an identity tag: a film submission, a credit's identity tags, and any
 * staff submission or credit route.
 */
export function isCinemaPrivateBodyRequest(url: string | undefined): boolean {
  const path = readPath(url);
  return (
    path !== null &&
    CINEMA_PRIVATE_BODY_PATTERNS.some((pattern) => pattern.test(path))
  );
}

/**
 * Answers whether a request URL is a staff submission or title route
 * (`/admin/cinema/submissions...`, `/admin/cinema/titles...`), whose query
 * string can hold a search term.
 */
export function isCinemaStaffQueryRequest(url: string | undefined): boolean {
  const path = readPath(url);
  return path !== null && CINEMA_STAFF_QUERY_PATTERN.test(path);
}

/** The path of a URL with its query string and fragment cut off. */
function cutQuery(url: string): string {
  const queryStartIndex = url.search(/[?#]/);
  return queryStartIndex === -1 ? url : url.slice(0, queryStartIndex);
}

/**
 * The request log's half of the staff rule: a staff submission or title URL
 * keeps its path (the route stays readable for debugging) and swaps its query
 * string for `[query]`. Every other URL comes back unchanged.
 */
export function redactCinemaStaffQuery(url: string): string;
export function redactCinemaStaffQuery(
  url: string | undefined,
): string | undefined;
export function redactCinemaStaffQuery(
  url: string | undefined,
): string | undefined {
  if (typeof url !== 'string' || !isCinemaStaffQueryRequest(url)) {
    return url;
  }
  const path = cutQuery(url);
  return path.length === url.length
    ? url
    : `${path}?${REDACTED_CINEMA_STAFF_QUERY}`;
}

/** The request fields of a Sentry event that can carry a Cinema URL. */
export interface CinemaRequestFields {
  url?: string;
  query_string?: unknown;
  data?: unknown;
  method?: string;
  headers?: Record<string, unknown>;
}

/**
 * Sentry's half of the member rule: a member Cinema request reaches an error
 * report with its URL, query string and body removed. Answers whether it
 * removed anything.
 */
export function dropCinemaMemberUrl(
  request: CinemaRequestFields | undefined,
): boolean {
  if (!request || !isCinemaMemberRequest(request.url)) {
    return false;
  }
  delete request.url;
  delete request.query_string;
  delete request.data;
  return true;
}

/**
 * Sentry's half of the film search rule: a film search (an untyped search or
 * one with `type=film`) reaches an error report with its URL, query string,
 * body and every `Referer` header removed. The `type` can sit in `url` or in
 * `query_string`, so both are read together, and the frontend search page
 * (`/search?q=<text>`) repeats it in the Referer. Answers whether it removed
 * anything.
 */
export function dropCinemaSearchUrl(
  request: CinemaRequestFields | undefined,
): boolean {
  if (!request) {
    return false;
  }
  const isSearchPath = SEARCH_PATH_PATTERN.test(readPath(request.url) ?? '');
  if (!isSearchPath || typeof request.url !== 'string') {
    return false;
  }
  const typeValues = [
    ...typeValuesOfUrl(request.url),
    ...typeValuesOfQueryString(request.query_string),
  ];
  if (!runsFilmQuery(typeValues)) {
    return false;
  }
  delete request.url;
  delete request.query_string;
  delete request.data;
  if (request.headers) {
    for (const headerName of Object.keys(request.headers)) {
      if (headerName.toLowerCase() === 'referer') {
        delete request.headers[headerName];
      }
    }
  }
  return true;
}

/**
 * Sentry's half of the staff rule: a staff submission or title request loses
 * its query string, both inside `url` and as `query_string`. Answers whether
 * it removed anything.
 */
export function dropCinemaStaffQuery(
  request: { url?: string; query_string?: unknown } | undefined,
): boolean {
  if (!request || !isCinemaStaffQueryRequest(request.url)) {
    return false;
  }
  const hadQueryString = request.query_string !== undefined;
  delete request.query_string;
  if (typeof request.url === 'string') {
    const path = cutQuery(request.url);
    if (path.length !== request.url.length) {
      request.url = path;
      return true;
    }
  }
  return hadQueryString;
}

/**
 * Removes the attached body from a Sentry request when it is a Cinema route
 * that carries screener URLs, submission notes or identity tags. Every other
 * request keeps its body.
 */
export function dropCinemaPrivateRequestBody(
  request: { url?: string; data?: unknown } | undefined,
): void {
  if (request && isCinemaPrivateBodyRequest(request.url)) {
    delete request.data;
  }
}

/**
 * Removes the `Referer` header (any key casing) from a Sentry request when it
 * names a `/cinema/...` page, or cannot be read. Answers whether it removed
 * anything.
 */
export function dropCinemaReferer(
  request: { headers?: Record<string, unknown> } | undefined,
): boolean {
  const headers = request?.headers;
  if (!headers) {
    return false;
  }
  let hasDropped = false;
  for (const headerName of Object.keys(headers)) {
    if (headerName.toLowerCase() !== 'referer') {
      continue;
    }
    const value = headers[headerName];
    if (typeof value !== 'string') {
      delete headers[headerName];
      hasDropped = true;
      continue;
    }
    const path = readPath(value);
    // An unreadable referer cannot be shown to be harmless.
    if (path === null || CINEMA_PAGE_PATTERN.test(path)) {
      delete headers[headerName];
      hasDropped = true;
    }
  }
  return hasDropped;
}

/** Whether an outgoing-request breadcrumb URL names a member Cinema route. */
export function isCinemaBreadcrumbUrl(url: unknown): boolean {
  return typeof url === 'string' && isCinemaMemberRequest(url);
}

/**
 * Whether a breadcrumb URL is a call to the Mux API (`api.mux.com`), whose
 * path names an asset or an upload. Reads the host only, so an unreadable URL
 * answers false.
 */
export function isMuxApiBreadcrumbUrl(url: unknown): boolean {
  if (typeof url !== 'string') {
    return false;
  }
  try {
    return new URL(url).hostname.toLowerCase() === 'api.mux.com';
  } catch {
    return false;
  }
}
