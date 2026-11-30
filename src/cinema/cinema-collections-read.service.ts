import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { cinemaError } from './cinema.constants';
import {
  personaCreatorBlockedSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import { CinemaCardLoader } from './cinema-card-loader.service';
import {
  toCinemaOpenCall,
  type CinemaCollection,
  type CinemaCollectionCard,
  type CinemaOpenCall,
} from './cinema-response';
import { visibleCinemaTitleSql } from './cinema-visibility';
import { CinemaCollection as CinemaCollectionEntity } from './entities/cinema-collection.entity';
import { CinemaOpenCall as CinemaOpenCallEntity } from './entities/cinema-open-call.entity';

/** A "why" curator whose persona creator is blocked either way with the
 *  viewer in `$2`. */
const WHY_CURATOR_BLOCKED_SQL = personaCreatorBlockedSql(
  '"entry"."why_curator_persona_id"',
  '$2',
);

/** Entries of one collection that pass the visibility rule and the Cinema
 *  block rule, positions as stored. A "why" curator blocked with the viewer
 *  is dropped together with the note: those are the curator's own words and
 *  never reach the viewer unattributed. `$1` is the collection id, `$2` the
 *  viewer. */
export const COLLECTION_VISIBLE_ENTRIES_SQL = `
SELECT "entry"."title_id", "entry"."position",
       CASE WHEN ${WHY_CURATOR_BLOCKED_SQL} THEN NULL ELSE "entry"."why_note" END AS "why_note",
       CASE WHEN ${WHY_CURATOR_BLOCKED_SQL} THEN NULL ELSE "entry"."why_curator_persona_id" END AS "why_curator_persona_id"
  FROM "cinema_collection_titles" "entry"
  JOIN "cinema_titles" "title" ON "title"."id" = "entry"."title_id"
 WHERE "entry"."collection_id" = $1 AND ${visibleCinemaTitleSql('title')}
   AND ${titleVisibleThroughBlocksSql('title', '$2')}
 ORDER BY "entry"."position" ASC, "entry"."id" ASC`;

interface EntryRow {
  title_id: string;
  position: number;
  why_note: string | null;
  why_curator_persona_id: string | null;
}

/**
 * Member reads of collections and open calls. Draft collections and open
 * calls answer the same 404 as a missing slug, and collection entries pass
 * through the visibility rule on every request.
 */
@Injectable()
export class CinemaCollectionsReadService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly cardLoader: CinemaCardLoader,
  ) {}

  /** Published collections by position, shorts shelves included. A collection
   *  with no film the viewer can see is left out. */
  async listCollections(viewerId: string): Promise<CinemaCollectionCard[]> {
    const collections = await this.dataSource
      .getRepository(CinemaCollectionEntity)
      .find({
        where: { status: 'published' },
        order: { position: 'ASC', id: 'ASC' },
      });
    const cards = await this.cardLoader.loadCollectionCards(
      viewerId,
      collections,
    );
    return cards.filter((card) => card.titleCount > 0);
  }

  async getCollection(
    viewerId: string,
    slug: string,
  ): Promise<CinemaCollection> {
    const collection = await this.dataSource
      .getRepository(CinemaCollectionEntity)
      .findOne({ where: { slug: slug.toLowerCase(), status: 'published' } });
    if (collection === null) {
      throw cinemaError('cinema_collection_not_found');
    }
    const entryRows = await this.dataSource.query<EntryRow[]>(
      COLLECTION_VISIBLE_ENTRIES_SQL,
      [collection.id, viewerId],
    );
    if (entryRows.length === 0) {
      // Every film of this collection is unavailable, so the collection is
      // hidden like the index hides it.
      throw cinemaError('cinema_collection_not_found');
    }
    const whyCuratorIds = entryRows.flatMap((row) =>
      row.why_curator_persona_id === null ? [] : [row.why_curator_persona_id],
    );
    const [cardsById, whyCuratorsById, cards] = await Promise.all([
      this.cardLoader.loadVisibleCardsByIds(
        viewerId,
        entryRows.map((row) => row.title_id),
      ),
      // The entries query already nulls a blocked "why" curator and its
      // note; the viewer argument keeps the loader on the same rule.
      this.cardLoader.loadLinkablePersonaRefs(viewerId, whyCuratorIds),
      this.cardLoader.loadCollectionCards(viewerId, [collection]),
    ]);

    const entries: CinemaCollection['entries'] = [];
    for (const row of entryRows) {
      const title = cardsById.get(row.title_id);
      if (title === undefined) {
        continue;
      }
      entries.push({
        title,
        position: row.position,
        whyNote: row.why_note,
        whyCurator:
          row.why_curator_persona_id === null
            ? null
            : (whyCuratorsById.get(row.why_curator_persona_id) ?? null),
      });
    }
    const [card] = cards;
    if (card === undefined) {
      throw cinemaError('cinema_collection_not_found');
    }
    return { ...card, essay: collection.essay, entries };
  }

  /** Published open calls: open ones by deadline ascending, then closed ones
   *  by deadline descending. */
  async listOpenCalls(now: Date = new Date()): Promise<CinemaOpenCall[]> {
    const calls = await this.dataSource
      .getRepository(CinemaOpenCallEntity)
      .find({ where: { status: 'published' } });
    const nowMilliseconds = now.getTime();
    const openCalls = calls
      .filter((call) => call.deadlineAt.getTime() > nowMilliseconds)
      .sort(
        (first, second) =>
          first.deadlineAt.getTime() - second.deadlineAt.getTime() ||
          first.id.localeCompare(second.id),
      );
    const closedCalls = calls
      .filter((call) => call.deadlineAt.getTime() <= nowMilliseconds)
      .sort(
        (first, second) =>
          second.deadlineAt.getTime() - first.deadlineAt.getTime() ||
          first.id.localeCompare(second.id),
      );
    return [...openCalls, ...closedCalls].map((call) =>
      toCinemaOpenCall(call, now),
    );
  }

  async getOpenCall(
    slug: string,
    now: Date = new Date(),
  ): Promise<CinemaOpenCall> {
    const call = await this.dataSource
      .getRepository(CinemaOpenCallEntity)
      .findOne({ where: { slug: slug.toLowerCase(), status: 'published' } });
    if (call === null) {
      throw cinemaError('cinema_open_call_not_found');
    }
    return toCinemaOpenCall(call, now);
  }
}
