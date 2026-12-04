import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import type { CurrentUserData } from '../auth/decorators/current-user.decorator';
import { isUniqueViolation } from '../common/db-errors';
import { storageKeyFromImageUrl } from '../common/image-url';
import { normalizePage, type Paginated } from '../common/pagination';
import { ModAuditService } from '../moderation/mod-audit.service';
import { checkImageSlot } from '../storage/image-slot/check-image-slot';
import { IMAGE_SLOT_POLICIES } from '../storage/image-slot/image-slot-policy';
import type { User } from '../users/entities/user.entity';
import {
  AdminCinemaTitleReader,
  toAdminCinemaTitleRow,
  type AdminCinemaTitle,
  type AdminCinemaTitleRow,
} from './admin-cinema-title-reader.service';
import { writeCinemaAudit } from './cinema-audit';
import { escapeLikePattern } from './cinema-browse-sql';
import { claimCreditNoticesWithin } from './cinema-credit-notices';
import { CinemaPlaybackService } from './cinema-playback.service';
import { CinemaReconciliationService } from './cinema-reconciliation.service';
import type { CinemaPlaybackSession } from './cinema-response';
import { allocateCinemaSlug, cinemaSlugBase } from './cinema-slug';
import { assertCinemaUploadKey } from './cinema-upload-access';
import { visibleCinemaTitleSql } from './cinema-visibility';
import {
  CINEMA_AUDIT_ACTIONS,
  CINEMA_LIMITS,
  cinemaError,
  type CinemaAdminTitleFilter,
} from './cinema.constants';
import {
  CINEMA_CREDITS_VISIBLE,
  type CinemaCreditsVisibleEvent,
} from './cinema.events';
import { CinemaService } from './cinema.service';
import type {
  AdminCinemaTitlesQuery,
  CreateCinemaTitleDto,
  UpdateCinemaTitleDto,
} from './dto/admin-cinema-title.dto';
import {
  CinemaTitle,
  TitleKind,
  TitleStatus,
} from './entities/cinema-title.entity';

/** The unique index that answers a slug claimed by a write that committed
 *  first. */
export const CINEMA_TITLE_SLUG_CONSTRAINT = 'UQ_cinema_titles_slug';

/**
 * The `WHERE` fragment of each admin list filter on the `title` alias (plan
 * D10). `published` is exactly the member visibility rule, so a taken-down
 * title never shows under it (the programme picker relies on that). `all`
 * narrows nothing.
 */
export const ADMIN_CINEMA_TITLE_FILTER_SQL: Record<
  CinemaAdminTitleFilter,
  string | null
> = {
  all: null,
  draft: `("title"."status" IN ('draft', 'awaiting_upload') AND "title"."removed_at" IS NULL)`,
  processing: `("title"."status" = 'processing')`,
  ready: `("title"."status" = 'ready' AND "title"."published_at" IS NULL AND "title"."removed_at" IS NULL)`,
  failed: `("title"."status" = 'failed')`,
  published: visibleCinemaTitleSql('title'),
  removed: `("title"."removed_at" IS NOT NULL)`,
};

/** The editable fields of `UpdateCinemaTitleDto`, which the audit detail
 *  names when they change. */
const UPDATABLE_TITLE_FIELDS = [
  'kind',
  'title',
  'slug',
  'format',
  'year',
  'countries',
  'spokenLanguages',
  'description',
  'directorStatement',
  'moods',
  'hasPhotosensitivityWarning',
  'coverImageUrl',
] as const;
type UpdatableTitleField = (typeof UPDATABLE_TITLE_FIELDS)[number];

function isUpdatableTitleField(name: string): name is UpdatableTitleField {
  return (UPDATABLE_TITLE_FIELDS as readonly string[]).includes(name);
}

/** An optional text field as stored: trimmed upstream, empty reads as null. */
function toStoredText(value: string | null | undefined): string | null {
  return value ? value : null;
}

const FILES_PATH_PREFIX = '/files/';

