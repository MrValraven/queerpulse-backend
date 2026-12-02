import { Injectable } from '@nestjs/common';
import { DataSource, In } from 'typeorm';
import {
  CINEMA_CREDIT_ROLES,
  CINEMA_CURATOR_PERSONA_KIND,
  CINEMA_DIRECTOR_ROLES,
  CINEMA_FILMMAKER_PERSONA_KIND,
  CINEMA_LIMITS,
  cinemaError,
  type CinemaCreditRole,
} from './cinema.constants';
import {
  personaCreatorClearOfBlocksSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import { CinemaCardLoader } from './cinema-card-loader.service';
import { currentProgrammeWeekStart } from './cinema-programme-week';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  toCinemaPersonaProfile,
  type CinemaCurator,
  type CinemaFilmmaker,
  type CinemaPersonaProfile,
  type CinemaPersonaRef,
  type CinemaPersonaRow,
} from './cinema-response';
import {
  linkableCinemaPersonaSql,
  visibleCinemaTitleSql,
} from './cinema-visibility';
import { CinemaCollection } from './entities/cinema-collection.entity';

type PersonaProfileRow = CinemaPersonaRow & {
  bio: string | null;
  cover_url: string | null;
};

const DIRECTOR_ROLES_SQL = CINEMA_DIRECTOR_ROLES.map(
  (role) => `'${role}'`,
).join(', ');

/** A filmmaker page persona: linkable, by handle (case-insensitive), clear of
 *  any block with the viewer, and either of kind filmmaker or a director or
 *  co-director on a title the viewer can see. A linked persona whose creator
 *  is blocked either way with the viewer answers as an unknown one; an
 *  unlinked persona never consults the block (SEC-133). `$1` is the handle,
 *  `$2` the filmmaker kind, `$3` the viewer. */
export const FILMMAKER_PERSONA_SQL = `
SELECT ${CINEMA_PERSONA_COLUMNS_SQL}, "persona"."bio", "persona"."cover_url"
  FROM "subprofiles" "persona"
 WHERE lower("persona"."handle") = lower($1)
   AND ${linkableCinemaPersonaSql('persona')}
   AND ${personaCreatorClearOfBlocksSql('"persona"."id"', '$3')}
   AND (
     "persona"."kind"::text = $2
     OR EXISTS (
       SELECT 1
         FROM "cinema_title_credits" "credit"
         JOIN "cinema_titles" "title" ON "title"."id" = "credit"."title_id"
        WHERE "credit"."persona_id" = "persona"."id"
          AND "credit"."role" IN (${DIRECTOR_ROLES_SQL})
          AND ${visibleCinemaTitleSql('title')}
          AND ${titleVisibleThroughBlocksSql('title', '$3')}
     )
   )`;

/** Titles credited to a persona that the viewer can see, with their roles,
 *  newest year first. `$1` is the persona id, `$2` the viewer. */
export const FILMOGRAPHY_SQL = `
SELECT "title"."id" AS "title_id", array_agg(DISTINCT "credit"."role") AS "roles"
  FROM "cinema_title_credits" "credit"
  JOIN "cinema_titles" "title" ON "title"."id" = "credit"."title_id"
 WHERE "credit"."persona_id" = $1 AND ${visibleCinemaTitleSql('title')}
   AND ${titleVisibleThroughBlocksSql('title', '$2')}
 GROUP BY "title"."id", "title"."year", "title"."published_at"
 ORDER BY "title"."year" DESC NULLS LAST, "title"."published_at" DESC, "title"."id" ASC`;

/** A curator page persona: linkable, by handle (case-insensitive), of kind
 *  curator, clear of any block with the viewer (a blocked linked one answers
 *  as an unknown one, an unlinked one never consults the block, SEC-133).
 *  `$1` is the handle, `$2` the curator kind, `$3` the viewer. */
export const CURATOR_PERSONA_SQL = `
SELECT ${CINEMA_PERSONA_COLUMNS_SQL}, "persona"."bio", "persona"."cover_url"
  FROM "subprofiles" "persona"
 WHERE lower("persona"."handle") = lower($1)
   AND ${linkableCinemaPersonaSql('persona')}
   AND "persona"."kind"::text = $2
   AND ${personaCreatorClearOfBlocksSql('"persona"."id"', '$3')}`;

/** Ids of the published collections naming a persona as curator, by
 *  position. `$1` is the persona id. */
export const CURATOR_COLLECTION_IDS_SQL = `
SELECT "collection"."id"
  FROM "cinema_collections" "collection"
  JOIN "cinema_collection_curators" "curator" ON "curator"."collection_id" = "collection"."id"
 WHERE "curator"."persona_id" = $1 AND "collection"."status" = 'published'
 ORDER BY "collection"."position" ASC, "collection"."id" ASC`;

/** A curator's picks of titles the viewer can see in current and past weeks
 *  (D9), newest week first. `$1` is the persona id, `$2` the current week
 *  start, `$3` the row limit, `$4` the viewer. */
