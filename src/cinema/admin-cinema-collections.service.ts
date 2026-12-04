import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager, In } from 'typeorm';
import { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { toImageUrl } from '../common/image-url';
import { ModAuditService } from '../moderation/mod-audit.service';
import { checkImageSlot } from '../storage/image-slot/check-image-slot';
import { IMAGE_SLOT_POLICIES } from '../storage/image-slot/image-slot-policy';
import {
  type AdminCinemaCollection,
  type CinemaCollectionOrderDto,
  type CreateCinemaCollectionDto,
  type ReplaceCinemaCollectionCuratorsDto,
  type ReplaceCinemaCollectionTitlesDto,
  type UpdateCinemaCollectionDto,
} from './dto/admin-cinema-collection.dto';
import { toAdminCinemaTitleRow } from './admin-cinema-title-reader.service';
import {
  CINEMA_AUDIT_ACTIONS,
  type CinemaCuratorRole,
  cinemaError,
} from './cinema.constants';
import { writeCinemaAudit } from './cinema-audit';
import { assertLinkablePersona } from './cinema-persona-checks';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  toCinemaPersonaRef,
  type CinemaCuratorRef,
  type CinemaPersonaRef,
  type CinemaPersonaRow,
} from './cinema-response';
import { allocateCinemaSlug, cinemaSlugBase } from './cinema-slug';
import { assertCinemaUploadKey } from './cinema-upload-access';
import { visibleCinemaTitleSql } from './cinema-visibility';
import { CinemaCollectionCurator } from './entities/cinema-collection-curator.entity';
import { CinemaCollectionTitle } from './entities/cinema-collection-title.entity';
import { CinemaCollection } from './entities/cinema-collection.entity';
import { CinemaTitle } from './entities/cinema-title.entity';

/** Create takes this first, so positions and generated slugs are decided one
 *  write at a time. Staff-only and tiny. */
export const LOCK_CINEMA_COLLECTIONS_SQL =
  'LOCK TABLE "cinema_collections" IN SHARE ROW EXCLUSIVE MODE';

/** Reorder locks every collection row in id order, the same row lock each
 *  single-collection write takes, so the two can never wait on each other in
 *  a cycle. Answers the stored ids. */
export const LOCK_ALL_CINEMA_COLLECTION_ROWS_SQL = `SELECT "id" FROM "cinema_collections" ORDER BY "id" FOR UPDATE`;

/** The highest position in use, or null with no collection. */
export const MAX_CINEMA_COLLECTION_POSITION_SQL = `SELECT MAX("position") AS "max_position" FROM "cinema_collections"`;

/** `$1` is a slug and `$2` a collection id to ignore, or null. */
export const CINEMA_COLLECTION_SLUG_TAKEN_SQL = `SELECT 1 AS "found" FROM "cinema_collections" WHERE "slug" = $1 AND ($2::uuid IS NULL OR "id" <> $2)`;

/** `$1` is the list of title ids a replacement names. */
export const EXISTING_CINEMA_TITLE_IDS_SQL = `SELECT "id" FROM "cinema_titles" WHERE "id" = ANY($1::uuid[])`;

/** `$1` is a collection id. The personas currently curating it. */
export const CINEMA_COLLECTION_CURATOR_IDS_SQL = `SELECT "persona_id" FROM "cinema_collection_curators" WHERE "collection_id" = $1`;

/** `$1` is a collection id, `$2` the persona ids that still curate it. No
 *  "why this film" note may name a former curator. */
export const CLEAR_FORMER_CURATOR_NOTES_SQL = `UPDATE "cinema_collection_titles" SET "why_curator_persona_id" = NULL WHERE "collection_id" = $1 AND "why_curator_persona_id" <> ALL($2::uuid[])`;

/** `$1` is a collection id. Any entry a member could watch today. */
export const CINEMA_COLLECTION_HAS_VISIBLE_ENTRY_SQL = `SELECT 1 AS "found"
  FROM "cinema_collection_titles" "entry"
  JOIN "cinema_titles" "title" ON "title"."id" = "entry"."title_id"
 WHERE "entry"."collection_id" = $1
   AND ${visibleCinemaTitleSql('title')}
 LIMIT 1`;

