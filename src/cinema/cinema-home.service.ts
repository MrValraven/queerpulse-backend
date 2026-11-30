import { Injectable } from '@nestjs/common';
import { DataSource, MoreThan } from 'typeorm';
import {
  CINEMA_CURATOR_PERSONA_KIND,
  CINEMA_LIMITS,
  type CinemaTitleKind,
} from './cinema.constants';
import {
  personaCreatorClearOfBlocksSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import { CinemaCardLoader } from './cinema-card-loader.service';
import { currentProgrammeWeekStart } from './cinema-programme-week';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  toCinemaOpenCall,
  toCinemaPersonaRef,
  type CinemaContinueItem,
  type CinemaHome,
  type CinemaMadeHere,
  type CinemaPersonaRef,
  type CinemaPersonaRow,
  type CinemaPick,
  type CinemaTitleCard,
} from './cinema-response';
import {
  linkableCinemaPersonaSql,
  visibleCinemaTitleSql,
} from './cinema-visibility';
import { CinemaCollection } from './entities/cinema-collection.entity';
import { CinemaOpenCall } from './entities/cinema-open-call.entity';

/** A pick the viewer in `viewerPlaceholder` can see: its title passes the
 *  Cinema block rule and its curator persona (when set) is clear of any
 *  block with the viewer. A pick whose curator is blocked is dropped whole. */
function pickVisibleThroughBlocksSql(viewerPlaceholder: string): string {
  return `${titleVisibleThroughBlocksSql('title', viewerPlaceholder)}
   AND ${personaCreatorClearOfBlocksSql('"pick"."curator_persona_id"', viewerPlaceholder)}`;
}

/** The latest week starting on or before `$1` that holds at least one pick a
 *  member can watch, with no viewer and so no block rule. Task 3D2 imports it
 *  for the staff `isCurrent`. `$1` is the current programme week start
 *  (`YYYY-MM-DD`). */
export const HUB_WEEK_SQL = `
SELECT max("pick"."week_starts_on")::text AS "week"
  FROM "cinema_programme_picks" "pick"
  JOIN "cinema_titles" "title" ON "title"."id" = "pick"."title_id"
 WHERE "pick"."week_starts_on" <= $1::date AND ${visibleCinemaTitleSql('title')}`;

/** The week the hub shows the viewer: `HUB_WEEK_SQL` counting only picks the
 *  viewer can see under the Cinema block rule. `$1` is the current programme
 *  week start, `$2` the viewer. */
export const HUB_WEEK_FOR_VIEWER_SQL = `
SELECT max("pick"."week_starts_on")::text AS "week"
  FROM "cinema_programme_picks" "pick"
  JOIN "cinema_titles" "title" ON "title"."id" = "pick"."title_id"
 WHERE "pick"."week_starts_on" <= $1::date AND ${visibleCinemaTitleSql('title')}
   AND ${pickVisibleThroughBlocksSql('$2')}`;

/** The picks of one week the viewer can see, in stored position order. `$1`
 *  is the week start, `$2` the viewer. */
export const HUB_VISIBLE_PICKS_SQL = `
SELECT "pick"."title_id", "pick"."position", "pick"."note", "pick"."curator_persona_id"
  FROM "cinema_programme_picks" "pick"
  JOIN "cinema_titles" "title" ON "title"."id" = "pick"."title_id"
 WHERE "pick"."week_starts_on" = $1::date AND ${visibleCinemaTitleSql('title')}
   AND ${pickVisibleThroughBlocksSql('$2')}
 ORDER BY "pick"."position" ASC, "pick"."id" ASC`;

/** Ids of titles the viewer can see, newest first. `$1` is the kind (null for
 *  any), `$2` the row limit, `$3` the viewer. */
export const HUB_VISIBLE_TITLE_IDS_SQL = `
SELECT "title"."id"
  FROM "cinema_titles" "title"
 WHERE ${visibleCinemaTitleSql('title')}
   AND ($1::text IS NULL OR "title"."kind"::text = $1)
   AND ${titleVisibleThroughBlocksSql('title', '$3')}
 ORDER BY "title"."published_at" DESC, "title"."id" ASC
 LIMIT $2`;

/** A member's unfinished visible titles, most recently watched first. `$1` is
 *  the viewer, `$2` the kind (null for any). */
