import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { isCreatorDraftRequest } from '../creator-drafts/creator-draft-request-log';
import { isCulturalProductionRequest } from '../cultural-production/cultural-production-request-log';
import { isLandingVisitBeacon } from '../landing/landing-visit-request-log';
import { isLeadsRequest } from '../leads/leads-request-log';
import { isStudioLandingPublicRequest } from '../studio/studio-landing-request-log';
import { isStudioListeningRequest } from '../studio/studio-request-log';
import {
  isCinemaMemberRequest,
  isCinemaSearchRequest,
} from '../cinema/cinema-request-log';
import { isVjRequest } from '../vj/vj-request-log';
import { MetricsService } from './metrics.service';

/**
 * Times every HTTP request and feeds the duration histogram.
 *
 * Observes on `res` `finish` (not in an interceptor's `tap`) for two reasons:
 * the status code read there is the FINAL one — the exception filter has already
 * run and overwritten a mid-pipeline default — and the timing spans the whole
 * response, tail included. The route label is the matched ROUTE PATTERN, which
 * is only populated on `req.route` once routing has completed; by `finish` it
 * always is. Unmatched requests (404 before a route binds) fall back to a single
 * `unmatched` bucket so a scanner probing random paths can't explode cardinality.
 *
 * Studio track and playlist requests are left out entirely: nothing records
 * what a member plays, aggregate counts included. Creator draft requests are
 * left out too, so no metric pairs a draft with an admin. Leads requests are
 * left out as well, so no metric pairs a lead with a staff member. VJ requests
 * are left out too, so no metric pairs a clip or a pack with an admin. Cultural
 * Production requests are left out as well, so no metric pairs an idea, a task
 * or a guide with a staff member.
 */
@Injectable()
export class HttpMetricsMiddleware implements NestMiddleware {
  constructor(private readonly metrics: MetricsService) {}

  use(request: Request, response: Response, next: NextFunction): void {
    const requestUrl = request.originalUrl ?? request.url;
    if (
      isStudioListeningRequest(requestUrl, request.method) ||
      isCreatorDraftRequest(requestUrl) ||
      isLeadsRequest(requestUrl) ||
      isCulturalProductionRequest(requestUrl) ||
      isVjRequest(requestUrl) ||
      isLandingVisitBeacon(requestUrl, request.method) ||
      // The Studio page reads are served to strangers and record nothing.
      isStudioLandingPublicRequest(requestUrl, request.method) ||
      // Cinema records nothing about what a member watches or searches.
      isCinemaMemberRequest(requestUrl) ||
      // A film search rides the shared search route.
      isCinemaSearchRequest(requestUrl)
    ) {
      next();
      return;
    }
    const startNanoseconds = process.hrtime.bigint();
    response.on('finish', () => {
      const durationSeconds =
        Number(process.hrtime.bigint() - startNanoseconds) / 1e9;
      // `req.route` is typed `any` by @types/express; a matched route carries a
      // `path` pattern, and `baseUrl` prefixes the version/mount segment. Narrow
      // the `any` to a typed shape first so the `.path` access is not unsafe.
      const matchedRoute = request.route as { path?: string } | undefined;
      const routePath = matchedRoute?.path;
      const route = routePath
        ? `${request.baseUrl ?? ''}${routePath}`
        : 'unmatched';
      this.metrics.observeHttpRequest(
        request.method,
        route,
        response.statusCode,
        durationSeconds,
      );
    });
    next();
  }
}
