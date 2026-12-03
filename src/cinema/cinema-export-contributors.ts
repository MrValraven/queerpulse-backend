import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
  isoOrNull,
} from '../account/data-export-contributor';
import { WatchProgress } from './entities/watch-progress.entity';

interface CinemaAccessRequestExportRow {
  created_at: Date;
}

/**
 * `profile` -> `cinemaAccessRequest`: the member's waiting request for Cinema
 * access, if one is open. Granting deletes the request, so a member who
 * already holds access exports an empty list. Raw SQL through the
 * `DataSource`, so the request entity needs no `forFeature` registration.
 */
@ExportContributor({ covers: ['cinema_access_requests'] })
export class CinemaAccessRequestExportContributor implements DataExportContribution {
  readonly category = 'profile';
  readonly archiveKey = 'cinemaAccessRequest';

  constructor(private readonly dataSource: DataSource) {}

  async buildContribution(userId: string): Promise<unknown> {
    const requests: CinemaAccessRequestExportRow[] =
      await this.dataSource.query(
        `SELECT "request"."created_at" AS "created_at"
           FROM "cinema_access_requests" "request"
          WHERE "request"."user_id" = $1`,
        [userId],
      );
    return requests.map((request) => ({
      requestedAt: request.created_at.toISOString(),
    }));
  }
}

interface CinemaContentNoteExport {
  topic: string;
  detail: string | null;
  startSeconds: number | null;
  endSeconds: number | null;
}

interface CinemaSubmissionExportRow {
  id: string;
  title: string;
  original_title: string | null;
  director_name: string;
  year: number | null;
  runtime_minutes: number;
  country: string | null;
  language: string | null;
  format: string;
  synopsis: string;
  statement: string | null;
  content_notes: CinemaContentNoteExport[] | null;
  caption_availability: string;
  caption_languages: string[] | null;
  poster_key: string | null;
  screener_url: string | null;
  notes: string | null;
  rights_confirmed_at: Date;
  terms_version: string;
  status: string;
  decision_note: string | null;
  decided_at: Date | null;
  open_call_title: string | null;
  persona_name: string | null;
  created_title_slug: string | null;
  created_at: Date;
}

/**
 * `activityLog` -> `cinemaSubmissions`: every film the member submitted to
 * Cinema, oldest first, with everything they wrote (their own screener URL and
 * notes included), the rights confirmation they gave, and where the
 * submission stands: status, the staff decision note and date, the open call
 * it answered, the persona it was submitted as and, once accepted, the slug of
 * the draft title it became. The staff member who decided is not named. Raw
 * SQL through the `DataSource`.
 */
@ExportContributor({ covers: ['cinema_submissions'] })
export class CinemaSubmissionsExportContributor implements DataExportContribution {
  readonly category = 'activityLog';
  readonly archiveKey = 'cinemaSubmissions';

  constructor(private readonly dataSource: DataSource) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows: CinemaSubmissionExportRow[] = await this.dataSource.query(
      `SELECT "submission"."id" AS "id",
              "submission"."title" AS "title",
              "submission"."original_title" AS "original_title",
              "submission"."director_name" AS "director_name",
              "submission"."year" AS "year",
              "submission"."runtime_minutes" AS "runtime_minutes",
              "submission"."country" AS "country",
              "submission"."language" AS "language",
              "submission"."format" AS "format",
              "submission"."synopsis" AS "synopsis",
              "submission"."statement" AS "statement",
              "submission"."content_notes" AS "content_notes",
              "submission"."caption_availability" AS "caption_availability",
              "submission"."caption_languages" AS "caption_languages",
              "submission"."poster_key" AS "poster_key",
              "submission"."screener_url" AS "screener_url",
              "submission"."notes" AS "notes",
              "submission"."rights_confirmed_at" AS "rights_confirmed_at",
              "submission"."terms_version" AS "terms_version",
              "submission"."status" AS "status",
              "submission"."decision_note" AS "decision_note",
              "submission"."decided_at" AS "decided_at",
              "open_call"."title" AS "open_call_title",
              "persona"."display_name" AS "persona_name",
              "created_title"."slug" AS "created_title_slug",
              "submission"."created_at" AS "created_at"
         FROM "cinema_submissions" "submission"
         LEFT JOIN "cinema_open_calls" "open_call"
                ON "open_call"."id" = "submission"."open_call_id"
         LEFT JOIN "subprofiles" "persona"
                ON "persona"."id" = "submission"."persona_id"
         LEFT JOIN "cinema_titles" "created_title"
                ON "created_title"."id" = "submission"."created_title_id"
        WHERE "submission"."submitter_user_id" = $1
        ORDER BY "submission"."created_at" ASC, "submission"."id" ASC`,
      [userId],
    );
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      originalTitle: row.original_title,
      directorName: row.director_name,
      year: row.year,
      runtimeMinutes: row.runtime_minutes,
      country: row.country,
      language: row.language,
      format: row.format,
      synopsis: row.synopsis,
      statement: row.statement,
      contentNotes: row.content_notes ?? [],
      captionAvailability: row.caption_availability,
      captionLanguages: row.caption_languages ?? [],
      posterKey: row.poster_key,
      screenerUrl: row.screener_url,
      notes: row.notes,
      rightsConfirmedAt: row.rights_confirmed_at.toISOString(),
      termsVersion: row.terms_version,
      status: row.status,
      decisionNote: row.decision_note,
      decidedAt: row.decided_at ? row.decided_at.toISOString() : null,
      openCallTitle: row.open_call_title,
      personaName: row.persona_name,
      createdTitleSlug: row.created_title_slug,
      submittedAt: row.created_at.toISOString(),
    }));
  }
}

