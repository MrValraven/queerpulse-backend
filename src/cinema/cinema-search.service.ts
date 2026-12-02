import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CinemaAccessService } from './cinema-access.service';
import {
  personaCreatorClearOfBlocksSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import { escapeLikePattern } from './cinema-browse-sql';
import { CINEMA_DIRECTOR_ROLES } from './cinema.constants';
import { visibleCinemaTitleSql } from './cinema-visibility';

export interface CinemaFilmSearchRow {
  slug: string;
  title: string;
  year: number | null;
  coverImageUrl: string | null;
  directorNames: string[];
}

interface CinemaFilmSearchDbRow {
  slug: string;
  title: string;
  year: number | null;
  cover_image_url: string | null;
  director_names: string[] | null;
}

const DIRECTOR_ROLES_SQL = CINEMA_DIRECTOR_ROLES.map(
  (role) => `'${role}'`,
).join(', ');

/**
 * Films for global search. `$1` is the LIKE pattern, `$2` the viewer, `$3` the
 * raw query (exact-title ranking), `$4` the limit and `$5` the offset. The
 * title must be visible to members, no director may be blocked either way
 * with the viewer, and a credit-name match only counts while its persona's
 * creator is clear of blocks (the same predicate as the browse `q` filter).
 * Director names shown on the row drop blocked creators too. Each block test
 * counts for a linked persona only (SEC-133, `personaCreatorBlockedSql`), so
 * an unlinked persona's matches read the same for every viewer.
 */
export const CINEMA_FILM_SEARCH_SQL = `
SELECT "title"."slug", "title"."title", "title"."year", "title"."cover_image_url",
       COALESCE((SELECT array_agg("director"."display_name" ORDER BY "director"."position")
                   FROM "cinema_title_credits" "director"
                  WHERE "director"."title_id" = "title"."id"
                    AND "director"."role" IN (${DIRECTOR_ROLES_SQL})
                    AND ${personaCreatorClearOfBlocksSql('"director"."persona_id"', '$2')}), '{}') AS "director_names"
  FROM "cinema_titles" "title"
 WHERE ${visibleCinemaTitleSql('title')} AND ${titleVisibleThroughBlocksSql('title', '$2')}
   AND ("title"."title" ILIKE $1 ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM "cinema_title_credits" "search_name_credit"
                    WHERE "search_name_credit"."title_id" = "title"."id"
                      AND "search_name_credit"."display_name" ILIKE $1 ESCAPE '\\'
                      AND ${personaCreatorClearOfBlocksSql('"search_name_credit"."persona_id"', '$2')}))
 ORDER BY (lower("title"."title") = lower($3)) DESC, "title"."published_at" DESC, "title"."id" ASC
 LIMIT $4 OFFSET $5
`;

/**
 * The Cinema half of `GET /search` (`?type=film`). Members without a Cinema
 * access grant get nothing, and no query runs for them.
 */
@Injectable()
export class CinemaSearchService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly access: CinemaAccessService,
  ) {}

  async searchByText(
    viewerUserId: string,
    query: string,
    limit: number,
    offset: number,
  ): Promise<CinemaFilmSearchRow[]> {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) return [];
    if (!(await this.access.hasAccess(viewerUserId))) return [];
    const rows = await this.dataSource.query<CinemaFilmSearchDbRow[]>(
      CINEMA_FILM_SEARCH_SQL,
      [
        `%${escapeLikePattern(trimmedQuery)}%`,
        viewerUserId,
        trimmedQuery,
        limit,
        offset,
      ],
    );
    return rows.map((row) => ({
      slug: row.slug,
      title: row.title,
      year: row.year ?? null,
      coverImageUrl: row.cover_image_url ?? null,
      directorNames: row.director_names ?? [],
    }));
  }
}