/** `$1` is the collection ids in their new order. */
export const REORDER_CINEMA_COLLECTIONS_SQL = `UPDATE "cinema_collections" "collection"
   SET "position" = "ordering"."ordinal" - 1
  FROM unnest($1::uuid[]) WITH ORDINALITY AS "ordering"("id", "ordinal")
 WHERE "collection"."id" = "ordering"."id"`;

/** `$1` is a list of collection ids. Every stored curator, listenable or
 *  not, because staff see them all. */
export const ADMIN_COLLECTION_CURATORS_SQL = `SELECT "curator"."collection_id" AS "collection_id",
       "curator"."role" AS "curator_role",
       ${CINEMA_PERSONA_COLUMNS_SQL}
  FROM "cinema_collection_curators" "curator"
  JOIN "subprofiles" "persona" ON "persona"."id" = "curator"."persona_id"
 WHERE "curator"."collection_id" = ANY($1::uuid[])
 ORDER BY "curator"."position" ASC`;

/** `$1` is a list of collection ids. */
export const ADMIN_COLLECTION_ENTRIES_SQL = `SELECT "entry"."collection_id" AS "collection_id",
       "entry"."title_id" AS "title_id",
       "entry"."position" AS "entry_position",
       "entry"."why_note" AS "why_note",
       "entry"."why_curator_persona_id" AS "why_curator_persona_id"
  FROM "cinema_collection_titles" "entry"
 WHERE "entry"."collection_id" = ANY($1::uuid[])
 ORDER BY "entry"."position" ASC`;

interface CuratorRow extends CinemaPersonaRow {
  collection_id: string;
  curator_role: CinemaCuratorRole;
}

interface EntryRow {
  collection_id: string;
  title_id: string;
  entry_position: number;
  why_note: string | null;
  why_curator_persona_id: string | null;
}

const UNIQUE_VIOLATION_CODE = '23505';

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; driverError?: unknown };
  if (candidate.code === UNIQUE_VIOLATION_CODE) return true;
  const driverError = candidate.driverError;
  return (
    typeof driverError === 'object' &&
    driverError !== null &&
    (driverError as { code?: unknown }).code === UNIQUE_VIOLATION_CODE
  );
}

