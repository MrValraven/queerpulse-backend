import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { toImageUrl } from '../common/image-url';
import { ModAuditService } from '../moderation/mod-audit.service';
import {
  CinemaCaptionTrackStatus,
  CinemaCreditRole,
  CinemaFormat,
  CinemaIdentityTag,
  CinemaMood,
  CinemaTakedownReason,
  CinemaTitleKind,
  CinemaTitleStatus,
  cinemaError,
} from './cinema.constants';
import {
  CINEMA_PERSONA_COLUMNS_SQL,
  toCinemaContentNote,
  toCinemaPersonaRef,
  type CinemaContentNote,
  type CinemaPersonaRef,
  type CinemaPersonaRow,
} from './cinema-response';
import { linkableCinemaPersonaSql } from './cinema-visibility';
import { CinemaCaptionTrack } from './entities/cinema-caption-track.entity';
import { CinemaContentNote as CinemaContentNoteEntity } from './entities/cinema-content-note.entity';
import { CinemaTitle } from './entities/cinema-title.entity';

export interface AdminCinemaTitleRow {
  id: string;
  slug: string;
  kind: CinemaTitleKind;
  title: string;
  format: CinemaFormat | null;
  status: CinemaTitleStatus;
  coverImageUrl: string | null;
  durationSeconds: number | null;
  publishedAt: string | null;
  removedAt: string | null;
  viewCount: number;
  updatedAt: string;
}

export interface AdminCinemaCredit {
  id: string;
  role: CinemaCreditRole;
  displayName: string;
  persona: CinemaPersonaRef | null;
  /** The linked persona passes the listenable rule today. */
  isPersonaLinkable: boolean;
  position: number;
  /** Read-only in the film editor; only the persona's owners write it. */
  identityTags: CinemaIdentityTag[];
}

export interface AdminCinemaCaptionTrack {
  id: string;
  language: string;
  label: string;
  isClosedCaptions: boolean;
  status: CinemaCaptionTrackStatus;
  errorMessage: string | null;
  updatedAt: string;
}

export interface AdminCinemaTitle extends AdminCinemaTitleRow {
  description: string | null;
  directorStatement: string | null;
  year: number | null;
  countries: string[];
  spokenLanguages: string[];
  moods: CinemaMood[];
  hasPhotosensitivityWarning: boolean;
  errorMessage: string | null;
  hasPendingReplacement: boolean;
  removedReasonCode: CinemaTakedownReason | null;
  removedNote: string | null;
  removedBy: { id: string; displayName: string } | null;
  credits: AdminCinemaCredit[];
  contentNotes: CinemaContentNote[];
  captionTracks: AdminCinemaCaptionTrack[];
  sourceSubmissionId: string | null;
  createdAt: string;
}

export function toAdminCinemaTitleRow(title: CinemaTitle): AdminCinemaTitleRow {
  return {
    id: title.id,
    slug: title.slug,
    kind: title.kind,
    title: title.title,
    format: title.format,
    status: title.status,
    coverImageUrl: toImageUrl(title.coverImageUrl),
    durationSeconds: title.durationSeconds,
    publishedAt: title.publishedAt ? title.publishedAt.toISOString() : null,
    removedAt: title.removedAt ? title.removedAt.toISOString() : null,
    viewCount: title.viewCount,
    updatedAt: title.updatedAt.toISOString(),
  };
}

/** `$1` is a title id. Every credit in position order with its persona row
 *  (credit columns carry a `credit_` prefix so they cannot collide with the
 *  persona columns) and whether that persona is linkable today. */
export const ADMIN_TITLE_CREDITS_SQL = `SELECT "credit"."id" AS "credit_id",
       "credit"."role" AS "credit_role",
       "credit"."display_name" AS "credit_display_name",
       "credit"."position" AS "credit_position",
       "credit"."identity_tags" AS "credit_identity_tags",
       ${CINEMA_PERSONA_COLUMNS_SQL},
       CASE WHEN "persona"."id" IS NOT NULL AND ${linkableCinemaPersonaSql('persona')} THEN true ELSE false END AS "is_persona_linkable"
  FROM "cinema_title_credits" "credit"
  LEFT JOIN "subprofiles" "persona" ON "persona"."id" = "credit"."persona_id"
 WHERE "credit"."title_id" = $1
 ORDER BY "credit"."position" ASC`;

