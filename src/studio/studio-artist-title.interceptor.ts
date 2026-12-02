import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable, mergeMap } from 'rxjs';
import { DataSource } from 'typeorm';
import { IS_PUBLIC_KEY } from '../auth/decorators/public.decorator';
import {
  STUDIO_ARTIST_OWNER_NAMES_SQL,
  collectBareArtistKeys,
  hasNoBareArtistKeys,
  ownerNamesFromRows,
  retitleArtistRefs,
} from './studio-artist-title';

/**
 * Titles bare-named Studio artists after their owner on every Studio HTTP
 * response ("Tiago Costa | Poet"). `studio.module.ts` attaches it to every
 * Studio controller, so a new loader that builds an artist reference is
 * covered without knowing about it. See `studio-artist-title.ts` for the walk
 * and the linked-only privacy rule.
 *
 * Public routes keep the bare names (SEC-134). A `@Public()` handler or
 * controller (the Studio landing and its preview stream) serves signed-out
 * visitors and a shared CDN cache, and its body is the same for a signed-in
 * member, so an owner's real name must never ride on it. The persona page
 * walls Linked personas off from non-members for the same reason
 * (`subprofile-public-read.service.ts`). The interceptor reads the same
 * `IS_PUBLIC_KEY` metadata as the global `JwtAuthGuard` and passes a public
 * response through untouched, before any owner read. Member-only routes,
 * which answer signed-in members alone, keep the retitling.
 *
 * A response with no bare-named reference costs a walk and no query; one with
 * any costs ONE batched owner read.
 *
 * Caching: the retitled routes are member-only and send no public cache
 * header, and Express serializes the body (and computes its ETag) after this
 * interceptor returns. The in-process landing memo stores the loader's
 * payload, which the landing serves untitled.
 *
 * A failed owner read leaves the stored names in place and logs the cause:
 * the artist names are a presentation detail, and the page they sit on must
 * still load.
 */
@Injectable()
export class StudioArtistTitleInterceptor implements NestInterceptor {
  private readonly logger = new Logger(StudioArtistTitleInterceptor.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly reflector: Reflector,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http' || this.isPublicRoute(context)) {
      return next.handle();
    }
    return next
      .handle()
      .pipe(mergeMap((body: unknown) => this.retitleResponse(body)));
  }

  /** True for a `@Public()` handler or controller: its body reaches
   *  signed-out visitors and shared caches, so it keeps the bare names. */
  private isPublicRoute(context: ExecutionContext): boolean {
    return (
      this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) === true
    );
  }

  async retitleResponse(body: unknown): Promise<unknown> {
    const bareArtistKeys = collectBareArtistKeys(body);
    if (hasNoBareArtistKeys(bareArtistKeys)) {
      return body;
    }
    try {
      const rows: unknown = await this.dataSource.query(
        STUDIO_ARTIST_OWNER_NAMES_SQL,
        [bareArtistKeys.personaIds, bareArtistKeys.personaHandles],
      );
      return retitleArtistRefs(
        body,
        ownerNamesFromRows(Array.isArray(rows) ? rows : []),
      );
    } catch (error: unknown) {
      const cause = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Studio artist names kept their stored labels because the linked owner name read failed: ${cause}`,
      );
      return body;
    }
  }
}