/** A cover value as stored: a bare storage key, or null for no cover. An
 *  empty value reads as null, and our own `/files/<key>` address (absolute or
 *  relative) collapses to its key before the upload kind checks run. */
export function toCoverKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const collapsed = storageKeyFromImageUrl(value);
  const key = collapsed.startsWith(FILES_PATH_PREFIX)
    ? collapsed.slice(FILES_PATH_PREFIX.length)
    : collapsed;
  return key ? key : null;
}

function isSameValue(stored: unknown, incoming: unknown): boolean {
  if (Array.isArray(stored) && Array.isArray(incoming)) {
    return (
      stored.length === incoming.length &&
      stored.every((item, index) => item === incoming[index])
    );
  }
  return stored === incoming;
}

/**
 * The staff film editor (`/admin/cinema/titles`): list, read, create, edit,
 * upload, refresh, preview, publish and unpublish. Take down, restore and
 * delete live in `AdminCinemaTakedownService`. Every write records a
 * `mod_audit_logs` row inside its transaction and answers the stored title.
 */
@Injectable()
export class AdminCinemaTitlesService {
  constructor(
    @InjectRepository(CinemaTitle)
    private readonly titles: Repository<CinemaTitle>,
    private readonly dataSource: DataSource,
    private readonly reader: AdminCinemaTitleReader,
    private readonly modAudit: ModAuditService,
    private readonly cinema: CinemaService,
    private readonly reconciliation: CinemaReconciliationService,
    private readonly playback: CinemaPlaybackService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  async list(
    query: AdminCinemaTitlesQuery,
  ): Promise<Paginated<AdminCinemaTitleRow>> {
    const page = normalizePage(query.page);
    const pageSize = Math.min(
      query.pageSize ?? CINEMA_LIMITS.adminTitlesPageSizeDefault,
      CINEMA_LIMITS.adminTitlesPageSizeMax,
    );
    const builder = this.titles.createQueryBuilder('title');
    const filterSql = ADMIN_CINEMA_TITLE_FILTER_SQL[query.filter ?? 'all'];
    if (filterSql) {
      builder.andWhere(filterSql);
    }
    const searchText = query.q?.trim();
    if (searchText) {
      builder.andWhere(`"title"."title" ILIKE :titleSearch`, {
        titleSearch: `%${escapeLikePattern(searchText)}%`,
      });
    }
    const [rows, total] = await builder
      .orderBy('title.updatedAt', 'DESC')
      .addOrderBy('title.id', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .getManyAndCount();
    return {
      items: rows.map(toAdminCinemaTitleRow),
      total,
      page,
      pageSize,
    };
  }

  get(titleId: string): Promise<AdminCinemaTitle> {
    return this.reader.getTitle(titleId);
  }

  async create(
    actor: CurrentUserData,
    dto: CreateCinemaTitleDto,
  ): Promise<AdminCinemaTitle> {
    const coverKey = toCoverKey(dto.coverImageUrl);
    assertCinemaUploadKey(coverKey, 'cinema-poster');
    // Nothing is stored yet, so any cover key someone else uploaded is new.
    checkImageSlot(
      actor.userId,
      coverKey,
      [],
      IMAGE_SLOT_POLICIES['shared-image'],
    );
    const slug = await this.resolveCreateSlug(dto);
    const createdTitleId = await this.withSlugConflict(() =>
      this.dataSource.transaction(async (manager) => {
        const saved = await manager.save(
          CinemaTitle,
          this.titles.create({
            kind: dto.kind as TitleKind,
            title: dto.title,
            slug,
            format: dto.format ?? null,
            description: toStoredText(dto.description),
            coverImageUrl: coverKey,
            status: TitleStatus.Draft,
            createdBy: { id: actor.userId } as User,
          }),
        );
        await writeCinemaAudit(this.modAudit, manager, {
          actorId: actor.userId,
          action: CINEMA_AUDIT_ACTIONS.titleCreated,
          subjectId: saved.id,
          detail: `slug=${slug}`,
        });
        return saved.id;
      }),
    );
    return this.reader.getTitle(createdTitleId);
  }

  async update(
    actor: CurrentUserData,
    titleId: string,
    dto: UpdateCinemaTitleDto,
  ): Promise<AdminCinemaTitle> {
    await this.withSlugConflict(() =>
      this.dataSource.transaction(async (manager) => {
        const title = await this.reader.loadTitleForUpdate(manager, titleId);
        const changedFields: UpdatableTitleField[] = [];
        // The request's own key order, so the audit lists fields as sent.
        for (const fieldName of Object.keys(dto)) {
          if (!isUpdatableTitleField(fieldName)) continue;
          const incoming = this.normalizedIncoming(dto, fieldName);
          if (incoming === undefined) continue;
          if (isSameValue(title[fieldName], incoming)) continue;
          changedFields.push(fieldName);
        }
        if (changedFields.length === 0) {
          return;
        }
        if (changedFields.includes('slug') && dto.slug !== undefined) {
          await this.assertSlugFree(dto.slug, titleId);
        }
        if (changedFields.includes('coverImageUrl')) {
          const coverKey = toCoverKey(dto.coverImageUrl);
          assertCinemaUploadKey(coverKey, 'cinema-poster');
          checkImageSlot(
            actor.userId,
            coverKey,
            [title.coverImageUrl],
            IMAGE_SLOT_POLICIES['shared-image'],
          );
        }
        for (const fieldName of changedFields) {
          this.applyField(title, dto, fieldName);
        }
        await manager.save(title);
        await writeCinemaAudit(this.modAudit, manager, {
          actorId: actor.userId,
          action: CINEMA_AUDIT_ACTIONS.titleUpdated,
          subjectId: titleId,
          detail: `fields=${changedFields.join(',')}`,
        });
      }),
    );
    return this.reader.getTitle(titleId);
  }

  /** Mints a Mux direct upload (keeps `cors_origin`); the ingest service
   *  writes the `cinema_title_upload_requested` audit row. */
  requestUpload(
    actorId: string,
    titleId: string,
  ): Promise<{ uploadId: string; uploadUrl: string }> {
    return this.cinema.requestUpload(actorId, titleId);
  }

  /** Polls Mux for the title now. Writes no audit row. */
  async refresh(titleId: string): Promise<AdminCinemaTitle> {
    await this.reconciliation.refreshTitle(titleId);
    return this.reader.getTitle(titleId);
  }

  /**
   * Any status with a playback id; a taken down title answers 409
   * `cinema_title_removed` (SEC-127). Records nothing.
   */
  preview(titleId: string): Promise<CinemaPlaybackSession> {
    return this.playback.createPreviewSession(titleId);
  }

  async publish(actorId: string, titleId: string): Promise<AdminCinemaTitle> {
    const creditIds = await this.dataSource.transaction(async (manager) => {
      const title = await this.reader.loadTitleForUpdate(manager, titleId);
      if (title.removedAt !== null) {
        throw cinemaError('cinema_title_removed');
      }
      if (title.status !== TitleStatus.Ready) {
        throw cinemaError('cinema_publish_not_ready');
      }
      if (!title.muxPlaybackId) {
        throw cinemaError('cinema_title_no_playable_asset');
      }
      if (!title.format) {
        throw cinemaError('cinema_publish_missing_format');
      }
      // An earlier publish date stays, so a re-publish keeps its place in
      // "newest" ordering.
      const isStampingPublishedAt = title.publishedAt === null;
      if (title.publishedAt === null) {
        title.publishedAt = new Date();
      }
      // The first publish stamps `first_published_at` once; unpublish, take
      // down, restore and re-publish never touch it.
      const isStampingFirstPublishedAt = title.firstPublishedAt === null;
      if (title.firstPublishedAt === null) {
        title.firstPublishedAt = title.publishedAt;
      }
      if (isStampingPublishedAt || isStampingFirstPublishedAt) {
        await manager.save(title);
      }
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.titlePublished,
        subjectId: titleId,
      });
      return claimCreditNoticesWithin(manager, { titleId });
    });
    this.emitCreditsVisible(creditIds);
    return this.reader.getTitle(titleId);
  }

