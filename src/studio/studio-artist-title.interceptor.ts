import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, mergeMap } from 'rxjs';
import { DataSource } from 'typeorm';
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
 * A response with no bare-named reference costs a walk and no query; one with
 * any costs ONE batched owner read.
 *
 * Caching: the Studio routes cache through HTTP headers only, and Express
 * serializes the body (and computes its ETag) after this interceptor returns,
 * so a shared cache only ever stores the retitled body. The in-process landing
 * memo stores the loader's payload, which this interceptor copies and never
 * mutates, so every landing read is retitled from the same memo. The title
 * does not depend on the viewer, so a cached retitled body is correct for
 * everyone.
 *
 * A failed owner read leaves the stored names in place and logs the cause:
 * the artist names are a presentation detail, and the page they sit on must
 * still load.
 */
@Injectable()
export class StudioArtistTitleInterceptor implements NestInterceptor {
  private readonly logger = new Logger(StudioArtistTitleInterceptor.name);

  constructor(private readonly dataSource: DataSource) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }
    return next
      .handle()
      .pipe(mergeMap((body: unknown) => this.retitleResponse(body)));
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