interface AdminCreditRow extends Omit<CinemaPersonaRow, 'id'> {
  id: string | null;
  credit_id: string;
  credit_role: CinemaCreditRole;
  credit_display_name: string;
  credit_position: number;
  credit_identity_tags: CinemaIdentityTag[];
  is_persona_linkable: boolean;
}

function toAdminCinemaCredit(row: AdminCreditRow): AdminCinemaCredit {
  return {
    id: row.credit_id,
    role: row.credit_role,
    displayName: row.credit_display_name,
    persona:
      row.id === null
        ? null
        : toCinemaPersonaRef({
            id: row.id,
            handle: row.handle,
            display_name: row.display_name,
            kind: row.kind,
            avatar_url: row.avatar_url,
          }),
    isPersonaLinkable: row.is_persona_linkable,
    position: row.credit_position,
    identityTags: row.credit_identity_tags,
  };
}

function toAdminCinemaCaptionTrack(
  track: CinemaCaptionTrack,
): AdminCinemaCaptionTrack {
  return {
    id: track.id,
    language: track.language,
    label: track.label,
    isClosedCaptions: track.isClosedCaptions,
    status: track.status,
    errorMessage: track.errorMessage,
    updatedAt: track.updatedAt.toISOString(),
  };
}

/**
 * Reads one title in the full shape the film editor needs, and takes the row
 * lock the admin writes hold while they change it. Every admin title write
 * ends by answering `getTitle`, so the editor always shows what is stored.
 */
@Injectable()
export class AdminCinemaTitleReader {
  constructor(
    private readonly dataSource: DataSource,
    private readonly modAudit: ModAuditService,
  ) {}

  async getTitle(
    titleId: string,
    manager?: EntityManager,
  ): Promise<AdminCinemaTitle> {
    const runner = manager ?? this.dataSource.manager;
    const title = await runner.findOne(CinemaTitle, {
      where: { id: titleId },
    });
    if (!title) {
      throw cinemaError('cinema_title_not_found');
    }
    const creditRows = await runner.query<AdminCreditRow[]>(
      ADMIN_TITLE_CREDITS_SQL,
      [titleId],
    );
    const contentNotes = await runner.find(CinemaContentNoteEntity, {
      where: { titleId },
      order: { position: 'ASC' },
    });
    const captionTracks = await runner.find(CinemaCaptionTrack, {
      where: { titleId },
      order: { language: 'ASC', label: 'ASC' },
    });
    const removedBy = title.removedById
      ? {
          id: title.removedById,
          displayName: await this.modAudit.nameForUserId(title.removedById),
        }
      : null;
    return {
      ...toAdminCinemaTitleRow(title),
      description: title.description,
      directorStatement: title.directorStatement,
      year: title.year,
      countries: title.countries,
      spokenLanguages: title.spokenLanguages,
      moods: title.moods,
      hasPhotosensitivityWarning: title.hasPhotosensitivityWarning,
      errorMessage: title.errorMessage,
      hasPendingReplacement:
        title.pendingMuxUploadId !== null || title.pendingMuxAssetId !== null,
      removedReasonCode: title.removedReasonCode,
      removedNote: title.removedNote,
      removedBy,
      credits: creditRows.map(toAdminCinemaCredit),
      contentNotes: contentNotes.map(toCinemaContentNote),
      captionTracks: captionTracks.map(toAdminCinemaCaptionTrack),
      sourceSubmissionId: title.sourceSubmissionId,
      createdAt: title.createdAt.toISOString(),
    };
  }

  /** The title row under `FOR UPDATE`, for a write that must not race another
   *  staff write, an ingest webhook or a member withdrawal. */
  async loadTitleForUpdate(
    manager: EntityManager,
    titleId: string,
  ): Promise<CinemaTitle> {
    const title = await manager.findOne(CinemaTitle, {
      where: { id: titleId },
      lock: { mode: 'pessimistic_write' },
    });
    if (!title) {
      throw cinemaError('cinema_title_not_found');
    }
    return title;
  }
}