export const CONTINUE_WATCHING_SQL = `
SELECT "progress"."title_id", "progress"."position_seconds", "progress"."updated_at"
  FROM "cinema_watch_progress" "progress"
  JOIN "cinema_titles" "title" ON "title"."id" = "progress"."title_id"
 WHERE "progress"."user_id" = $1 AND ${visibleCinemaTitleSql('title')}
   AND ${titleVisibleThroughBlocksSql('title', '$1')}
   AND "progress"."position_seconds" > 0
   AND ("title"."duration_seconds" IS NULL OR "progress"."position_seconds" < "title"."duration_seconds" * 0.97)
   AND ($2::text IS NULL OR "title"."kind"::text = $2)
 ORDER BY "progress"."updated_at" DESC, "progress"."title_id" ASC
 LIMIT 12`;

/** Entries of a batch of shorts shelves the viewer can see, at most `$2` per
 *  shelf, in entry position order. `$1` is the collection ids, `$3` the
 *  viewer. */
export const MADE_HERE_SHELF_ENTRIES_SQL = `
SELECT "ranked"."collection_id", "ranked"."title_id"
  FROM (
    SELECT "entry"."collection_id", "entry"."title_id", "entry"."position", "entry"."id",
           ROW_NUMBER() OVER (PARTITION BY "entry"."collection_id" ORDER BY "entry"."position" ASC, "entry"."id" ASC) AS "row_number"
      FROM "cinema_collection_titles" "entry"
      JOIN "cinema_titles" "title" ON "title"."id" = "entry"."title_id"
     WHERE "entry"."collection_id" = ANY($1::uuid[]) AND ${visibleCinemaTitleSql('title')}
       AND ${titleVisibleThroughBlocksSql('title', '$3')}
  ) "ranked"
 WHERE "ranked"."row_number" <= $2
 ORDER BY "ranked"."collection_id", "ranked"."position" ASC, "ranked"."id" ASC`;

/** Linkable personas credited on shorts the viewer can see, clear of any
 *  block with the viewer, the one with the most recently published short
 *  first. `$1` is the row limit, `$2` the viewer. */
export const MADE_HERE_MAKERS_SQL = `
SELECT ${CINEMA_PERSONA_COLUMNS_SQL}
  FROM (
    SELECT "credit"."persona_id", max("title"."published_at") AS "latest_published_at"
      FROM "cinema_title_credits" "credit"
      JOIN "cinema_titles" "title" ON "title"."id" = "credit"."title_id"
     WHERE "credit"."persona_id" IS NOT NULL
       AND "title"."kind"::text = 'short'
       AND ${visibleCinemaTitleSql('title')}
       AND ${titleVisibleThroughBlocksSql('title', '$2')}
     GROUP BY "credit"."persona_id"
  ) "latest"
  JOIN "subprofiles" "persona" ON "persona"."id" = "latest"."persona_id"
 WHERE ${linkableCinemaPersonaSql('persona')}
   AND ${personaCreatorClearOfBlocksSql('"persona"."id"', '$2')}
 ORDER BY "latest"."latest_published_at" DESC, "persona"."id" ASC
 LIMIT $1`;

interface WeekRow {
  week: string | null;
}

interface PickRow {
  title_id: string;
  position: number;
  note: string | null;
  curator_persona_id: string | null;
}

interface TitleIdRow {
  id: string;
}

interface ContinueRow {
  title_id: string;
  position_seconds: number;
  updated_at: Date | string;
}

interface ShelfEntryRow {
  collection_id: string;
  title_id: string;
}

/**
 * The Cinema hub and the Made here page. Every title surface hydrates through
 * `CinemaCardLoader.loadVisibleCardsByIds`, so a taken down or unpublished
 * film drops out of the cover, the rails and continue watching on the next
 * request, and the first visible pick of the week becomes the cover (D8).
 */
