import {
  CINEMA_MADE_BY_GROUPS,
  identityTagsForMadeBy,
  type CinemaBrowseSort,
  type CinemaFormat,
  type CinemaMadeBy,
  type CinemaMood,
  type CinemaTitleKind,
} from './cinema.constants';
import { personaCreatorClearOfBlocksSql } from './cinema-block-sql';
import { linkableCinemaPersonaSql } from './cinema-visibility';

// The browse filters of contract 4.2 as SQL on the alias `title`. Every value
// a member sends travels as a bound parameter; only constant fragments
// (aliases, the visibility and listenable rules, the made-by groups) are
// interpolated. Array columns are `varchar[]`, so the overlaps compare
// against `varchar[]` parameters and the GIN indexes on countries and moods
// stay usable.

export interface CinemaBrowseFilters {
  kind?: CinemaTitleKind;
  formats: CinemaFormat[];
  madeBy: CinemaMadeBy[];
  countries: string[];
  captions: string[];
  moods: CinemaMood[];
  q?: string;
}

export interface SqlFragment {
  sql: string;
  params: unknown[];
}

/** Escapes the LIKE wildcards (`%`, `_`) and the escape character itself
 *  with a backslash, so a search for `100%` matches the literal text. */
export function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, (character) => `\\${character}`);
}

/** Every browse condition, ANDed, with parameters numbered from
 *  `firstParamIndex`. Values inside one parameter are ORed (array overlap or
 *  `ANY`). An empty `sql` means no filter applies. `viewerPlaceholder` is the
 *  parameter the caller binds to the viewer: a credit whose persona creator
 *  is blocked either way with the viewer counts toward neither "made by" nor
 *  a name search (Cinema block rule 2). */
export function cinemaBrowseWhereSql(
  filters: CinemaBrowseFilters,
  firstParamIndex: number,
  viewerPlaceholder: string,
): SqlFragment {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const nextParam = (value: unknown): string => {
    params.push(value);
    return `$${firstParamIndex + params.length - 1}`;
  };

  if (filters.kind) {
    conditions.push(`"title"."kind"::text = ${nextParam(filters.kind)}`);
  }
  if (filters.formats.length > 0) {
    conditions.push(
      `"title"."format" = ANY(${nextParam(filters.formats)}::varchar[])`,
    );
  }
  if (filters.madeBy.length > 0) {
    const { tags, includesMembers } = identityTagsForMadeBy(filters.madeBy);
    const arms: string[] = [];
    if (tags.length > 0) {
      // Identity tags count only while the credit's persona is listenable
      // (plan D7).
      arms.push(
        `EXISTS (SELECT 1 FROM "cinema_title_credits" "browse_credit" JOIN "subprofiles" "browse_persona" ON "browse_persona"."id" = "browse_credit"."persona_id" WHERE "browse_credit"."title_id" = "title"."id" AND ${linkableCinemaPersonaSql('browse_persona')} AND ${personaCreatorClearOfBlocksSql('"browse_persona"."id"', viewerPlaceholder)} AND "browse_credit"."identity_tags" && ${nextParam(tags)}::varchar[])`,
      );
    }
    if (includesMembers) {
      arms.push(
        `EXISTS (SELECT 1 FROM "cinema_title_credits" "browse_member_credit" JOIN "subprofiles" "browse_member_persona" ON "browse_member_persona"."id" = "browse_member_credit"."persona_id" WHERE "browse_member_credit"."title_id" = "title"."id" AND ${linkableCinemaPersonaSql('browse_member_persona')} AND ${personaCreatorClearOfBlocksSql('"browse_member_persona"."id"', viewerPlaceholder)})`,
      );
    }
    const [onlyArm] = arms;
    conditions.push(
      arms.length === 1 && onlyArm !== undefined
        ? onlyArm
        : `(${arms.join(' OR ')})`,
    );
  }
  if (filters.countries.length > 0) {
    conditions.push(
      `"title"."countries" && ${nextParam(filters.countries)}::varchar[]`,
    );
  }
  if (filters.captions.length > 0) {
    conditions.push(
      `EXISTS (SELECT 1 FROM "cinema_caption_tracks" "browse_track" WHERE "browse_track"."title_id" = "title"."id" AND "browse_track"."status" = 'ready' AND split_part("browse_track"."language", '-', 1) = ANY(${nextParam(filters.captions)}::varchar[]))`,
    );
  }
  if (filters.moods.length > 0) {
    conditions.push(
      `"title"."moods" && ${nextParam(filters.moods)}::varchar[]`,
    );
  }
  if (filters.q) {
    const pattern = nextParam(`%${escapeLikePattern(filters.q)}%`);
    conditions.push(
      `("title"."title" ILIKE ${pattern} ESCAPE '\\' OR EXISTS (SELECT 1 FROM "cinema_title_credits" "browse_name_credit" WHERE "browse_name_credit"."title_id" = "title"."id" AND "browse_name_credit"."display_name" ILIKE ${pattern} ESCAPE '\\' AND ${personaCreatorClearOfBlocksSql('"browse_name_credit"."persona_id"', viewerPlaceholder)}))`,
    );
  }

  return { sql: conditions.join(' AND '), params };
}

const BROWSE_ORDERS: Record<CinemaBrowseSort, string> = {
  curated:
    '("pick_rank"."pick_week" IS NULL) ASC, "pick_rank"."pick_week" DESC, "pick_rank"."pick_position" ASC, "title"."published_at" DESC, "title"."id" ASC',
  newest: '"title"."published_at" DESC, "title"."id" ASC',
  oldest: '"title"."published_at" ASC, "title"."id" ASC',
  az: 'lower("title"."title") ASC, "title"."id" ASC',
};

/** `ORDER BY` body of a sort, `id asc` as the last tiebreak. `curated` reads
 *  the `pick_rank` lateral join of `pickRankJoinSql`. */
export function cinemaBrowseOrderSql(sort: CinemaBrowseSort): string {
  return BROWSE_ORDERS[sort];
}

/** The latest current or past programme pick of each title (plan D9), so a
 *  future week never leaks through browse order. The parameter at
 *  `weekParamIndex` is the Monday of the week running now in Lisbon. A pick
 *  whose curator persona creator is blocked either way with the viewer
 *  (`viewerPlaceholder`) is dropped, as the hub drops it, so it never steers
 *  the order. */
export function pickRankJoinSql(
  weekParamIndex: number,
  viewerPlaceholder: string,
): string {
  return `LEFT JOIN LATERAL (
  SELECT "pick"."week_starts_on" AS "pick_week", "pick"."position" AS "pick_position"
    FROM "cinema_programme_picks" "pick"
   WHERE "pick"."title_id" = "title"."id" AND "pick"."week_starts_on" <= $${weekParamIndex}::date
     AND ${personaCreatorClearOfBlocksSql('"pick"."curator_persona_id"', viewerPlaceholder)}
   ORDER BY "pick"."week_starts_on" DESC, "pick"."position" ASC
   LIMIT 1
) "pick_rank" ON true`;
}

function sqlTextLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** `VALUES (group_key, tag), ...` from `CINEMA_MADE_BY_GROUPS`. Built from
 *  constants only, never from member input. */
export const MADE_BY_GROUP_VALUES_SQL = `VALUES ${Object.entries(
  CINEMA_MADE_BY_GROUPS,
)
  .flatMap(([groupKey, tags]) =>
    tags.map((tag) => `(${sqlTextLiteral(groupKey)}, ${sqlTextLiteral(tag)})`),
  )
  .join(', ')}`;
