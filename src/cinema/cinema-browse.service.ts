import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import type { Paginated } from '../common/pagination';
import {
  CINEMA_LIMITS,
  type CinemaFormat,
  type CinemaMadeBy,
  type CinemaMood,
  type CinemaTitleKind,
} from './cinema.constants';
import {
  cinemaBrowseOrderSql,
  cinemaBrowseWhereSql,
  MADE_BY_GROUP_VALUES_SQL,
  pickRankJoinSql,
  type CinemaBrowseFilters,
} from './cinema-browse-sql';
import {
  personaCreatorClearOfBlocksSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import { CinemaCardLoader } from './cinema-card-loader.service';
import { currentProgrammeWeekStart } from './cinema-programme-week';
import type {
  CinemaBrowseFacets,
  CinemaFacet,
  CinemaTitleCard,
} from './cinema-response';
import {
  linkableCinemaPersonaSql,
  visibleCinemaTitleSql,
} from './cinema-visibility';
import type { CinemaBrowseQuery } from './dto/cinema-browse.query';
import { CinemaTitle } from './entities/cinema-title.entity';

/** Visible titles of the kind in `$1`, or every visible title when `$1` is
 *  null, that the viewer in `$2` can see under the Cinema block rule. Shared
 *  by the facet reads. */
const FACET_SCOPE_SQL = `${visibleCinemaTitleSql('title')} AND ($1::text IS NULL OR "title"."kind"::text = $1) AND ${titleVisibleThroughBlocksSql('title', '$2')}`;

export const FACET_FORMATS_SQL = `
SELECT "title"."format" AS "value", count(*)::int AS "count"
  FROM "cinema_titles" "title"
 WHERE ${FACET_SCOPE_SQL} AND "title"."format" IS NOT NULL
 GROUP BY "title"."format"`;

export const FACET_COUNTRIES_SQL = `
SELECT "country"."code" AS "value", count(DISTINCT "title"."id")::int AS "count"
  FROM "cinema_titles" "title"
 CROSS JOIN LATERAL unnest("title"."countries") AS "country"("code")
 WHERE ${FACET_SCOPE_SQL}
 GROUP BY "country"."code"`;

export const FACET_MOODS_SQL = `
SELECT "mood"."code" AS "value", count(DISTINCT "title"."id")::int AS "count"
  FROM "cinema_titles" "title"
 CROSS JOIN LATERAL unnest("title"."moods") AS "mood"("code")
 WHERE ${FACET_SCOPE_SQL}
 GROUP BY "mood"."code"`;

export const FACET_CAPTION_LANGUAGES_SQL = `
SELECT split_part("track"."language", '-', 1) AS "value", count(DISTINCT "track"."title_id")::int AS "count"
  FROM "cinema_caption_tracks" "track"
  JOIN "cinema_titles" "title" ON "title"."id" = "track"."title_id"
 WHERE ${FACET_SCOPE_SQL} AND "track"."status" = 'ready'
 GROUP BY split_part("track"."language", '-', 1)`;

/** Made-by groups counted through listenable personas only (plan D7), plus
 *  one `members` row: titles holding a credit linked to a listenable
 *  persona. A persona whose creator is blocked either way with the viewer
 *  (`$2`) counts in neither. */
export const FACET_MADE_BY_SQL = `
SELECT "group_tag"."group_key" AS "value", count(DISTINCT "title"."id")::int AS "count"
  FROM "cinema_titles" "title"
  JOIN "cinema_title_credits" "credit" ON "credit"."title_id" = "title"."id"
  JOIN "subprofiles" "persona" ON "persona"."id" = "credit"."persona_id"
  JOIN (${MADE_BY_GROUP_VALUES_SQL}) "group_tag"("group_key", "tag") ON "group_tag"."tag" = ANY("credit"."identity_tags")
 WHERE ${FACET_SCOPE_SQL} AND ${linkableCinemaPersonaSql('persona')}
   AND ${personaCreatorClearOfBlocksSql('"persona"."id"', '$2')}
 GROUP BY "group_tag"."group_key"
UNION ALL
SELECT 'members' AS "value", count(DISTINCT "title"."id")::int AS "count"
  FROM "cinema_titles" "title"
  JOIN "cinema_title_credits" "credit" ON "credit"."title_id" = "title"."id"
  JOIN "subprofiles" "persona" ON "persona"."id" = "credit"."persona_id"
 WHERE ${FACET_SCOPE_SQL} AND ${linkableCinemaPersonaSql('persona')}
   AND ${personaCreatorClearOfBlocksSql('"persona"."id"', '$2')}`;

interface FacetRow {
  value: string;
  count: number | string;
}

/** Zero counts left out, then `count desc, value asc`. */
export function toFacets<Value extends string>(
  rows: FacetRow[],
): CinemaFacet<Value>[] {
  return rows
    .map((row) => ({ value: row.value as Value, count: Number(row.count) }))
    .filter((facet) => facet.count > 0)
    .sort((left, right) =>
      left.count !== right.count
        ? right.count - left.count
        : left.value < right.value
          ? -1
          : left.value > right.value
            ? 1
            : 0,
    );
}

function filtersFromQuery(query: CinemaBrowseQuery): CinemaBrowseFilters {
  return {
    kind: query.kind,
    formats: query.format ?? [],
    madeBy: query.madeBy ?? [],
    countries: query.country ?? [],
    captions: query.captions ?? [],
    moods: query.mood ?? [],
    q: query.q,
  };
}

/** `GET /cinema/titles` and `GET /cinema/facets` (contract 4.2). Every read
 *  goes through `visibleCinemaTitleSql` and the Cinema block rule
 *  (`titleVisibleThroughBlocksSql`), inside the query so pages are never
 *  short. */
@Injectable()
export class CinemaBrowseService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CinemaTitle)
    private readonly titles: Repository<CinemaTitle>,
    private readonly cardLoader: CinemaCardLoader,
  ) {}

  async listTitles(
    viewerId: string,
    query: CinemaBrowseQuery,
    now: Date = new Date(),
  ): Promise<Paginated<CinemaTitleCard>> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? CINEMA_LIMITS.browsePageSizeDefault;
    const sort = query.sort ?? 'curated';
    const filters = filtersFromQuery(query);
    const isCurated = sort === 'curated';

    // `$1` is the viewer in both queries. The ids query numbers its filters
    // after the week parameter (curated only, `$2`); the count query has no
    // week and numbers them from 2.
    const listParams: unknown[] = isCurated
      ? [viewerId, currentProgrammeWeekStart(now)]
      : [viewerId];
    const listWhere = cinemaBrowseWhereSql(
      filters,
      listParams.length + 1,
      '$1',
    );
    listParams.push(...listWhere.params);
    const limitIndex = listParams.length + 1;
    listParams.push(pageSize, (page - 1) * pageSize);

    const listSql = `
SELECT "title"."id"
  FROM "cinema_titles" "title"
  ${isCurated ? pickRankJoinSql(2, '$1') : ''}
 WHERE ${visibleCinemaTitleSql('title')} AND ${titleVisibleThroughBlocksSql('title', '$1')}${listWhere.sql ? ` AND ${listWhere.sql}` : ''}
 ORDER BY ${cinemaBrowseOrderSql(sort)}
 LIMIT $${limitIndex} OFFSET $${limitIndex + 1}`;

    const countWhere = cinemaBrowseWhereSql(filters, 2, '$1');
    const countSql = `
SELECT count(*)::int AS "total"
  FROM "cinema_titles" "title"
 WHERE ${visibleCinemaTitleSql('title')} AND ${titleVisibleThroughBlocksSql('title', '$1')}${countWhere.sql ? ` AND ${countWhere.sql}` : ''}`;

    const [idRows, countRows] = await Promise.all([
      this.dataSource.query<{ id: string }[]>(listSql, listParams),
      this.dataSource.query<{ total: number | string }[]>(countSql, [
        viewerId,
        ...countWhere.params,
      ]),
    ]);
    const total = Number(countRows[0]?.total ?? 0);
    const orderedIds = idRows.map((row) => row.id);
    if (orderedIds.length === 0) {
      return { items: [], total, page, pageSize };
    }

    const loadedTitles = await this.titles.findBy({ id: In(orderedIds) });
    const titleById = new Map(loadedTitles.map((title) => [title.id, title]));
    const orderedTitles = orderedIds
      .map((titleId) => titleById.get(titleId))
      .filter((title): title is CinemaTitle => title !== undefined);
    const items = await this.cardLoader.loadCards(viewerId, orderedTitles);
    return { items, total, page, pageSize };
  }

  async getFacets(
    viewerId: string,
    kind: CinemaTitleKind | undefined,
  ): Promise<CinemaBrowseFacets> {
    const params = [kind ?? null, viewerId];
    const [formatRows, countryRows, moodRows, languageRows, madeByRows] =
      await Promise.all([
        this.dataSource.query<FacetRow[]>(FACET_FORMATS_SQL, params),
        this.dataSource.query<FacetRow[]>(FACET_COUNTRIES_SQL, params),
        this.dataSource.query<FacetRow[]>(FACET_MOODS_SQL, params),
        this.dataSource.query<FacetRow[]>(FACET_CAPTION_LANGUAGES_SQL, params),
        this.dataSource.query<FacetRow[]>(FACET_MADE_BY_SQL, params),
      ]);
    return {
      formats: toFacets<CinemaFormat>(formatRows),
      madeBy: toFacets<CinemaMadeBy>(madeByRows),
      countries: toFacets<string>(countryRows),
      captionLanguages: toFacets<string>(languageRows),
      moods: toFacets<CinemaMood>(moodRows),
    };
  }
}
