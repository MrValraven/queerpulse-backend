import * as Sentry from '@sentry/node';
// Zero-dependency by construction (see the module header there), so importing
// it here cannot load `http`, `express` or `pg` ahead of `Sentry.init` and the
// "must be the first import" property below still holds. Never let this file
// grow an import that reaches the Nest container.
import {
  isSensitiveQueryParameter,
  redactSensitiveQueryParameters,
  redactSensitiveQueryString,
  REDACTED_QUERY_VALUE,
} from './common/redact-url';
// Also import-free, for the same reason.
import {
  dropStudioListeningReferer,
  dropStudioListeningUrl,
} from './studio/studio-request-log';
// Also import-free, for the same reason.
import {
  dropCreatorDraftReferer,
  dropCreatorDraftUrl,
  isCreatorDraftRequest,
} from './creator-drafts/creator-draft-request-log';
// Also import-free, for the same reason.
import {
  dropLeadsReferer,
  dropLeadsUrl,
  isLeadsRequest,
} from './leads/leads-request-log';
// Also import-free, for the same reason.
import {
  dropCulturalProductionReferer,
  dropCulturalProductionUrl,
  isCulturalProductionRequest,
} from './cultural-production/cultural-production-request-log';
// Also import-free, for the same reason.
import { dropVjReferer, dropVjUrl, isVjRequest } from './vj/vj-request-log';
// Also import-free, for the same reason.
import { dropLandingVisitRequest } from './landing/landing-visit-request-log';
// Also import-free, for the same reason.
import { dropStudioLandingPublicRequest } from './studio/studio-landing-request-log';
// Also import-free, for the same reason.
import { dropCommunityGivingRequestBody } from './communities/community-giving-request-log';
// Also import-free, for the same reason.
import { dropStudioMoneyRequestBody } from './studio/studio-purchase-request-log';
// Also import-free, for the same reason.
import {
  dropCinemaMemberUrl,
  dropCinemaPrivateRequestBody,
  dropCinemaReferer,
  dropCinemaStaffQuery,
  isCinemaBreadcrumbUrl,
} from './cinema/cinema-request-log';
// Also import-free, for the same reason.
import {
  dropQuizshowRequestBody,
  redactQuizshowJoinCodeReferer,
} from './quizshow/quizshow-request-log';
// Also import-free, for the same reason.
import { dropEmailCodeRequestBody } from './auth/email-code/email-code-request-log';

/**
 * Sentry initialization, isolated in its own module so it runs BEFORE anything
 * else is imported.
 *
 * This file must be the first import in `main.ts`. Sentry's auto-instrumentation
 * patches `http`, `express` and `pg` at require-time, so it has to run before
 * those modules are loaded. When `Sentry.init` sat inline in `main.ts` it was
 * hoisted below `import { AppModule }` — errors were still captured, but with no
 * request context (URL, method, user, breadcrumbs), which is most of the value.
 *
 * No-op unless SENTRY_DSN is set.
 *
 * This is the ONE place SENTRY_DSN is read straight from process.env rather
 * than through ConfigService: this module runs before NestFactory.create, so
 * the validated ConfigModule does not exist yet. The same value IS validated
 * (env.validation.ts) and re-exposed as `app.sentryDsn` once the app has booted
 * — code that runs after bootstrap (e.g. main.ts's shutdown flush) reads it
 * from there.
 */
export function initSentry(): void {
  if (!process.env.SENTRY_DSN) {
    return;
  }
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.NODE_ENV,
    tracesSampleRate: 0,
    beforeSend: scrubSensitiveQueryParameters,
  });
}

/**
 * Strips credential-bearing query parameters out of every event on its way to
 * Sentry.
 *
 * The request context that makes Sentry worth having is also what carries the
 * leak: the HTTP integration attaches the request URL and its query string to
 * every captured error, so an error anywhere in the `GET /auth/google` handler
 * shipped `?invite=<code>` to a third-party service, where anyone with project
 * access could read it and use it to create an account on an invite-only
 * platform. `common/redact-url.ts` owns the parameter list, which the pino
 * request serializer in `app.module.ts` applies to the same values on the
 * logging path, so the two stay in step by construction.
 *
 * Three places on an event hold a URL. `request.url` and `request.query_string`
 * come from the incoming request; `query_string` is typed loosely because
 * Sentry accepts a raw string, an object or an array of pairs, and each shape
 * has to be handled or a leak survives in the shape we did not cover.
 * Breadcrumbs carry the URL of each OUTGOING request, which is where a
 * presigned storage URL and its live `X-Amz-Signature` would otherwise show up.
 *
 * Returning the event (never null) keeps every error reportable; this only
 * changes what the report is allowed to say.
 */
