import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { DEFAULT_LIST_LIMIT } from '../common/pagination';
import {
  CINEMA_LIMITS,
  CINEMA_SLUG_PATTERN,
  cinemaError,
  type CinemaCreditRole,
  type CinemaIdentityTag,
} from './cinema.constants';
import {
  personaCreatorClearOfBlocksSql,
  titleVisibleThroughBlocksSql,
} from './cinema-block-sql';
import { CinemaCardLoader } from './cinema-card-loader.service';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  toCinemaContentNote,
  toCinemaPersonaRef,
  type CinemaCredit,
  type CinemaTitleCard,
  type CinemaTitleDetail,
} from './cinema-response';
import {
  isCinemaTitleVisible,
  linkableCinemaPersonaSql,
  visibleCinemaTitleSql,
} from './cinema-visibility';
import { CinemaCollection } from './entities/cinema-collection.entity';
import { CinemaContentNote } from './entities/cinema-content-note.entity';
import { CinemaTitle } from './entities/cinema-title.entity';

/** Every credit of a title by position, with the persona columns, whether the
 *  persona passes the listenable rule, and whether the viewer owns or co-owns
 *  it. `is_mine` follows `persona_id` whatever the persona's state, so an
 *  owner can still remove a credit whose persona stopped being listenable.
 *  A credit whose persona creator is blocked either way with the viewer is
 *  dropped (Cinema block rule 2). `$1` is the title id, `$2` the viewer. */
export const TITLE_CREDITS_SQL = `
SELECT "credit"."id" AS "credit_id", "credit"."role", "credit"."display_name" AS "credit_display_name",
       "credit"."position", "credit"."identity_tags", "credit"."persona_id" AS "credit_persona_id",
       ${CINEMA_PERSONA_COLUMNS_SQL},
       ("persona"."id" IS NOT NULL AND ${linkableCinemaPersonaSql('persona')}) AS "is_linkable",
       EXISTS (SELECT 1 FROM "subprofile_members" "member" WHERE "member"."subprofile_id" = "credit"."persona_id" AND "member"."user_id" = $2) AS "is_mine"
  FROM "cinema_title_credits" "credit"
  LEFT JOIN "subprofiles" "persona" ON "persona"."id" = "credit"."persona_id"
 WHERE "credit"."title_id" = $1
   AND ${personaCreatorClearOfBlocksSql('"credit"."persona_id"', '$2')}
 ORDER BY "credit"."position" ASC, "credit"."id" ASC`;

/** Published collections holding a title, by collection position. `$1` is the
 *  title id, `$2` the cap. */
export const TITLE_COLLECTIONS_SQL = `
SELECT "collection"."id"
  FROM "cinema_collections" "collection"
  JOIN "cinema_collection_titles" "entry" ON "entry"."collection_id" = "collection"."id"
 WHERE "entry"."title_id" = $1 AND "collection"."status" = 'published'
 ORDER BY "collection"."position" ASC, "collection"."id" ASC
 LIMIT $2`;

/** Up to `$4` titles the viewer (`$5`) can see sharing the format (`$2`) or a
 *  mood (`$3`) with title `$1`, most shared moods first. */
export const RELATED_TITLES_SQL = `
SELECT "title"."id"
  FROM "cinema_titles" "title"
 WHERE ${visibleCinemaTitleSql('title')} AND "title"."id" <> $1
   AND ${titleVisibleThroughBlocksSql('title', '$5')}
   AND (("title"."format" IS NOT NULL AND "title"."format" = $2) OR "title"."moods" && $3::varchar[])
 ORDER BY cardinality(ARRAY(SELECT unnest("title"."moods") INTERSECT SELECT unnest($3::varchar[]))) DESC,
          ("title"."format" IS NOT DISTINCT FROM $2) DESC, "title"."published_at" DESC, "title"."id" ASC
 LIMIT $4`;

interface TitleCreditRow {
  credit_id: string;
  role: CinemaCreditRole;
  credit_display_name: string;
  position: number;
  identity_tags: CinemaIdentityTag[] | null;
  credit_persona_id: string | null;
  id: string | null;
  handle: string | null;
  display_name: string | null;
  kind: string | null;
  avatar_url: string | null;
  is_linkable: boolean | null;
  is_mine: boolean;
}

/** A credit row to the wire shape. The persona links only while it passes
 *  the listenable rule; the stored identity tags reach only the persona's
 *  owners. */
export function toCinemaCredit(row: TitleCreditRow): CinemaCredit {
  const persona =
    row.is_linkable === true &&
    row.id !== null &&
    row.display_name !== null &&
    row.kind !== null
      ? toCinemaPersonaRef({
          id: row.id,
          handle: row.handle,
          display_name: row.display_name,
          kind: row.kind,
          avatar_url: row.avatar_url,
        })
      : null;
  return {
    id: row.credit_id,
    role: row.role,
    displayName: row.credit_display_name,
    persona,
    position: row.position,
    isMine: row.is_mine,
    myIdentityTags: row.is_mine ? (row.identity_tags ?? []) : null,
  };
}

