import type { EntityManager } from 'typeorm';
import { toImageUrl } from '../common/image-url';
import {
  isCinemaVideoFailureReason,
  type CinemaCaptionAvailability,
  type CinemaFormat,
  type CinemaSubmissionStatus,
  type CinemaSubmissionVideoStatus,
  type CinemaVideoFailureReason,
} from './cinema.constants';
import { toCinemaPersonaRef, type CinemaPersonaRef } from './cinema-response';
import type { CinemaSubmission } from './entities/cinema-submission.entity';

export interface CinemaSubmissionContentNote {
  topic: string;
  detail: string | null;
  startSeconds: number | null;
  endSeconds: number | null;
}

export interface CinemaSubmissionOpenCallRef {
  id: string;
  slug: string;
  title: string;
}

/** The state of the film file a filmmaker uploaded. It carries no Mux id and
 *  no screener link. */
export interface CinemaSubmissionVideo {
  status: CinemaSubmissionVideoStatus;
  failureReason: CinemaVideoFailureReason | null;
  durationSeconds: number | null;
  hasMovedToFilm: boolean;
}

/** What a submitter reads about their own submission. The screener URL and
 *  the notes stay off this shape on purpose. */
export interface CinemaSubmissionMine {
  id: string;
  status: CinemaSubmissionStatus;
  title: string;
  format: CinemaFormat;
  posterUrl: string | null;
  openCall: CinemaSubmissionOpenCallRef | null;
  persona: CinemaPersonaRef | null;
  createdAt: string;
  decidedAt: string | null;
  decisionNote: string | null;
  video: CinemaSubmissionVideo;
  hasScreenerLink: boolean;
}

export interface AdminCinemaSubmissionRow {
  id: string;
  status: CinemaSubmissionStatus;
  title: string;
  directorName: string;
  format: CinemaFormat;
  submitter: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  };
  openCall: CinemaSubmissionOpenCallRef | null;
  createdAt: string;
  decidedAt: string | null;
  video: CinemaSubmissionVideo;
  hasScreenerLink: boolean;
}

export interface AdminCinemaSubmission extends AdminCinemaSubmissionRow {
  persona: CinemaPersonaRef | null;
  originalTitle: string | null;
  year: number | null;
  runtimeMinutes: number;
  country: string | null;
  language: string | null;
  synopsis: string;
  statement: string | null;
  contentNotes: CinemaSubmissionContentNote[];
  captionAvailability: CinemaCaptionAvailability;
  captionLanguages: string[];
  posterUrl: string | null;
  screenerUrl: string | null;
  notes: string | null;
  rightsConfirmedAt: string;
  termsVersion: string;
  decidedBy: { id: string; displayName: string } | null;
  decisionNote: string | null;
  createdTitle: { id: string; slug: string; title: string } | null;
}

/** The joined facts a submission mapper needs beyond the submission row. */
export interface SubmissionJoinRow {
  open_call_id: string | null;
  open_call_slug: string | null;
  open_call_title: string | null;
  persona: CinemaPersonaRef | null;
  submitter: {
    id: string;
    slug: string;
    displayName: string;
    avatarUrl: string | null;
  };
  decided_by_name: string | null;
  created_title_slug: string | null;
  created_title_title: string | null;
}

/**
 * `$1` is an array of submission ids. One row per submission: the open call,
 * the persona (flat `persona_*` columns, null when there is none or it holds
 * no handle), the submitter's profile (a missing profile reads as "Member"),
 * the deciding staff member's name and the draft title the acceptance made.
 * Turn each result row into a `SubmissionJoinRow` with `toSubmissionJoinRow`.
 */
export const SUBMISSION_JOIN_SQL = `SELECT "submission"."id" AS "submission_id",
       "open_call"."id" AS "open_call_id",
       "open_call"."slug" AS "open_call_slug",
       "open_call"."title" AS "open_call_title",
       "persona"."id" AS "persona_id",
       "persona"."handle" AS "persona_handle",
       "persona"."display_name" AS "persona_display_name",
       "persona"."kind"::text AS "persona_kind",
       "persona"."avatar_url" AS "persona_avatar_url",
       "submission"."submitter_user_id" AS "submitter_id",
       COALESCE("submitter"."slug", '') AS "submitter_slug",
       COALESCE(NULLIF(btrim(concat_ws(' ', "submitter"."first_name", "submitter"."last_name")), ''), 'Member') AS "submitter_display_name",
       "submitter"."avatar_url" AS "submitter_avatar_url",
       CASE WHEN "submission"."decided_by_id" IS NULL THEN NULL
            ELSE COALESCE(NULLIF(btrim(concat_ws(' ', "decider"."first_name", "decider"."last_name")), ''), 'Member')
       END AS "decided_by_name",
       "created_title"."slug" AS "created_title_slug",
       "created_title"."title" AS "created_title_title"
  FROM "cinema_submissions" "submission"
  LEFT JOIN "cinema_open_calls" "open_call" ON "open_call"."id" = "submission"."open_call_id"
  LEFT JOIN "subprofiles" "persona" ON "persona"."id" = "submission"."persona_id"
  LEFT JOIN "profiles" "submitter" ON "submitter"."user_id" = "submission"."submitter_user_id"
  LEFT JOIN "profiles" "decider" ON "decider"."user_id" = "submission"."decided_by_id"
  LEFT JOIN "cinema_titles" "created_title" ON "created_title"."id" = "submission"."created_title_id"
 WHERE "submission"."id" = ANY($1::uuid[])`;

