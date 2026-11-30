import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { escapeLikePattern } from './cinema-browse-sql';
import { CinemaAccessRequestsService } from './cinema-access-requests.service';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  CinemaPersonaRef,
  CinemaPersonaRow,
  toCinemaPersonaRef,
} from './cinema-response';
import { isCinemaModerator } from './cinema-staff';
import { linkableCinemaPersonaSql } from './cinema-visibility';
import { CINEMA_LIMITS } from './cinema.constants';
import { AdminCinemaPersonaSearchQuery } from './dto/admin-cinema-console.dto';

/** The console's header counts (contract 3.5). */
export interface AdminCinemaCounts {
  submissionsReceived: number;
  accessRequests: number;
}

export const ADMIN_CINEMA_SUBMISSIONS_RECEIVED_COUNT_SQL = `SELECT COUNT(*)::int AS "total_count"
  FROM "cinema_submissions"
 WHERE "status" = 'received'`;

/**
 * Listenable personas whose name or handle holds the term, optionally of one
 * kind. `$1` is the escaped `%term%` pattern, `$2` the kind or null, `$3` the
 * limit.
 */
export const ADMIN_CINEMA_PERSONA_SEARCH_SQL = `SELECT ${CINEMA_PERSONA_COLUMNS_SQL}
  FROM "subprofiles" "persona"
 WHERE ${linkableCinemaPersonaSql('persona')}
   AND ("persona"."display_name" ILIKE $1 OR "persona"."handle" ILIKE $1)
   AND ($2::text IS NULL OR "persona"."kind"::text = $2)
 ORDER BY lower("persona"."display_name"), "persona"."id"
 LIMIT $3`;

/** The Cinema console: header counts and the persona picker's search. */
@Injectable()
export class AdminCinemaConsoleService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly accessRequests: CinemaAccessRequestsService,
  ) {}

  /**
   * `accessRequests` is the Waiting queue, which only a Moderator or Admin
   * sees, so an editorial-only caller reads 0 without a count.
   */
  async counts(caller: CurrentUserData): Promise<AdminCinemaCounts> {
    const [receivedRows, accessRequestCount] = await Promise.all([
      this.dataSource.query<{ total_count: number }[]>(
        ADMIN_CINEMA_SUBMISSIONS_RECEIVED_COUNT_SQL,
      ),
      isCinemaModerator(caller)
        ? this.accessRequests.countWaiting()
        : Promise.resolve(0),
    ]);
    return {
      submissionsReceived: receivedRows.at(0)?.total_count ?? 0,
      accessRequests: accessRequestCount,
    };
  }

  async searchPersonas(
    query: AdminCinemaPersonaSearchQuery,
  ): Promise<CinemaPersonaRef[]> {
    const rows = await this.dataSource.query<CinemaPersonaRow[]>(
      ADMIN_CINEMA_PERSONA_SEARCH_SQL,
      [
        `%${escapeLikePattern(query.q.trim())}%`,
        query.kind ?? null,
        CINEMA_LIMITS.personaSearchMax,
      ],
    );
    return rows.map(toCinemaPersonaRef);
  }
}