/** `GET /cinema/titles/by-slug/:slug` and `GET /cinema/titles/:id`. A title
 *  that is missing, fails the visibility rule or is hidden from the viewer by
 *  the Cinema block rule answers 404 `cinema_title_not_found`, so neither
 *  existence nor a block leaks. */
@Injectable()
export class CinemaTitleDetailService {
  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(CinemaTitle)
    private readonly titles: Repository<CinemaTitle>,
    @InjectRepository(CinemaContentNote)
    private readonly contentNotes: Repository<CinemaContentNote>,
    @InjectRepository(CinemaCollection)
    private readonly collections: Repository<CinemaCollection>,
    private readonly cardLoader: CinemaCardLoader,
  ) {}

  async getBySlug(viewerId: string, slug: string): Promise<CinemaTitleDetail> {
    const normalizedSlug = slug.toLowerCase();
    if (
      normalizedSlug.length > CINEMA_LIMITS.slugMaxLength ||
      !CINEMA_SLUG_PATTERN.test(normalizedSlug)
    ) {
      throw cinemaError('cinema_title_not_found');
    }
    const title = await this.titles.findOne({
      where: { slug: normalizedSlug },
    });
    if (!title || !isCinemaTitleVisible(title)) {
      throw cinemaError('cinema_title_not_found');
    }
    if (await this.cardLoader.isTitleHiddenByBlock(viewerId, title.id)) {
      throw cinemaError('cinema_title_not_found');
    }

    const [
      cards,
      creditRows,
      notes,
      captionTracksByTitle,
      collectionCards,
      related,
    ] = await Promise.all([
      this.cardLoader.loadCards(viewerId, [title]),
      this.dataSource.query<TitleCreditRow[]>(TITLE_CREDITS_SQL, [
        title.id,
        viewerId,
      ]),
      this.contentNotes.find({
        where: { titleId: title.id },
        order: { position: 'ASC' },
      }),
      this.cardLoader.loadReadyCaptionTracks([title.id]),
      this.loadCollectionCards(viewerId, title.id),
      this.loadRelated(viewerId, title),
    ]);

    const [card] = cards;
    if (card === undefined) {
      throw cinemaError('cinema_title_not_found');
    }
    return {
      ...card,
      description: title.description,
      directorStatement: title.directorStatement,
      spokenLanguages: title.spokenLanguages,
      captionTracks: captionTracksByTitle.get(title.id) ?? [],
      hasPhotosensitivityWarning: title.hasPhotosensitivityWarning,
      credits: creditRows.map(toCinemaCredit),
      contentNotes: notes.map(toCinemaContentNote),
      collections: collectionCards,
      related,
    };
  }

  async getCardById(
    viewerId: string,
    titleId: string,
  ): Promise<CinemaTitleCard> {
    const cards = await this.cardLoader.loadVisibleCardsByIds(viewerId, [
      titleId,
    ]);
    const card = cards.get(titleId);
    if (!card) {
      throw cinemaError('cinema_title_not_found');
    }
    return card;
  }

  private async loadCollectionCards(viewerId: string, titleId: string) {
    const rows = await this.dataSource.query<{ id: string }[]>(
      TITLE_COLLECTIONS_SQL,
      [titleId, DEFAULT_LIST_LIMIT],
    );
    if (rows.length === 0) {
      return [];
    }
    const orderedIds = rows.map((row) => row.id);
    const loaded = await this.collections.findBy({ id: In(orderedIds) });
    const collectionById = new Map(
      loaded.map((collection) => [collection.id, collection]),
    );
    const ordered = orderedIds
      .map((collectionId) => collectionById.get(collectionId))
      .filter(
        (collection): collection is CinemaCollection =>
          collection !== undefined,
      );
    return this.cardLoader.loadCollectionCards(viewerId, ordered);
  }

  private async loadRelated(
    viewerId: string,
    title: CinemaTitle,
  ): Promise<CinemaTitleCard[]> {
    if (title.format === null && title.moods.length === 0) {
      return [];
    }
    const rows = await this.dataSource.query<{ id: string }[]>(
      RELATED_TITLES_SQL,
      [title.id, title.format, title.moods, CINEMA_LIMITS.relatedMax, viewerId],
    );
    const orderedIds = rows.map((row) => row.id);
    const cardsById = await this.cardLoader.loadVisibleCardsByIds(
      viewerId,
      orderedIds,
    );
    return orderedIds
      .map((relatedId) => cardsById.get(relatedId))
      .filter((card): card is CinemaTitleCard => card !== undefined);
  }
}