  async unpublish(actorId: string, titleId: string): Promise<AdminCinemaTitle> {
    await this.dataSource.transaction(async (manager) => {
      const title = await this.reader.loadTitleForUpdate(manager, titleId);
      if (title.publishedAt === null) {
        return;
      }
      title.publishedAt = null;
      await manager.save(title);
      await writeCinemaAudit(this.modAudit, manager, {
        actorId,
        action: CINEMA_AUDIT_ACTIONS.titleUnpublished,
        subjectId: titleId,
      });
    });
    return this.reader.getTitle(titleId);
  }

  private emitCreditsVisible(creditIds: string[]): void {
    if (creditIds.length === 0) return;
    const event: CinemaCreditsVisibleEvent = { creditIds };
    this.eventEmitter.emit(CINEMA_CREDITS_VISIBLE, event);
  }

  private async resolveCreateSlug(dto: CreateCinemaTitleDto): Promise<string> {
    if (dto.slug !== undefined) {
      await this.assertSlugFree(dto.slug, null);
      return dto.slug;
    }
    return allocateCinemaSlug(cinemaSlugBase(dto.title, 'film'), (candidate) =>
      this.titles.exists({ where: { slug: candidate } }),
    );
  }

  private async assertSlugFree(
    slug: string,
    exceptTitleId: string | null,
  ): Promise<void> {
    const holder = await this.titles.findOne({
      where: { slug },
      select: { id: true },
    });
    if (holder && holder.id !== exceptTitleId) {
      throw cinemaError('cinema_slug_taken');
    }
  }