@Injectable()
export class CinemaHomeService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly cardLoader: CinemaCardLoader,
  ) {}

  async getHome(viewerId: string, now: Date = new Date()): Promise<CinemaHome> {
    const weekRows = await this.dataSource.query<WeekRow[]>(
      HUB_WEEK_FOR_VIEWER_SQL,
      [currentProgrammeWeekStart(now), viewerId],
    );
    const weekStartsOn = weekRows[0]?.week ?? null;

    const collectionRepository =
      this.dataSource.getRepository(CinemaCollection);
    const openCallRepository = this.dataSource.getRepository(CinemaOpenCall);
    const [
      pickRows,
      newArrivalRows,
      shortRows,
      collections,
      openCalls,
      continueRows,
    ] = await Promise.all([
      weekStartsOn === null
        ? Promise.resolve<PickRow[]>([])
        : this.dataSource.query<PickRow[]>(HUB_VISIBLE_PICKS_SQL, [
            weekStartsOn,
            viewerId,
          ]),
      this.dataSource.query<TitleIdRow[]>(HUB_VISIBLE_TITLE_IDS_SQL, [
        null,
        CINEMA_LIMITS.homeRailSize,
        viewerId,
      ]),
      this.dataSource.query<TitleIdRow[]>(HUB_VISIBLE_TITLE_IDS_SQL, [
        'short',
        CINEMA_LIMITS.homeRailSize,
        viewerId,
      ]),
      collectionRepository.find({
        where: { status: 'published', isShortsShelf: false },
        order: { position: 'ASC', id: 'ASC' },
      }),
      openCallRepository.find({
        where: { status: 'published', deadlineAt: MoreThan(now) },
        order: { deadlineAt: 'ASC', id: 'ASC' },
        take: CINEMA_LIMITS.homeOpenCallsMax,
      }),
      this.queryContinueRows(viewerId, null),
    ]);

    const curatorPersonaIds = pickRows.flatMap((row) =>
      row.curator_persona_id === null ? [] : [row.curator_persona_id],
    );
    const [cardsById, curatorsById, collectionCards] = await Promise.all([
      this.cardLoader.loadVisibleCardsByIds(viewerId, [
        ...pickRows.map((row) => row.title_id),
        ...newArrivalRows.map((row) => row.id),
        ...shortRows.map((row) => row.id),
        ...continueRows.map((row) => row.title_id),
      ]),
      this.cardLoader.loadLinkablePersonaRefs(viewerId, curatorPersonaIds, {
        kind: CINEMA_CURATOR_PERSONA_KIND,
      }),
      this.cardLoader.loadCollectionCards(viewerId, collections),
    ]);

    const picks = this.buildPicks(pickRows, cardsById, curatorsById);
    return {
      week: weekStartsOn === null ? null : { startsOn: weekStartsOn },
      cover: picks[0] ?? null,
      picks: picks.slice(1),
      newArrivals: this.cardsInOrder(
        newArrivalRows.map((row) => row.id),
        cardsById,
      ),
      collections: collectionCards
        .filter((card) => card.titleCount > 0)
        .slice(0, CINEMA_LIMITS.homeRailSize),
      shorts: this.cardsInOrder(
        shortRows.map((row) => row.id),
        cardsById,
      ),
      openCalls: openCalls.map((call) => toCinemaOpenCall(call, now)),
      continueWatching: this.buildContinueItems(continueRows, cardsById),
    };
  }

  async getMadeHere(viewerId: string): Promise<CinemaMadeHere> {
    const shelfCollections = await this.dataSource
      .getRepository(CinemaCollection)
      .find({
        where: { status: 'published', isShortsShelf: true },
        order: { position: 'ASC', id: 'ASC' },
      });
    const shelfIds = shelfCollections.map((collection) => collection.id);
    const [entryRows, makerRows, continueRows, shelfCards] = await Promise.all([
      shelfIds.length === 0
        ? Promise.resolve<ShelfEntryRow[]>([])
        : this.dataSource.query<ShelfEntryRow[]>(MADE_HERE_SHELF_ENTRIES_SQL, [
            shelfIds,
            CINEMA_LIMITS.madeHereShelfSize,
            viewerId,
          ]),
      this.dataSource.query<CinemaPersonaRow[]>(MADE_HERE_MAKERS_SQL, [
        CINEMA_LIMITS.madeHereMakersMax,
        viewerId,
      ]),
      this.queryContinueRows(viewerId, 'short'),
      this.cardLoader.loadCollectionCards(viewerId, shelfCollections),
    ]);
    const cardsById = await this.cardLoader.loadVisibleCardsByIds(viewerId, [
      ...entryRows.map((row) => row.title_id),
      ...continueRows.map((row) => row.title_id),
    ]);

    const entryIdsByShelf = new Map<string, string[]>();
    for (const row of entryRows) {
      const entryIds = entryIdsByShelf.get(row.collection_id) ?? [];
      entryIds.push(row.title_id);
      entryIdsByShelf.set(row.collection_id, entryIds);
    }
    return {
      // A shelf with no film this viewer can see is left out, as the hub and
      // the collections index leave one out, so it never opens to a 404.
      shelves: shelfCards
        .filter((collection) => collection.titleCount > 0)
        .map((collection) => ({
          collection,
          titles: this.cardsInOrder(
            entryIdsByShelf.get(collection.id) ?? [],
            cardsById,
          ),
        })),
      makers: makerRows.map((row) => toCinemaPersonaRef(row)),
      continueWatching: this.buildContinueItems(continueRows, cardsById),
    };
  }

  /** The visible picks of a week, renumbered from 0 so the first visible pick
   *  is the cover (D8). */
  async loadVisiblePicks(
    viewerId: string,
    weekStartsOn: string,
  ): Promise<CinemaPick[]> {
    const pickRows = await this.dataSource.query<PickRow[]>(
      HUB_VISIBLE_PICKS_SQL,
      [weekStartsOn, viewerId],
    );
    const curatorPersonaIds = pickRows.flatMap((row) =>
      row.curator_persona_id === null ? [] : [row.curator_persona_id],
    );
    const [cardsById, curatorsById] = await Promise.all([
      this.cardLoader.loadVisibleCardsByIds(
        viewerId,
        pickRows.map((row) => row.title_id),
      ),
      this.cardLoader.loadLinkablePersonaRefs(viewerId, curatorPersonaIds, {
        kind: CINEMA_CURATOR_PERSONA_KIND,
      }),
    ]);
    return this.buildPicks(pickRows, cardsById, curatorsById);
  }

  /** Unfinished visible titles of the member, most recently watched first. */
  async loadContinueWatching(
    viewerId: string,
    options: { kind?: CinemaTitleKind },
  ): Promise<CinemaContinueItem[]> {
    const continueRows = await this.queryContinueRows(
      viewerId,
      options.kind ?? null,
    );
    const cardsById = await this.cardLoader.loadVisibleCardsByIds(
      viewerId,
      continueRows.map((row) => row.title_id),
    );
    return this.buildContinueItems(continueRows, cardsById);
  }

  private queryContinueRows(
    viewerId: string,
    kind: CinemaTitleKind | null,
  ): Promise<ContinueRow[]> {
    return this.dataSource.query<ContinueRow[]>(CONTINUE_WATCHING_SQL, [
      viewerId,
      kind,
    ]);
  }

  private buildPicks(
    pickRows: PickRow[],
    cardsById: Map<string, CinemaTitleCard>,
    curatorsById: Map<string, CinemaPersonaRef>,
  ): CinemaPick[] {
    const picks: CinemaPick[] = [];
    for (const row of pickRows) {
      const title = cardsById.get(row.title_id);
      if (title === undefined) {
        continue;
      }
      picks.push({
        title,
        position: picks.length,
        note: row.note,
        curator:
          row.curator_persona_id === null
            ? null
            : (curatorsById.get(row.curator_persona_id) ?? null),
      });
    }
    return picks;
  }

  private buildContinueItems(
    continueRows: ContinueRow[],
    cardsById: Map<string, CinemaTitleCard>,
  ): CinemaContinueItem[] {
    const items: CinemaContinueItem[] = [];
    for (const row of continueRows) {
      const title = cardsById.get(row.title_id);
      if (title === undefined) {
        continue;
      }
      items.push({
        title,
        positionSeconds: row.position_seconds,
        updatedAt: new Date(row.updated_at).toISOString(),
      });
    }
    return items;
  }

  private cardsInOrder(
    titleIds: string[],
    cardsById: Map<string, CinemaTitleCard>,
  ): CinemaTitleCard[] {
    return titleIds.flatMap((titleId) => {
      const card = cardsById.get(titleId);
      return card === undefined ? [] : [card];
    });
  }
}