interface CinemaCreditExportRow {
  credit_id: string;
  film_title: string;
  role: string;
  display_name: string;
  persona_name: string;
  identity_tags: string[] | null;
  created_at: Date;
}

/**
 * `subprofiles` -> `cinemaCredits`: every Cinema credit on a persona the
 * member runs (read through `subprofile_members`), with the film title, the
 * role, the name printed on the credit, the persona's name and the identity
 * tags the persona's owners declared. Identity tags are sensitive and exist
 * only in an owner's own export: no other surface carries them next to a
 * person, and this contributor reads only credits on the caller's own
 * personas. A credit on a film that is taken down or unpublished still
 * appears, because the credit is the member's own record. Raw SQL through the
 * `DataSource`.
 */
@ExportContributor({ covers: ['cinema_title_credits'] })
export class CinemaCreditsExportContributor implements DataExportContribution {
  readonly category = 'subprofiles';
  readonly archiveKey = 'cinemaCredits';

  constructor(private readonly dataSource: DataSource) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows: CinemaCreditExportRow[] = await this.dataSource.query(
      `SELECT "credit"."id" AS "credit_id",
              "title"."title" AS "film_title",
              "credit"."role" AS "role",
              "credit"."display_name" AS "display_name",
              "persona"."display_name" AS "persona_name",
              "credit"."identity_tags" AS "identity_tags",
              "credit"."created_at" AS "created_at"
         FROM "cinema_title_credits" "credit"
        INNER JOIN "cinema_titles" "title" ON "title"."id" = "credit"."title_id"
        INNER JOIN "subprofiles" "persona" ON "persona"."id" = "credit"."persona_id"
        INNER JOIN "subprofile_members" "member"
                ON "member"."subprofile_id" = "persona"."id"
               AND "member"."user_id" = $1
        ORDER BY "credit"."created_at" ASC, "credit"."id" ASC`,
      [userId],
    );
    return rows.map((row) => ({
      filmTitle: row.film_title,
      role: row.role,
      displayName: row.display_name,
      personaName: row.persona_name,
      identityTags: row.identity_tags ?? [],
      creditedAt: row.created_at.toISOString(),
    }));
  }
}

/**
 * `activityLog` -> `watchHistory`: how far the member got into each cinema
 * title, and when a watch counted as a view.
 */
@ExportContributor({ covers: [WatchProgress] })
export class WatchHistoryExportContributor implements DataExportContribution {
  readonly category = 'activityLog';
  readonly archiveKey = 'watchHistory';

  constructor(
    @InjectRepository(WatchProgress)
    private readonly watchProgress: Repository<WatchProgress>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    // The table keeps one row per title and no creation time, so the rows
    // are ordered by when the member last watched.
    const rows = await this.watchProgress.find({
      where: { userId },
      order: { updatedAt: 'ASC' },
    });
    return rows.map((progress) => ({
      id: progress.id,
      titleId: progress.titleId,
      positionSeconds: progress.positionSeconds,
      viewCountedAt: isoOrNull(progress.viewCountedAt),
      updatedAt: progress.updatedAt.toISOString(),
    }));
  }
}