export const CURATOR_PICKS_SQL = `
SELECT "pick"."week_starts_on"::text AS "week_starts_on", "pick"."title_id", "pick"."position", "pick"."note"
  FROM "cinema_programme_picks" "pick"
  JOIN "cinema_titles" "title" ON "title"."id" = "pick"."title_id"
 WHERE "pick"."curator_persona_id" = $1
   AND "pick"."week_starts_on" <= $2::date
   AND ${visibleCinemaTitleSql('title')}
   AND ${titleVisibleThroughBlocksSql('title', '$4')}
 ORDER BY "pick"."week_starts_on" DESC, "pick"."position" ASC
 LIMIT $3`;

interface FilmographyRow {
  title_id: string;
  roles: CinemaCreditRole[];
}

interface CuratorPickRow {
  week_starts_on: string;
  title_id: string;
  position: number;
  note: string | null;
}

interface CollectionIdRow {
  id: string;
}

/**
 * Filmmaker and curator pages. Both answer 404 the moment the persona stops
 * being listenable, and every title on them passes the visibility rule.
 */
@Injectable()
export class CinemaPeopleService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly cardLoader: CinemaCardLoader,
  ) {}

  async getFilmmaker(
    viewerId: string,
    handle: string,
  ): Promise<CinemaFilmmaker> {
    const persona = await this.findPersona(
      FILMMAKER_PERSONA_SQL,
      handle,
      CINEMA_FILMMAKER_PERSONA_KIND,
      viewerId,
    );
    if (persona === null) {
      throw cinemaError('cinema_filmmaker_not_found');
    }
    const filmographyRows = await this.dataSource.query<FilmographyRow[]>(
      FILMOGRAPHY_SQL,
      [persona.id, viewerId],
    );
    const cardsById = await this.cardLoader.loadVisibleCardsByIds(
      viewerId,
      filmographyRows.map((row) => row.title_id),
    );
    const filmography: CinemaFilmmaker['filmography'] = [];
    for (const row of filmographyRows) {
      const title = cardsById.get(row.title_id);
      if (title === undefined) {
        continue;
      }
      filmography.push({ title, roles: this.sortRoles(row.roles) });
    }
    return { persona, filmography };
  }

  async getCurator(
    viewerId: string,
    handle: string,
    now: Date = new Date(),
  ): Promise<CinemaCurator> {
    const persona = await this.findPersona(
      CURATOR_PERSONA_SQL,
      handle,
      CINEMA_CURATOR_PERSONA_KIND,
      viewerId,
    );
    if (persona === null) {
      throw cinemaError('cinema_curator_not_found');
    }
    const [collectionIdRows, pickRows] = await Promise.all([
      this.dataSource.query<CollectionIdRow[]>(CURATOR_COLLECTION_IDS_SQL, [
        persona.id,
      ]),
      this.dataSource.query<CuratorPickRow[]>(CURATOR_PICKS_SQL, [
        persona.id,
        currentProgrammeWeekStart(now),
        CINEMA_LIMITS.curatorPicksMax,
        viewerId,
      ]),
    ]);
    const collectionIds = collectionIdRows.map((row) => row.id);
    const [collectionEntities, cardsById] = await Promise.all([
      collectionIds.length === 0
        ? Promise.resolve<CinemaCollection[]>([])
        : this.dataSource
            .getRepository(CinemaCollection)
            .find({ where: { id: In(collectionIds) } }),
      this.cardLoader.loadVisibleCardsByIds(
        viewerId,
        pickRows.map((row) => row.title_id),
      ),
    ]);
    const collectionById = new Map(
      collectionEntities.map((collection) => [collection.id, collection]),
    );
    const orderedCollections = collectionIds.flatMap((collectionId) => {
      const collection = collectionById.get(collectionId);
      return collection === undefined ? [] : [collection];
    });
    // A collection with no film this viewer can see is left out, as the
    // collections index leaves one out, so it never opens to a 404.
    const collections = (
      await this.cardLoader.loadCollectionCards(viewerId, orderedCollections)
    ).filter((collection) => collection.titleCount > 0);

    const curatorRef: CinemaPersonaRef = {
      id: persona.id,
      handle: persona.handle,
      name: persona.name,
      kind: persona.kind,
      avatarUrl: persona.avatarUrl,
    };
    const picks: CinemaCurator['picks'] = [];
    for (const row of pickRows) {
      const title = cardsById.get(row.title_id);
      if (title === undefined) {
        continue;
      }
      picks.push({
        title,
        position: row.position,
        note: row.note,
        curator: curatorRef,
        weekStartsOn: row.week_starts_on,
      });
    }
    return { persona, collections, picks };
  }

  private async findPersona(
    sql: string,
    handle: string,
    kind: string,
    viewerId: string,
  ): Promise<CinemaPersonaProfile | null> {
    const rows = await this.dataSource.query<PersonaProfileRow[]>(sql, [
      handle,
      kind,
      viewerId,
    ]);
    const [row] = rows;
    return row === undefined ? null : toCinemaPersonaProfile(row);
  }

  /** Roles in role vocabulary order, once each. */
  private sortRoles(roles: CinemaCreditRole[]): CinemaCreditRole[] {
    return CINEMA_CREDIT_ROLES.filter((role) => roles.includes(role));
  }
}