/** One row of `SUBMISSION_JOIN_SQL` as the driver returns it. */
export interface SubmissionJoinSqlRow {
  submission_id: string;
  open_call_id: string | null;
  open_call_slug: string | null;
  open_call_title: string | null;
  persona_id: string | null;
  persona_handle: string | null;
  persona_display_name: string | null;
  persona_kind: string | null;
  persona_avatar_url: string | null;
  submitter_id: string;
  submitter_slug: string;
  submitter_display_name: string;
  submitter_avatar_url: string | null;
  decided_by_name: string | null;
  created_title_slug: string | null;
  created_title_title: string | null;
}

export function toSubmissionJoinRow(
  row: SubmissionJoinSqlRow,
): SubmissionJoinRow {
  const hasPersona =
    row.persona_id !== null &&
    row.persona_handle !== null &&
    row.persona_display_name !== null &&
    row.persona_kind !== null;
  return {
    open_call_id: row.open_call_id,
    open_call_slug: row.open_call_slug,
    open_call_title: row.open_call_title,
    persona: hasPersona
      ? toCinemaPersonaRef({
          id: row.persona_id as string,
          handle: row.persona_handle,
          display_name: row.persona_display_name as string,
          kind: row.persona_kind as string,
          avatar_url: row.persona_avatar_url,
        })
      : null,
    submitter: {
      id: row.submitter_id,
      slug: row.submitter_slug,
      displayName: row.submitter_display_name,
      avatarUrl: toImageUrl(row.submitter_avatar_url),
    },
    decided_by_name: row.decided_by_name,
    created_title_slug: row.created_title_slug,
    created_title_title: row.created_title_title,
  };
}

/** Runs `SUBMISSION_JOIN_SQL` for a batch of submissions and keys the mapped
 *  rows by submission id. */
export async function loadSubmissionJoins(
  runner: { query: EntityManager['query'] },
  submissionIds: string[],
): Promise<Map<string, SubmissionJoinRow>> {
  const joins = new Map<string, SubmissionJoinRow>();
  if (submissionIds.length === 0) {
    return joins;
  }
  const rows = await runner.query<SubmissionJoinSqlRow[]>(SUBMISSION_JOIN_SQL, [
    submissionIds,
  ]);
  for (const row of rows) {
    joins.set(row.submission_id, toSubmissionJoinRow(row));
  }
  return joins;
}

function toOpenCallRef(
  join: SubmissionJoinRow,
): CinemaSubmissionOpenCallRef | null {
  if (join.open_call_id === null) {
    return null;
  }
  return {
    id: join.open_call_id,
    slug: join.open_call_slug ?? '',
    title: join.open_call_title ?? '',
  };
}

function toIso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

export function toCinemaSubmissionVideo(
  submission: CinemaSubmission,
): CinemaSubmissionVideo {
  const isFailed = submission.videoStatus === 'failed';
  const isReady = submission.videoStatus === 'ready';
  return {
    status: submission.videoStatus,
    failureReason:
      isFailed && isCinemaVideoFailureReason(submission.videoFailureReason)
        ? submission.videoFailureReason
        : null,
    durationSeconds: isReady ? submission.videoDurationSeconds : null,
    hasMovedToFilm:
      isReady &&
      submission.muxAssetId === null &&
      submission.createdTitleId !== null,
  };
}

export function toCinemaSubmissionMine(
  submission: CinemaSubmission,
  join: SubmissionJoinRow,
): CinemaSubmissionMine {
  return {
    id: submission.id,
    status: submission.status,
    title: submission.title,
    format: submission.format,
    posterUrl: toImageUrl(submission.posterKey),
    openCall: toOpenCallRef(join),
    persona: join.persona,
    createdAt: submission.createdAt.toISOString(),
    decidedAt: toIso(submission.decidedAt),
    decisionNote: submission.decisionNote,
    video: toCinemaSubmissionVideo(submission),
    hasScreenerLink: submission.screenerUrl !== null,
  };
}

export function toAdminCinemaSubmissionRow(
  submission: CinemaSubmission,
  join: SubmissionJoinRow,
): AdminCinemaSubmissionRow {
  return {
    id: submission.id,
    status: submission.status,
    title: submission.title,
    directorName: submission.directorName,
    format: submission.format,
    submitter: join.submitter,
    openCall: toOpenCallRef(join),
    createdAt: submission.createdAt.toISOString(),
    decidedAt: toIso(submission.decidedAt),
    video: toCinemaSubmissionVideo(submission),
    hasScreenerLink: submission.screenerUrl !== null,
  };
}

export function toAdminCinemaSubmission(
  submission: CinemaSubmission,
  join: SubmissionJoinRow,
): AdminCinemaSubmission {
  return {
    ...toAdminCinemaSubmissionRow(submission, join),
    persona: join.persona,
    originalTitle: submission.originalTitle,
    year: submission.year,
    runtimeMinutes: submission.runtimeMinutes,
    country: submission.country,
    language: submission.language,
    synopsis: submission.synopsis,
    statement: submission.statement,
    contentNotes: submission.contentNotes.map((note) => ({
      topic: note.topic,
      detail: note.detail,
      startSeconds: note.startSeconds,
      endSeconds: note.endSeconds,
    })),
    captionAvailability: submission.captionAvailability,
    captionLanguages: submission.captionLanguages,
    posterUrl: toImageUrl(submission.posterKey),
    screenerUrl: submission.screenerUrl,
    notes: submission.notes,
    rightsConfirmedAt: submission.rightsConfirmedAt.toISOString(),
    termsVersion: submission.termsVersion,
    decidedBy: submission.decidedById
      ? {
          id: submission.decidedById,
          displayName: join.decided_by_name ?? 'Member',
        }
      : null,
    decisionNote: submission.decisionNote,
    createdTitle:
      submission.createdTitleId && join.created_title_slug !== null
        ? {
            id: submission.createdTitleId,
            slug: join.created_title_slug,
            title: join.created_title_title ?? '',
          }
        : null,
  };
}