  // A slug claimed by a write that committed first surfaces as the unique
  // violation; it answers the same 409 the pre-check gives.
  private async withSlugConflict<Result>(
    write: () => Promise<Result>,
  ): Promise<Result> {
    try {
      return await write();
    } catch (error) {
      if (isUniqueViolation(error, CINEMA_TITLE_SLUG_CONSTRAINT)) {
        throw cinemaError('cinema_slug_taken');
      }
      throw error;
    }
  }

  /** The value a sent field would store, or undefined when it was not sent. */
  private normalizedIncoming(
    dto: UpdateCinemaTitleDto,
    fieldName: UpdatableTitleField,
  ): unknown {
    const value = dto[fieldName];
    if (value === undefined) return undefined;
    if (fieldName === 'description' || fieldName === 'directorStatement') {
      return toStoredText(value as string | null);
    }
    if (fieldName === 'coverImageUrl') {
      return toCoverKey(value as string | null);
    }
    return value;
  }

  private applyField(
    title: CinemaTitle,
    dto: UpdateCinemaTitleDto,
    fieldName: UpdatableTitleField,
  ): void {
    switch (fieldName) {
      case 'kind':
        if (dto.kind !== undefined) title.kind = dto.kind as TitleKind;
        return;
      case 'title':
        if (dto.title !== undefined) title.title = dto.title;
        return;
      case 'slug':
        if (dto.slug !== undefined) title.slug = dto.slug;
        return;
      case 'format':
        title.format = dto.format ?? null;
        return;
      case 'year':
        title.year = dto.year ?? null;
        return;
      case 'countries':
        if (dto.countries !== undefined) title.countries = dto.countries;
        return;
      case 'spokenLanguages':
        if (dto.spokenLanguages !== undefined) {
          title.spokenLanguages = dto.spokenLanguages;
        }
        return;
      case 'description':
        title.description = toStoredText(dto.description);
        return;
      case 'directorStatement':
        title.directorStatement = toStoredText(dto.directorStatement);
        return;
      case 'moods':
        if (dto.moods !== undefined) title.moods = dto.moods;
        return;
      case 'hasPhotosensitivityWarning':
        if (dto.hasPhotosensitivityWarning !== undefined) {
          title.hasPhotosensitivityWarning = dto.hasPhotosensitivityWarning;
        }
        return;
      case 'coverImageUrl':
        title.coverImageUrl = toCoverKey(dto.coverImageUrl);
        return;
    }
  }
}
