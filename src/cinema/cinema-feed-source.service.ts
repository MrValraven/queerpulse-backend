import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { titleVisibleThroughBlocksSql } from './cinema-block-sql';
import { CinemaAccessService } from './cinema-access.service';
import { CinemaCardLoader } from './cinema-card-loader.service';
import type { CinemaTitleCard } from './cinema-response';
import { visibleCinemaTitleSql } from './cinema-visibility';
import { CINEMA_HUB_TIMEZONE, CINEMA_LIMITS } from './cinema.constants';

/** One Lisbon day of first publishes, as a single "New on Cinema" feed
 *  candidate. `titleIds` run newest first and hold at most
 *  `CINEMA_LIMITS.feedNewFilmsMax`; `filmCount` counts every film of the
 *  day the viewer can see. */
export interface CinemaNewFilmsGroup {
  lisbonDay: string;
  groupAt: Date;
  titleIds: string[];
  filmCount: number;
}

interface NewFilmGroupRow {
  lisbon_day: string;
  group_at: Date | string;
  title_ids: string[];
  film_count: number;
}

/** Groups first publishes by Lisbon calendar day, after the visibility and
 *  block rules, so a day never counts a film the viewer cannot see.
 *  Params: `$1` viewer, `$2` window ceiling or null, `$3`/`$4` cursor
 *  (group time, newest film id) or null, `$5` row limit, `$6` films per
 *  group. `group_at` is cut to milliseconds so it round-trips through a JS
 *  Date and the cursor comparison stays exact. */
export const CINEMA_NEW_FILM_GROUPS_SQL = `
WITH "film" AS (
  SELECT "title"."id", "title"."first_published_at",
         ("title"."first_published_at" AT TIME ZONE '${CINEMA_HUB_TIMEZONE}')::date AS "lisbon_day"
    FROM "cinema_titles" "title"
   WHERE "title"."first_published_at" IS NOT NULL
     AND ${visibleCinemaTitleSql('title')} AND ${titleVisibleThroughBlocksSql('title', '$1')}
     AND ($2::timestamptz IS NULL OR "title"."first_published_at" <= $2::timestamptz)
), "day_group" AS (
  SELECT "lisbon_day",
         date_trunc('milliseconds', max("first_published_at")) AS "group_at",
         (array_agg("id" ORDER BY "first_published_at" DESC, "id" DESC))[1:$6] AS "title_ids",
         count(*)::int AS "film_count"
    FROM "film" GROUP BY "lisbon_day"
)
SELECT to_char("lisbon_day", 'YYYY-MM-DD') AS "lisbon_day", "group_at", "title_ids", "film_count"
  FROM "day_group"
 WHERE ($3::timestamptz IS NULL OR ("group_at", "title_ids"[1]) < ($3::timestamptz, $4::uuid))
 ORDER BY "group_at" DESC, "title_ids"[1] DESC
 LIMIT $5`;

/**
 * Source of the "New on Cinema" feed items. Answers grouped candidates only
 * for a viewer holding a Cinema grant, and every film passes the same
 * visibility and block rules Cinema browse applies. The feed service owns
 * the Cinema mute and the identity-visibility setting.
 */
@Injectable()
export class CinemaFeedSourceService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly access: CinemaAccessService,
    private readonly cardLoader: CinemaCardLoader,
  ) {}

  async newFilmGroups(
    viewerId: string,
    options: {
      limit: number;
      createdAtAtMost?: Date;
      cursor?: { createdAt: Date; id: string } | null;
    },
  ): Promise<CinemaNewFilmsGroup[]> {
    if (!(await this.access.hasAccess(viewerId))) {
      return [];
    }
    const rows: NewFilmGroupRow[] = await this.dataSource.query(
      CINEMA_NEW_FILM_GROUPS_SQL,
      [
        viewerId,
        options.createdAtAtMost ?? null,
        options.cursor?.createdAt ?? null,
        options.cursor?.id ?? null,
        options.limit,
        CINEMA_LIMITS.feedNewFilmsMax,
      ],
    );
    return rows.map((row) => ({
      lisbonDay: row.lisbon_day,
      groupAt: new Date(row.group_at),
      titleIds: row.title_ids,
      filmCount: row.film_count,
    }));
  }

  /** Cards for the titles the viewer can still see; a film taken down or
   *  hidden by a block since the grouping read is absent from the map. */
  loadFilmCards(
    viewerId: string,
    titleIds: string[],
  ): Promise<Map<string, CinemaTitleCard>> {
    return this.cardLoader.loadVisibleCardsByIds(viewerId, titleIds);
  }
}