export function scrubSensitiveQueryParameters(
  event: Sentry.ErrorEvent,
): Sentry.ErrorEvent {
  const request = event.request;
  // Sentry attaches the incoming body by default, and a giving save carries
  // IBANs and MB WAY numbers. Checked first, while `request.url` is intact.
  dropCommunityGivingRequestBody(request);
  // Payment-method, purchase, wall and decline bodies hold IBANs, MB WAY numbers and payer names.
  dropStudioMoneyRequestBody(request);
  // Screener URLs, submission notes and identity tags ride Cinema bodies.
  dropCinemaPrivateRequestBody(request);
  // A staff submission or title search term rides the query string.
  dropCinemaStaffQuery(request);
  // Pulse Live bodies hold join codes and quiz text, and its socket frames
  // never reach Sentry.
  dropQuizshowRequestBody(request);
  // Sign-in code bodies hold an email address and a code.
  dropEmailCodeRequestBody(request);
  // The transaction name can repeat a raw path with a Pulse Live join code.
  redactJoinCodeTransaction(event);
  // The Referer header can name the same listening page the URL would.
  dropStudioListeningReferer(request);
  dropCinemaReferer(request);
  dropCreatorDraftReferer(request);
  dropLeadsReferer(request);
  dropCulturalProductionReferer(request);
  dropVjReferer(request);
  // A referer that survives can still carry an invite code, a token or a
  // Pulse Live join code.
  redactKeptReferer(request);
  // Studio records nothing about what a member listens to, so the URL and
  // query string of a track, playlist or search request are removed from the
  // event: the same paths the request log and the HTTP metrics skip.
  // An Admin's draft read names a draft beside the admin, and a draft save
  // carries the whole payload in its body, so both drop the same fields.
  if (
    request &&
    !dropStudioListeningUrl(request) &&
    // Cinema records nothing about what a member watches, searches or declares.
    !dropCinemaMemberUrl(request) &&
    !dropCreatorDraftUrl(request) &&
    // Lead names, emails and notes ride in leads bodies and query strings.
    !dropLeadsUrl(request) &&
    // Idea text, task notes, comments and guide sections ride in Cultural Production bodies and query strings.
    !dropCulturalProductionUrl(request) &&
    // Clip titles and pack names ride in VJ bodies.
    !dropVjUrl(request) &&
    // The landing visit beacon is an anonymous counter: no URL, body, headers or cookies.
    !dropLandingVisitRequest(request) &&
    // The Studio page reads are served to strangers and record nothing.
    !dropStudioLandingPublicRequest(request)
  ) {
    if (typeof request.url === 'string') {
      request.url = redactSensitiveQueryParameters(request.url);
    }
    if (typeof request.query_string === 'string') {
      request.query_string = redactSensitiveQueryString(request.query_string);
    } else if (Array.isArray(request.query_string)) {
      request.query_string = request.query_string.map(
        ([name, value]): [string, string] => [
          name,
          isSensitiveQueryParameter(name, value) ? REDACTED_QUERY_VALUE : value,
        ],
      );
    } else if (
      request.query_string &&
      typeof request.query_string === 'object'
    ) {
      request.query_string = Object.fromEntries(
        Object.entries(request.query_string).map(([name, value]) => [
          name,
          isSensitiveQueryParameter(name, value) ? REDACTED_QUERY_VALUE : value,
        ]),
      );
    }
  }

  event.breadcrumbs = event.breadcrumbs?.filter(
    (breadcrumb) =>
      !isCreatorDraftBreadcrumb(breadcrumb) &&
      !isLeadsBreadcrumb(breadcrumb) &&
      !isCulturalProductionBreadcrumb(breadcrumb) &&
      !isVjBreadcrumb(breadcrumb) &&
      !isCinemaBreadcrumbUrl(breadcrumb.data?.url),
  );
  for (const breadcrumb of event.breadcrumbs ?? []) {
    const url: unknown = breadcrumb.data?.url;
    if (breadcrumb.data && typeof url === 'string') {
      breadcrumb.data.url = redactSensitiveQueryParameters(url);
    }
  }

  return event;
}

function isCreatorDraftBreadcrumb(breadcrumb: Sentry.Breadcrumb): boolean {
  const url: unknown = breadcrumb.data?.url;
  return typeof url === 'string' && isCreatorDraftRequest(url);
}

function isLeadsBreadcrumb(breadcrumb: Sentry.Breadcrumb): boolean {
  const url: unknown = breadcrumb.data?.url;
  return typeof url === 'string' && isLeadsRequest(url);
}

function isCulturalProductionBreadcrumb(
  breadcrumb: Sentry.Breadcrumb,
): boolean {
  const url: unknown = breadcrumb.data?.url;
  return typeof url === 'string' && isCulturalProductionRequest(url);
}

function isVjBreadcrumb(breadcrumb: Sentry.Breadcrumb): boolean {
  const url: unknown = breadcrumb.data?.url;
  return typeof url === 'string' && isVjRequest(url);
}

/**
 * Redacts a Pulse Live join code in `event.transaction`, which can name the
 * raw request path (`GET /v1/quizshow/join-preview/<code>`) or a frontend
 * page (`/play/<code>`). A leading HTTP method is kept as it is; the code
 * segment reads `[code]`.
 */
function redactJoinCodeTransaction(event: Sentry.ErrorEvent): void {
  const transaction = event.transaction;
  if (typeof transaction !== 'string') {
    return;
  }
  const methodPrefix = /^[A-Z]+ (?=\/|[a-z][a-z\d+.-]*:\/\/)/i.exec(
    transaction,
  )?.[0];
  const prefix = methodPrefix ?? '';
  event.transaction = `${prefix}${redactQuizshowJoinCodeReferer(
    transaction.slice(prefix.length),
  )}`;
}

/**
 * Runs the query redaction over every `Referer` header (any key casing) left on
 * a Sentry request, so a page such as `/feed?invite=<code>` keeps its path and
 * loses only the sensitive values. A Pulse Live join code in the path, as in
 * `/play/<code>`, reads `[code]` the same way.
 */
function redactKeptReferer(
  request: { headers?: Record<string, unknown> } | undefined,
): void {
  const headers = request?.headers;
  if (!headers) {
    return;
  }
  for (const headerName of Object.keys(headers)) {
    const value = headers[headerName];
    if (headerName.toLowerCase() === 'referer' && typeof value === 'string') {
      // The Pulse Live join page and join preview name a join code in the
      // path, which a room shares; that segment reads `[code]`.
      headers[headerName] = redactSensitiveQueryParameters(
        redactQuizshowJoinCodeReferer(value),
      );
    }
  }
}

initSentry();