/** Blank text is stored as nothing. */
function blankToNull(text: string | null | undefined): string | null {
  const trimmed = text?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Staff side of Cinema collections (contract 4.7). Every write holds the
 * collection row lock, records its audit row in the same transaction and
 * answers the collection as stored. A removed or unpublished film can sit
 * in a collection (entries may be drafts); member reads drop what a member
 * cannot watch, and publishing needs at least one watchable entry.
 */
@Injectable()
export class AdminCinemaCollectionsService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly modAudit: ModAuditService,
  ) {}

  list(): Promise<AdminCinemaCollection[]> {
    return this.loadCollections(this.dataSource.manager, null);
  }

  async create(
    actor: CurrentUserData,
    dto: CreateCinemaCollectionDto,
  ): Promise<AdminCinemaCollection> {
    assertCinemaUploadKey(dto.coverImageUrl, 'cinema-poster');
    checkImageSlot(
      actor.userId,
      dto.coverImageUrl,
      [],
      IMAGE_SLOT_POLICIES['shared-image'],
    );
    return this.withSlugConflict(() =>
      this.dataSource.transaction(async (manager) => {
        await manager.query(LOCK_CINEMA_COLLECTIONS_SQL);
        const slug = dto.slug
          ? await this.assertSlugFree(manager, dto.slug, null)
          : await allocateCinemaSlug(
              cinemaSlugBase(dto.title, 'collection'),
              (candidate) => this.isSlugTaken(manager, candidate, null),
            );
        const positionRows = await manager.query<
          { max_position: number | null }[]
        >(MAX_CINEMA_COLLECTION_POSITION_SQL);
        const maxPosition = positionRows[0]?.max_position ?? -1;
        const saved = await manager.save(
          manager.create(CinemaCollection, {
            slug,
            title: dto.title,
            tagline: blankToNull(dto.tagline),
            essay: blankToNull(dto.essay),
            coverImageUrl: dto.coverImageUrl ?? null,
            status: 'draft',
            isShortsShelf: dto.isShortsShelf ?? false,
            position: maxPosition + 1,
            publishedAt: null,
            createdById: actor.userId,
          }),
        );
        await writeCinemaAudit(this.modAudit, manager, {
          actorId: actor.userId,
          action: CINEMA_AUDIT_ACTIONS.collectionCreated,
          subjectId: saved.id,
        });
        return this.loadOne(manager, saved.id);
      }),
    );
  }

  async update(
    actor: CurrentUserData,
    collectionId: string,
    dto: UpdateCinemaCollectionDto,
  ): Promise<AdminCinemaCollection> {
    assertCinemaUploadKey(dto.coverImageUrl, 'cinema-poster');
    return this.withSlugConflict(() =>
      this.dataSource.transaction(async (manager) => {
        const collection = await this.lockCollection(manager, collectionId);
        checkImageSlot(
          actor.userId,
          dto.coverImageUrl,
          [collection.coverImageUrl],
          IMAGE_SLOT_POLICIES['shared-image'],
        );
        const changes: Partial<CinemaCollection> = {};
        if (dto.title !== undefined) changes.title = dto.title;
        if (dto.slug !== undefined && dto.slug !== collection.slug) {
          await this.assertSlugFree(manager, dto.slug, collection.id);
          changes.slug = dto.slug;
        }
        if (dto.tagline !== undefined) {
          changes.tagline = blankToNull(dto.tagline);
        }
        if (dto.essay !== undefined) changes.essay = blankToNull(dto.essay);
        if (dto.coverImageUrl !== undefined) {
          changes.coverImageUrl = dto.coverImageUrl;
        }
        if (dto.isShortsShelf !== undefined) {
          changes.isShortsShelf = dto.isShortsShelf;
        }
        const changedFields = Object.keys(changes);
        if (changedFields.length > 0) {
          await manager.update(
            CinemaCollection,
            { id: collection.id },
            changes,
          );
          await writeCinemaAudit(this.modAudit, manager, {
            actorId: actor.userId,
            action: CINEMA_AUDIT_ACTIONS.collectionUpdated,
            subjectId: collection.id,
            detail: `fields=${changedFields.join(',')}`,
          });
        }
        return this.loadOne(manager, collection.id);
      }),
    );
  }

  replaceTitles(
    actorId: string,
    collectionId: string,
    dto: ReplaceCinemaCollectionTitlesDto,
  ): Promise<AdminCinemaCollection> {
    return this.dataSource.transaction(async (manager) => {
      const collection = await this.lockCollection(manager, collectionId);
      const titleIds = dto.entries.map((entry) => entry.titleId);
      if (titleIds.length > 0) {
        const existingRows = await manager.query<{ id: string }[]>(
          EXISTING_CINEMA_TITLE_IDS_SQL,
          [titleIds],
        );
        if (existingRows.length !== new Set(titleIds).size) {
          throw cinemaError('cinema_title_not_found');
        }
      }
      const curatorRows = await manager.query<{ persona_id: string }[]>(
        CINEMA_COLLECTION_CURATOR_IDS_SQL,
        [collection.id],
      );
      const curatingPersonaIds = new Set(
        curatorRows.map((row) => row.persona_id),
      );
      const whyCuratorPersonaIds = dto.entries.map((entry) =>
        entry.whyCuratorPersonaId
          ? entry.whyCuratorPersonaId.toLowerCase()
          : null,
      );
      for (const whyCuratorPersonaId of whyCuratorPersonaIds) {
        if (
          whyCuratorPersonaId &&
          !curatingPersonaIds.has(whyCuratorPersonaId)
        ) {
          throw cinemaError('cinema_why_curator_not_curating');
        }
      }
      await manager.delete(CinemaCollectionTitle, {
        collectionId: collection.id,
      });
      if (dto.entries.length > 0) {
        await manager.insert(
          CinemaCollectionTitle,
          dto.entries.map((entry, index) => ({
            collectionId: collection.id,
            titleId: entry.titleId,
            position: index,
            whyNote: blankToNull(entry.whyNote),
            whyCuratorPersonaId: whyCuratorPersonaIds[index],
          })),
        );
      }
      await this.touch(manager, collection.id);
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.collectionTitlesReplaced,
        subjectId: collection.id,
        detail: `entries=${dto.entries.length}`,
      });
      return this.loadOne(manager, collection.id);
    });
  }

  replaceCurators(
    actorId: string,
    collectionId: string,
    dto: ReplaceCinemaCollectionCuratorsDto,
  ): Promise<AdminCinemaCollection> {
    return this.dataSource.transaction(async (manager) => {
      const collection = await this.lockCollection(manager, collectionId);
      for (const curator of dto.curators) {
        await assertLinkablePersona(manager, curator.personaId, {
          requiredKind: 'curator',
        });
      }
      await manager.delete(CinemaCollectionCurator, {
        collectionId: collection.id,
      });
      if (dto.curators.length > 0) {
        await manager.insert(
          CinemaCollectionCurator,
          dto.curators.map((curator, index) => ({
            collectionId: collection.id,
            personaId: curator.personaId,
            role: curator.role,
            position: index,
          })),
        );
      }
      await manager.query(CLEAR_FORMER_CURATOR_NOTES_SQL, [
        collection.id,
        dto.curators.map((curator) => curator.personaId),
      ]);
      await this.touch(manager, collection.id);
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.collectionCuratorsReplaced,
        subjectId: collection.id,
        detail: `curators=${dto.curators.length}`,
      });
      return this.loadOne(manager, collection.id);
    });
  }

  reorder(
    actorId: string,
    dto: CinemaCollectionOrderDto,
  ): Promise<AdminCinemaCollection[]> {
    return this.dataSource.transaction(async (manager) => {
      const storedCollections = await manager.query<{ id: string }[]>(
        LOCK_ALL_CINEMA_COLLECTION_ROWS_SQL,
      );
      const requestedIds = dto.collectionIds.map((collectionId) =>
        collectionId.toLowerCase(),
      );
      const requestedIdSet = new Set(requestedIds);
      const isEveryCollectionOnce =
        requestedIdSet.size === requestedIds.length &&
        requestedIds.length === storedCollections.length &&
        storedCollections.every((stored) => requestedIdSet.has(stored.id));
      if (!isEveryCollectionOnce) {
        throw cinemaError('cinema_collection_order_mismatch');
      }
      if (requestedIds.length > 0) {
        await manager.query(REORDER_CINEMA_COLLECTIONS_SQL, [requestedIds]);
        await writeCinemaAudit(this.modAudit, manager, {
          actorId,
          action: CINEMA_AUDIT_ACTIONS.collectionsReordered,
          subjectId: 'collection-order',
          detail: `collections=${requestedIds.length}`,
        });
      }
      return this.loadCollections(manager, null);
    });
  }

  publish(
    actorId: string,
    collectionId: string,
  ): Promise<AdminCinemaCollection> {
    return this.dataSource.transaction(async (manager) => {
      const collection = await this.lockCollection(manager, collectionId);
      if (collection.status === 'published') {
        return this.loadOne(manager, collection.id);
      }
      const visibleRows = await manager.query<unknown[]>(
        CINEMA_COLLECTION_HAS_VISIBLE_ENTRY_SQL,
        [collection.id],
      );
      if (visibleRows.length === 0) {
        throw cinemaError('cinema_collection_publish_empty');
      }
      await manager.update(
        CinemaCollection,
        { id: collection.id },
        { status: 'published', publishedAt: new Date() },
      );
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.collectionPublished,
        subjectId: collection.id,
      });
      return this.loadOne(manager, collection.id);
    });
  }

  unpublish(
    actorId: string,
    collectionId: string,
  ): Promise<AdminCinemaCollection> {
    return this.dataSource.transaction(async (manager) => {
      const collection = await this.lockCollection(manager, collectionId);
      if (collection.status === 'draft') {
        return this.loadOne(manager, collection.id);
      }
      await manager.update(
        CinemaCollection,
        { id: collection.id },
        { status: 'draft', publishedAt: null },
      );
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.collectionUnpublished,
        subjectId: collection.id,
      });
      return this.loadOne(manager, collection.id);
    });
  }

  remove(actorId: string, collectionId: string): Promise<void> {
    return this.dataSource.transaction(async (manager) => {
      const collection = await this.lockCollection(manager, collectionId);
      if (collection.status === 'published') {
        throw cinemaError('cinema_collection_not_draft');
      }
      await manager.delete(CinemaCollection, { id: collection.id });
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.collectionDeleted,
        subjectId: collection.id,
      });
    });
  }

  /** The collection row under `FOR UPDATE`, or 404. */
  private async lockCollection(
    manager: EntityManager,
    collectionId: string,
  ): Promise<CinemaCollection> {
    const collection = await manager.findOne(CinemaCollection, {
      where: { id: collectionId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!collection) {
      throw cinemaError('cinema_collection_not_found');
    }
    return collection;
  }

  private async touch(
    manager: EntityManager,
    collectionId: string,
  ): Promise<void> {
    await manager.update(
      CinemaCollection,
      { id: collectionId },
      { updatedAt: new Date() },
    );
  }

  private async isSlugTaken(
    manager: EntityManager,
    slug: string,
    exceptCollectionId: string | null,
  ): Promise<boolean> {
    const takenRows = await manager.query<unknown[]>(
      CINEMA_COLLECTION_SLUG_TAKEN_SQL,
      [slug, exceptCollectionId],
    );
    return takenRows.length > 0;
  }

  private async assertSlugFree(
    manager: EntityManager,
    slug: string,
    exceptCollectionId: string | null,
  ): Promise<string> {
    if (await this.isSlugTaken(manager, slug, exceptCollectionId)) {
      throw cinemaError('cinema_slug_taken');
    }
    return slug;
  }

  /** A slug claimed by a write that committed first surfaces as the unique
   *  violation and answers the same 409 the pre-check gives. */
  private async withSlugConflict<Result>(
    write: () => Promise<Result>,
  ): Promise<Result> {
    try {
      return await write();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw cinemaError('cinema_slug_taken');
      }
      throw error;
    }
  }

  private async loadOne(
    manager: EntityManager,
    collectionId: string,
  ): Promise<AdminCinemaCollection> {
    const [collection] = await this.loadCollections(manager, collectionId);
    if (!collection) {
      throw cinemaError('cinema_collection_not_found');
    }
    return collection;
  }

  /** Every collection by position, or the one named. Staff see every stored
   *  curator and every entry, whatever its film's state. */
  private async loadCollections(
    runner: EntityManager,
    onlyCollectionId: string | null,
  ): Promise<AdminCinemaCollection[]> {
    const collections = await runner.find(CinemaCollection, {
      where: onlyCollectionId ? { id: onlyCollectionId } : undefined,
      order: { position: 'ASC', createdAt: 'ASC' },
    });
    if (collections.length === 0) {
      return [];
    }
    const collectionIds = collections.map((collection) => collection.id);
    const curatorRows = await runner.query<CuratorRow[]>(
      ADMIN_COLLECTION_CURATORS_SQL,
      [collectionIds],
    );
    const entryRows = await runner.query<EntryRow[]>(
      ADMIN_COLLECTION_ENTRIES_SQL,
      [collectionIds],
    );
    const titleIds = [...new Set(entryRows.map((row) => row.title_id))];
    const titles =
      titleIds.length > 0
        ? await runner.find(CinemaTitle, { where: { id: In(titleIds) } })
        : [];
    const titlesById = new Map(titles.map((title) => [title.id, title]));

    return collections.map((collection) => {
      const curators: CinemaCuratorRef[] = [];
      const personasById = new Map<string, CinemaPersonaRef>();
      for (const row of curatorRows) {
        if (row.collection_id !== collection.id) continue;
        const persona = toCinemaPersonaRef(row);
        personasById.set(persona.id, persona);
        curators.push({ persona, role: row.curator_role });
      }
      const entries: AdminCinemaCollection['entries'] = [];
      for (const row of entryRows) {
        if (row.collection_id !== collection.id) continue;
        const title = titlesById.get(row.title_id);
        if (!title) continue;
        entries.push({
          title: toAdminCinemaTitleRow(title),
          position: row.entry_position,
          whyNote: row.why_note,
          whyCurator: row.why_curator_persona_id
            ? (personasById.get(row.why_curator_persona_id) ?? null)
            : null,
        });
      }
      return {
        id: collection.id,
        slug: collection.slug,
        title: collection.title,
        tagline: collection.tagline,
        essay: collection.essay,
        coverImageUrl: toImageUrl(collection.coverImageUrl),
        status: collection.status,
        isShortsShelf: collection.isShortsShelf,
        position: collection.position,
        publishedAt: collection.publishedAt
          ? collection.publishedAt.toISOString()
          : null,
        curators,
        entries,
        updatedAt: collection.updatedAt.toISOString(),
      };
    });
  }
}
