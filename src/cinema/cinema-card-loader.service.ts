import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CINEMA_CURATOR_PERSONA_KIND } from './cinema.constants';
import type { CinemaCuratorRole } from './cinema.constants';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  toCinemaCaptionTrackRef,
  toCinemaCollectionCard,
  toCinemaPersonaRef,
  toCinemaTitleCard,
  type CinemaCaptionTrackRef,
  type CinemaCollectionCard,
  type CinemaCuratorRef,
  type CinemaPersonaRef,
  type CinemaPersonaRow,
  type CinemaTitleCard,
} from './cinema-response';
import {
  personaCreatorClearOfBlocksSql,
  TITLE_HIDDEN_BY_BLOCK_SQL,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import {
  linkableCinemaPersonaSql,
  visibleCinemaTitleSql,
} from './cinema-visibility';
import type { CinemaCollection } from './entities/cinema-collection.entity';
import { CinemaTitle } from './entities/cinema-title.entity';

/** Director and co-director credits of a batch of titles, one row per credit.
 *  A persona is linked only while it passes the listenable rule; otherwise
 *  `persona_id` is null and the card shows the plain credit name. `$1` is the
 *  title ids. */
export const CARD_DIRECTORS_SQL = `
SELECT "credit"."title_id", "credit"."display_name", "credit"."position",
       CASE WHEN "persona"."id" IS NOT NULL AND ${linkableCinemaPersonaSql('persona')} THEN "persona"."id" END AS "persona_id",
       "persona"."handle", "persona"."display_name" AS "persona_display_name", "persona"."kind"::text AS "persona_kind", "persona"."avatar_url"
  FROM "cinema_title_credits" "credit"
  LEFT JOIN "subprofiles" "persona" ON "persona"."id" = "credit"."persona_id"
 WHERE "credit"."title_id" = ANY($1::uuid[]) AND "credit"."role" IN ('director', 'co_director')
 ORDER BY "credit"."title_id", "credit"."position"`;

/** Distinct base languages of the ready caption tracks. `$1` is the title ids. */
export const CARD_CAPTION_LANGUAGES_SQL = `
SELECT "track"."title_id", array_agg(DISTINCT split_part("track"."language", '-', 1) ORDER BY split_part("track"."language", '-', 1)) AS "languages"
  FROM "cinema_caption_tracks" "track"
 WHERE "track"."title_id" = ANY($1::uuid[]) AND "track"."status" = 'ready'
 GROUP BY "track"."title_id"`;

/** The viewer's watch position per title. `$1` is the viewer, `$2` the title ids. */
export const CARD_PROGRESS_SQL = `
SELECT "title_id", "position_seconds" FROM "cinema_watch_progress" WHERE "user_id" = $1 AND "title_id" = ANY($2::uuid[])`;

/** Entries per collection the viewer can see, counted through the visibility
 *  rule and the block rule. `$1` is the collection ids, `$2` the viewer. */
export const COLLECTION_VISIBLE_COUNTS_SQL = `
SELECT "entry"."collection_id", COUNT(*)::int AS "title_count"
  FROM "cinema_collection_titles" "entry"
  JOIN "cinema_titles" "title" ON "title"."id" = "entry"."title_id"
 WHERE "entry"."collection_id" = ANY($1::uuid[]) AND ${visibleCinemaTitleSql('title')}
   AND ${titleVisibleThroughBlocksSql('title', '$2')}
 GROUP BY "entry"."collection_id"`;

/** Curators of a batch of collections whose persona is linkable, of kind
 *  curator and clear of any block with the viewer, in position order. `$1`
 *  is the collection ids, `$2` the kind, `$3` the viewer. */
export const COLLECTION_CURATORS_SQL = `
SELECT "curator"."collection_id", "curator"."role", ${CINEMA_PERSONA_COLUMNS_SQL}
  FROM "cinema_collection_curators" "curator"
  JOIN "subprofiles" "persona" ON "persona"."id" = "curator"."persona_id"
 WHERE "curator"."collection_id" = ANY($1::uuid[])
   AND ${linkableCinemaPersonaSql('persona')}
   AND "persona"."kind"::text = $2
   AND ${personaCreatorClearOfBlocksSql('"persona"."id"', '$3')}
 ORDER BY "curator"."collection_id", "curator"."position"`;

/** Personas by id that pass the linkable rule and are clear of any block
 *  with the viewer, optionally of one kind. `$1` is the persona ids, `$2` the
 *  kind (null for any), `$3` the viewer. */
export const LINKABLE_PERSONAS_SQL = `
SELECT ${CINEMA_PERSONA_COLUMNS_SQL}
  FROM "subprofiles" "persona"
 WHERE "persona"."id" = ANY($1::uuid[])
   AND ${linkableCinemaPersonaSql('persona')}
   AND ($2::text IS NULL OR "persona"."kind"::text = $2)
   AND ${personaCreatorClearOfBlocksSql('"persona"."id"', '$3')}`;

/** Ready caption tracks of a batch of titles. `$1` is the title ids. */
export const READY_CAPTION_TRACKS_SQL = `
SELECT "track"."id", "track"."title_id", "track"."language", "track"."label", "track"."is_closed_captions"
  FROM "cinema_caption_tracks" "track"
 WHERE "track"."title_id" = ANY($1::uuid[]) AND "track"."status" = 'ready'
 ORDER BY "track"."title_id", "track"."language", "track"."label", "track"."id"`;

interface DirectorRow {
  title_id: string;
  display_name: string;
  position: number;
  persona_id: string | null;
  handle: string | null;
  persona_display_name: string | null;
  persona_kind: string | null;
  avatar_url: string | null;
}

interface CaptionLanguagesRow {
  title_id: string;
  languages: string[];
}

interface ProgressRow {
  title_id: string;
  position_seconds: number;
}

interface CollectionCountRow {
  collection_id: string;
  title_count: number;
}

interface CollectionCuratorRow extends CinemaPersonaRow {
  collection_id: string;
  role: CinemaCuratorRole;
}

interface ReadyCaptionTrackRow {
  id: string;
  title_id: string;
  language: string;
  label: string;
  is_closed_captions: boolean;
}

/**
 * Hydrates `CinemaTitleCard`s and collection cards for a whole batch with one
 * query per concern (directors, caption languages, progress), never one per
 * title. Every persona it links passes the listenable rule, so a persona that
 * stops being listenable shows as a plain name on the next request.
 */
@Injectable()
export class CinemaCardLoader {
  constructor(private readonly dataSource: DataSource) {}

  /** Cinema block rule 1 for one title: a director or co-director credit
   *  names a persona whose creator is blocked either way with the viewer. A
   *  caller answers a hidden title exactly as a missing one. */
  async isTitleHiddenByBlock(
    viewerId: string,
    titleId: string,
  ): Promise<boolean> {
    const rows = await this.dataSource.query<{ is_hidden: boolean }[]>(
      TITLE_HIDDEN_BY_BLOCK_SQL,
      [titleId, viewerId],
    );
    return rows[0]?.is_hidden === true;
  }

  /** Cards for titles the caller already confirmed visible to the viewer
   *  (visibility rule and block rule), in input order. */
  async loadCards(
    viewerId: string,
    titles: CinemaTitle[],
  ): Promise<CinemaTitleCard[]> {
    if (titles.length === 0) {
      return [];
    }
    const titleIds = titles.map((title) => title.id);
    const [directorRows, languageRows, progressRows] = await Promise.all([
      this.dataSource.query<DirectorRow[]>(CARD_DIRECTORS_SQL, [titleIds]),
      this.dataSource.query<CaptionLanguagesRow[]>(CARD_CAPTION_LANGUAGES_SQL, [
        titleIds,
      ]),
      this.dataSource.query<ProgressRow[]>(CARD_PROGRESS_SQL, [
        viewerId,
        titleIds,
      ]),
    ]);

    const directorsByTitle = new Map<string, CinemaTitleCard['directors']>();
    for (const row of directorRows) {
      const directors = directorsByTitle.get(row.title_id) ?? [];
      directors.push({
        name: row.display_name,
        persona: this.personaFromDirectorRow(row),
      });
      directorsByTitle.set(row.title_id, directors);
    }
    const languagesByTitle = new Map(
      languageRows.map((row) => [row.title_id, row.languages]),
    );
    const progressByTitle = new Map(
      progressRows.map((row) => [row.title_id, row.position_seconds]),
    );

    return titles.map((title) => {
      const positionSeconds = progressByTitle.get(title.id);
      return toCinemaTitleCard(title, {
        directors: directorsByTitle.get(title.id) ?? [],
        captionLanguages: languagesByTitle.get(title.id) ?? [],
        myProgress: positionSeconds === undefined ? null : { positionSeconds },
      });
    });
  }

  /** Cards keyed by id for the ids that pass the visibility rule and the
   *  block rule. An id of a taken down, unpublished, missing or block-hidden
   *  title is absent from the map, so a collection, pick, saved list or
   *  filmography drops it on the next read. */
  async loadVisibleCardsByIds(
    viewerId: string,
    titleIds: string[],
  ): Promise<Map<string, CinemaTitleCard>> {
    const uniqueTitleIds = [...new Set(titleIds)];
    if (uniqueTitleIds.length === 0) {
      return new Map();
    }
    const visibleTitles = await this.dataSource
      .getRepository(CinemaTitle)
      .createQueryBuilder('title')
      .where('title.id IN (:...titleIds)', { titleIds: uniqueTitleIds })
      .andWhere(visibleCinemaTitleSql('title'))
      .andWhere(titleVisibleThroughBlocksSql('title', ':cinemaBlockViewerId'), {
        cinemaBlockViewerId: viewerId,
      })
      .getMany();
    const cards = await this.loadCards(viewerId, visibleTitles);
    return new Map(cards.map((card) => [card.id, card]));
  }

  /** Persona refs keyed by id for the ids that are listenable (and of `kind`
   *  when given) and whose creator is clear of any block with the viewer. */
  async loadLinkablePersonaRefs(
    viewerId: string,
    personaIds: string[],
    options?: { kind?: string },
  ): Promise<Map<string, CinemaPersonaRef>> {
    const uniquePersonaIds = [...new Set(personaIds)];
    if (uniquePersonaIds.length === 0) {
      return new Map();
    }
    const rows = await this.dataSource.query<CinemaPersonaRow[]>(
      LINKABLE_PERSONAS_SQL,
      [uniquePersonaIds, options?.kind ?? null, viewerId],
    );
    return new Map(rows.map((row) => [row.id, toCinemaPersonaRef(row)]));
  }

  /** Collection cards in input order. `titleCount` counts the entries the
   *  viewer can see and `curators` holds linkable curator personas clear of
   *  any block with the viewer, in position order. */
  async loadCollectionCards(
    viewerId: string,
    collections: CinemaCollection[],
  ): Promise<CinemaCollectionCard[]> {
    if (collections.length === 0) {
      return [];
    }
    const collectionIds = collections.map((collection) => collection.id);
    const [countRows, curatorRows] = await Promise.all([
      this.dataSource.query<CollectionCountRow[]>(
        COLLECTION_VISIBLE_COUNTS_SQL,
        [collectionIds, viewerId],
      ),
      this.dataSource.query<CollectionCuratorRow[]>(COLLECTION_CURATORS_SQL, [
        collectionIds,
        CINEMA_CURATOR_PERSONA_KIND,
        viewerId,
      ]),
    ]);
    const countByCollection = new Map(
      countRows.map((row) => [row.collection_id, row.title_count]),
    );
    const curatorsByCollection = new Map<string, CinemaCuratorRef[]>();
    for (const row of curatorRows) {
      const curators = curatorsByCollection.get(row.collection_id) ?? [];
      curators.push({ persona: toCinemaPersonaRef(row), role: row.role });
      curatorsByCollection.set(row.collection_id, curators);
    }
    return collections.map((collection) =>
      toCinemaCollectionCard(collection, {
        titleCount: countByCollection.get(collection.id) ?? 0,
        curators: curatorsByCollection.get(collection.id) ?? [],
      }),
    );
  }

  /** Ready caption tracks per title, ordered language, label, id. */
  async loadReadyCaptionTracks(
    titleIds: string[],
  ): Promise<Map<string, CinemaCaptionTrackRef[]>> {
    const uniqueTitleIds = [...new Set(titleIds)];
    if (uniqueTitleIds.length === 0) {
      return new Map();
    }
    const rows = await this.dataSource.query<ReadyCaptionTrackRow[]>(
      READY_CAPTION_TRACKS_SQL,
      [uniqueTitleIds],
    );
    const tracksByTitle = new Map<string, CinemaCaptionTrackRef[]>();
    for (const row of rows) {
      const tracks = tracksByTitle.get(row.title_id) ?? [];
      tracks.push(
        toCinemaCaptionTrackRef({
          id: row.id,
          language: row.language,
          label: row.label,
          isClosedCaptions: row.is_closed_captions,
        }),
      );
      tracksByTitle.set(row.title_id, tracks);
    }
    return tracksByTitle;
  }

  private personaFromDirectorRow(row: DirectorRow): CinemaPersonaRef | null {
    if (
      row.persona_id === null ||
      row.persona_display_name === null ||
      row.persona_kind === null
    ) {
      return null;
    }
    return toCinemaPersonaRef({
      id: row.persona_id,
      handle: row.handle,
      display_name: row.persona_display_name,
      kind: row.persona_kind,
      avatar_url: row.avatar_url,
    });
  }
}
