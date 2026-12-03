import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';

export const CINEMA_TITLE_KINDS = ['film', 'short'] as const;
export const CINEMA_TITLE_STATUSES = [
  'draft',
  'awaiting_upload',
  'processing',
  'ready',
  'failed',
] as const;
export const CINEMA_FORMATS = [
  'narrative',
  'documentary',
  'experimental',
  'animation',
  'essay',
  'hybrid',
] as const;
export const CINEMA_CREDIT_ROLES = [
  'director',
  'co_director',
  'writer',
  'producer',
  'cinematographer',
  'editor',
  'composer',
  'cast',
  'other',
] as const;
// Self-declared by a credited persona's owners; the slugs the submit form already stores.
export const CINEMA_IDENTITY_TAGS = [
  'lesbian',
  'gay',
  'bi',
  'trans-woman',
  'trans-man',
  'non-binary',
  'queer',
  'intersex',
  'asexual',
] as const;
// Browse "made by" grouping, one backend constant mirrored by the frontend.
export const CINEMA_MADE_BY_GROUPS = {
  trans: ['trans-woman', 'trans-man'],
  lesbian: ['lesbian'],
  gay: ['gay'],
  bi: ['bi'],
  'non-binary': ['non-binary'],
  queer: ['queer'],
  intersex: ['intersex'],
  asexual: ['asexual'],
} as const;
// `members`: a credit linked to a listenable persona.
export const CINEMA_MADE_BY_VALUES = [
  ...(Object.keys(CINEMA_MADE_BY_GROUPS) as CinemaMadeByGroup[]),
  'members',
] as const;
// cinemaBrowse.data.ts MOOD_OPTIONS, lowercased.
export const CINEMA_MOODS = [
  'slow',
  'tender',
  'political',
  'funny',
  'healing',
  'joyful',
] as const;
export const CINEMA_TAKEDOWN_REASONS = [
  'report_upheld',
  'rights_claim',
  'filmmaker_withdrawn',
  'staff_decision',
] as const;
export const CINEMA_SUBMISSION_STATUSES = [
  'received',
  'in_review',
  'accepted',
  'declined',
  'withdrawn',
] as const;
/** Where a submission's own film file stands (follow-ups). */
export const CINEMA_SUBMISSION_VIDEO_STATUSES = [
  'none',
  'awaiting_upload',
  'processing',
  'ready',
  'failed',
] as const;
/** How a submitted film reaches us: an uploaded file or a screener link. */
export const CINEMA_FILM_DELIVERIES = ['upload', 'link'] as const;
/** Stored in `video_failure_reason`; each is also a Cinema error code the
 *  frontend maps to copy, and none is ever thrown. */
export const CINEMA_VIDEO_FAILURE_REASONS = [
  'cinema_video_too_long',
  'cinema_video_upload_expired',
  'cinema_video_upload_failed',
  'cinema_video_processing_failed',
  'cinema_video_no_picture',
] as const;
export const CINEMA_LANDING_JOIN_SOURCE = 'cinema_landing';
export const CINEMA_SUBMISSION_OPEN_STATUSES = [
  'received',
  'in_review',
] as const;
export const CINEMA_CAPTION_AVAILABILITY = ['have', 'help', 'none'] as const; // submit step 2, for staff
export const CINEMA_OPEN_CALL_TYPES = [
  'commission',
  'residency',
  'mentorship',
  'programme',
] as const;
export const CINEMA_PUBLISH_STATUSES = ['draft', 'published'] as const; // collections, open calls
export const CINEMA_CURATOR_ROLES = ['lead', 'co_curator'] as const;
export const CINEMA_CAPTION_TRACK_STATUSES = [
  'pending',
  'ready',
  'errored',
] as const;
export const CINEMA_BROWSE_SORTS = [
  'curated',
  'newest',
  'oldest',
  'az',
] as const;
export const CINEMA_ADMIN_TITLE_FILTERS = [
  'all',
  'draft',
  'processing',
  'ready',
  'failed',
  'published',
  'removed',
] as const;
export const CINEMA_TERMS_VERSION_CURRENT = 'cinema-screening-2026-11';
export const CINEMA_FILMMAKER_PERSONA_KIND = 'filmmaker';
export const CINEMA_CURATOR_PERSONA_KIND = 'curator';
/** Persona kinds a member can credit on a film they submit: the people who
 *  make films and videos. Mirrored in the frontend's cinema.types.ts. */
export const CINEMA_SUBMISSION_PERSONA_KINDS: readonly string[] = [
  'filmmaker',
  'videomaker',
  'video_creator',
  'short_form_creator',
  'screenwriter',
  'animator',
];
export const CINEMA_HUB_TIMEZONE = 'Europe/Lisbon';

export type CinemaTitleKind = (typeof CINEMA_TITLE_KINDS)[number];
export type CinemaTitleStatus = (typeof CINEMA_TITLE_STATUSES)[number];
export type CinemaFormat = (typeof CINEMA_FORMATS)[number];
export type CinemaCreditRole = (typeof CINEMA_CREDIT_ROLES)[number];
export type CinemaIdentityTag = (typeof CINEMA_IDENTITY_TAGS)[number];
export type CinemaMadeByGroup = keyof typeof CINEMA_MADE_BY_GROUPS;
export type CinemaMadeBy = (typeof CINEMA_MADE_BY_VALUES)[number];
export type CinemaMood = (typeof CINEMA_MOODS)[number];
export type CinemaTakedownReason = (typeof CINEMA_TAKEDOWN_REASONS)[number];
export type CinemaSubmissionStatus =
  (typeof CINEMA_SUBMISSION_STATUSES)[number];
export type CinemaSubmissionVideoStatus =
  (typeof CINEMA_SUBMISSION_VIDEO_STATUSES)[number];
export type CinemaFilmDelivery = (typeof CINEMA_FILM_DELIVERIES)[number];
export type CinemaVideoFailureReason =
  (typeof CINEMA_VIDEO_FAILURE_REASONS)[number];
export type CinemaCaptionAvailability =
  (typeof CINEMA_CAPTION_AVAILABILITY)[number];
export type CinemaOpenCallType = (typeof CINEMA_OPEN_CALL_TYPES)[number];
export type CinemaPublishStatus = (typeof CINEMA_PUBLISH_STATUSES)[number];
export type CinemaCuratorRole = (typeof CINEMA_CURATOR_ROLES)[number];
export type CinemaCaptionTrackStatus =
  (typeof CINEMA_CAPTION_TRACK_STATUSES)[number];
export type CinemaBrowseSort = (typeof CINEMA_BROWSE_SORTS)[number];
export type CinemaAdminTitleFilter =
  (typeof CINEMA_ADMIN_TITLE_FILTERS)[number];

export const CINEMA_LIMITS = {
  titleMaxLength: 200,
  descriptionMaxLength: 5000,
  directorStatementMaxLength: 5000,
  yearMin: 1888,
  countriesMax: 10,
  spokenLanguagesMax: 10,
  moodsMax: 3,
  creditsMax: 50,
  creditDisplayNameMaxLength: 120,
  contentNotesMax: 20,
  contentNoteTopicMaxLength: 80,
  contentNoteDetailMaxLength: 500,
  captionTracksMax: 20,
  captionLabelMaxLength: 60,
  collectionTitleMaxLength: 120,
  collectionTaglineMaxLength: 200,
  collectionEssayMaxLength: 20000,
  collectionEntriesMax: 100,
  whyNoteMaxLength: 1000,
  collectionCuratorsMax: 4,
  programmePicksMin: 1,
  programmePicksMax: 8,
  programmeNoteMaxLength: 1000,
  programmePastWeeks: 12,
  openCallTitleMaxLength: 120,
  openCallBriefMaxLength: 10000,
  openCallDetailsMax: 20,
  openCallDetailLabelMaxLength: 60,
  openCallDetailValueMaxLength: 500,
  submissionTitleMaxLength: 200,
  originalTitleMaxLength: 200,
  directorNameMaxLength: 120,
  runtimeMinutesMax: 600,
  synopsisMaxLength: 2000,
  statementMaxLength: 5000,
  notesMaxLength: 2000,
  screenerUrlMaxLength: 2000,
  submissionContentNotesMax: 20,
  submissionCaptionLanguagesMax: 10,
  openSubmissionsPerMember: 5,
  decisionNoteMaxLength: 2000,
  takedownNoteMaxLength: 500,
  searchQueryMaxLength: 80,
  slugMaxLength: 80,
  browsePageSizeDefault: 24,
  browsePageSizeMax: 48,
  adminTitlesPageSizeDefault: 24,
  adminTitlesPageSizeMax: 48,
  adminSubmissionsPageSize: 20,
  accessRequestsPageSize: 30,
  accessRequestCursorMaxLength: 200,
  personaSearchMax: 20,
  relatedMax: 8,
  homeRailSize: 12,
  homeOpenCallsMax: 6,
  continueWatchingMax: 12,
  madeHereShelfSize: 12,
  madeHereMakersMax: 12,
  curatorPicksMax: 20,
  progressGraceSeconds: 5,
  finishedFraction: 0.97,
  captionUrlTtlSeconds: 3600,
  captionSweepAfterMs: 30 * 60 * 1000,
  captionGiveUpAfterMs: 24 * 60 * 60 * 1000,
  submissionVideoMaxBytes: 21474836480,
  submissionVideoMaxDurationSeconds: 14400,
  submissionVideoUploadTimeoutSeconds: 86400,
  submissionVideoUploadExpiryMs: 86400000,
  submissionVideoStuckAfterMs: 900000,
  feedNewFilmsMax: 6,
  personaFilmsMax: 200,
} as const;
export const CINEMA_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const CINEMA_COUNTRY_PATTERN = /^[A-Z]{2}$/;
export const CINEMA_LANGUAGE_PATTERN = /^[a-z]{2}$/;
export const CINEMA_CAPTION_LANGUAGE_PATTERN = /^[a-z]{2}(-[A-Z]{2})?$/;
export const CINEMA_CAPTION_PENDING_GIVE_UP_MESSAGE =
  'Mux never reported this caption track as ready';

/** The credit roles that make someone a director of a film. */
export const CINEMA_DIRECTOR_ROLES: readonly CinemaCreditRole[] = [
  'director',
  'co_director',
];

export const CINEMA_ERRORS = {
  cinema_access_required: {
    status: HttpStatus.FORBIDDEN,
    message:
      'Cinema access is required. Ask our team for access from the Cinema page.',
  },
  cinema_access_request_exists: {
    status: HttpStatus.CONFLICT,
    message:
      'You already asked for Cinema access, and your request is waiting for our team.',
  },
  cinema_access_already_granted: {
    status: HttpStatus.CONFLICT,
    message: 'You already have Cinema access.',
  },
  cinema_access_request_not_found: {
    status: HttpStatus.NOT_FOUND,
    message:
      'This access request is gone: the member cancelled it or our team already answered it.',
  },
  cinema_member_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'There is no member with this id.',
  },
  cinema_title_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'This film is unavailable or does not exist.',
  },
  cinema_title_no_playable_asset: {
    status: HttpStatus.CONFLICT,
    message: 'This film has no playable video yet.',
  },
  cinema_progress_beyond_duration: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message: 'The position is past the end of this film.',
  },
  cinema_mux_unavailable: {
    status: HttpStatus.BAD_GATEWAY,
    message: 'Our video provider did not answer. Try again in a few minutes.',
  },
  cinema_storage_unavailable: {
    status: HttpStatus.SERVICE_UNAVAILABLE,
    message:
      'Our file storage did not answer while checking the file. Try again in a few minutes.',
  },
  cinema_upload_already_processing: {
    status: HttpStatus.CONFLICT,
    message:
      'A video for this film is still processing. Wait until it finishes before uploading another.',
  },
  cinema_publish_not_ready: {
    status: HttpStatus.CONFLICT,
    message:
      'This film can be published once its video has finished processing.',
  },
  cinema_publish_missing_format: {
    status: HttpStatus.CONFLICT,
    message: 'Choose a format for this film before publishing it.',
  },
  cinema_title_removed: {
    status: HttpStatus.CONFLICT,
    message: 'This film is taken down. Restore it before publishing it.',
  },
  cinema_title_already_removed: {
    status: HttpStatus.CONFLICT,
    message: 'This film is already taken down.',
  },
  cinema_title_not_removed: {
    status: HttpStatus.CONFLICT,
    message: 'This film is live, so there is nothing to restore.',
  },
  cinema_restore_filmmaker_withdrawn: {
    status: HttpStatus.CONFLICT,
    message:
      'The filmmaker withdrew permission for this film. It can come back through a new submission.',
  },
  cinema_slug_taken: {
    status: HttpStatus.CONFLICT,
    message: 'Another item already uses this web address.',
  },
  cinema_credit_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'This credit does not exist.',
  },
  cinema_not_credit_owner: {
    status: HttpStatus.FORBIDDEN,
    message: 'Only the owners of the credited persona can change this credit.',
  },
  cinema_credit_limit: {
    status: HttpStatus.CONFLICT,
    message: 'A film can carry at most 50 credits.',
  },
  cinema_credit_order_mismatch: {
    status: HttpStatus.CONFLICT,
    message:
      'The credit order must list every credit of this film exactly once.',
  },
  cinema_persona_not_linkable: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'This persona can be linked once it is published, open to everyone, has a handle and is clear of moderation.',
  },
  cinema_curator_persona_kind: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message: 'Only curator personas can curate collections and weekly picks.',
  },
  cinema_why_curator_not_curating: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      "The persona named on this note must be one of the collection's curators.",
  },
  cinema_content_note_limit: {
    status: HttpStatus.CONFLICT,
    message: 'A film can carry at most 20 content notes.',
  },
  cinema_caption_track_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'This caption track does not exist.',
  },
  cinema_caption_track_exists: {
    status: HttpStatus.CONFLICT,
    message:
      'This film already has a caption track for this language and caption type.',
  },
  cinema_caption_track_limit: {
    status: HttpStatus.CONFLICT,
    message: 'A film can carry at most 20 caption tracks.',
  },
  cinema_captions_not_webvtt: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message: 'This caption file must be WebVTT, starting with the line WEBVTT.',
  },
  cinema_captions_upload_not_maintainer: {
    status: HttpStatus.FORBIDDEN,
    message: 'Only Cinema staff can upload caption files.',
  },
  cinema_captions_file_missing: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message: 'The caption file has not finished uploading. Upload it again.',
  },
  cinema_upload_wrong_kind: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'This file was uploaded for another purpose. Upload it again from this form.',
  },
  cinema_collection_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'This collection is unavailable or does not exist.',
  },
  cinema_collection_publish_empty: {
    status: HttpStatus.CONFLICT,
    message:
      'Add at least one film members can watch before publishing this collection.',
  },
  cinema_collection_not_draft: {
    status: HttpStatus.CONFLICT,
    message: 'Unpublish this collection before deleting it.',
  },
  cinema_collection_order_mismatch: {
    status: HttpStatus.CONFLICT,
    message: 'The collection order must list every collection exactly once.',
  },
  cinema_programme_week_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'This week has no picks.',
  },
  cinema_programme_week_not_monday: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message: 'A programme week starts on a Monday.',
  },
  cinema_programme_title_not_visible: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'Members cannot watch one of these films right now, so it cannot be picked.',
  },
  cinema_filmmaker_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'This filmmaker page is unavailable or does not exist.',
  },
  cinema_curator_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'This curator page is unavailable or does not exist.',
  },
  cinema_open_call_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'This open call is unavailable or does not exist.',
  },
  cinema_open_call_closed: {
    status: HttpStatus.CONFLICT,
    message: 'This open call closed on its deadline.',
  },
  cinema_open_call_deadline_past: {
    status: HttpStatus.CONFLICT,
    message:
      'The deadline of this open call has passed. Move it before publishing.',
  },
  cinema_open_call_not_draft: {
    status: HttpStatus.CONFLICT,
    message: 'Unpublish this open call before deleting it.',
  },
  cinema_submission_not_found: {
    status: HttpStatus.NOT_FOUND,
    message: 'This submission does not exist.',
  },
  cinema_submission_limit: {
    status: HttpStatus.CONFLICT,
    message:
      'You have 5 submissions waiting for our team. Send another once one has a decision.',
  },
  cinema_terms_version_outdated: {
    status: HttpStatus.CONFLICT,
    message:
      'The screening agreement changed since you opened this form. Read the new version and confirm it again.',
  },
  cinema_rights_not_confirmed: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'Confirm that you hold the rights to this film before submitting it.',
  },
  cinema_not_persona_owner: {
    status: HttpStatus.FORBIDDEN,
    message: 'You can submit as a persona you own or co-own.',
  },
  cinema_submission_persona_required: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'Submitting a film needs one of your film or video personas: a filmmaker, videomaker, video creator, short-form creator, screenwriter or animator persona.',
  },
  cinema_submission_persona_kind: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'A film can credit a filmmaker, videomaker, video creator, short-form creator, screenwriter or animator persona.',
  },
  cinema_submission_not_open: {
    status: HttpStatus.CONFLICT,
    message:
      'Our team already decided on this submission, or it was withdrawn.',
  },
  cinema_submission_not_withdrawable: {
    status: HttpStatus.CONFLICT,
    message: 'This submission was declined or already withdrawn.',
  },
  cinema_takedown_report_mismatch: {
    status: HttpStatus.CONFLICT,
    message:
      'The report named here is about another subject, or this takedown reason is something other than report upheld.',
  },
  cinema_takedown_report_not_open: {
    status: HttpStatus.CONFLICT,
    message: 'Our team already handled the report named here.',
  },
  cinema_screener_url_required: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'Add a screener link to your film, or choose to upload the film file.',
  },
  cinema_video_wrong_type: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'Only video files can be uploaded here. Choose the video file of your film.',
  },
  cinema_video_too_large: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'This film file is larger than 20 GB. Export a smaller file and upload it again.',
  },
  cinema_video_too_long: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'This film runs longer than 4 hours, so the file was removed. Upload a version of 4 hours or less.',
  },
  cinema_video_no_picture: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    message:
      'This file has no picture. Upload the film file itself, with its video track.',
  },
  cinema_video_upload_expired: {
    status: HttpStatus.CONFLICT,
    message:
      'The upload did not finish within 24 hours. Upload the film file again.',
  },
  cinema_video_upload_failed: {
    status: HttpStatus.CONFLICT,
    message:
      'The upload stopped before the whole file arrived. Upload the film file again.',
  },
  cinema_video_processing_failed: {
    status: HttpStatus.CONFLICT,
    message:
      'Our video provider could not read this file. Export it again as an MP4 file and upload it.',
  },
  cinema_submission_video_locked: {
    status: HttpStatus.CONFLICT,
    message:
      'This submission already has a decision or was withdrawn, so its film can no longer change.',
  },
  cinema_submission_video_processing: {
    status: HttpStatus.CONFLICT,
    message:
      'The film file is still uploading or processing. Decide once it is ready.',
  },
  cinema_submission_file_needs_draft: {
    status: HttpStatus.CONFLICT,
    message:
      'This submission has an uploaded film file. Accept it with a draft film so the file moves to that film.',
  },
  cinema_submission_no_film: {
    status: HttpStatus.CONFLICT,
    message:
      'This submission has no film yet. It needs a ready film file or a screener link before it can be accepted.',
  },
  cinema_submission_video_not_ready: {
    status: HttpStatus.CONFLICT,
    message: 'This submission has no ready film file to watch.',
  },
  // SEC-145: accepting or declining your own submission is a decision about
  // your own film, so someone else on the team has to make it.
  cinema_submission_self_review: {
    status: HttpStatus.FORBIDDEN,
    message:
      'You sent this film, so someone else on our team has to accept or decline it.',
  },
} as const satisfies Record<string, { status: HttpStatus; message: string }>;

export type CinemaErrorCode = keyof typeof CINEMA_ERRORS;

export const CINEMA_ERROR_CODES = Object.keys(
  CINEMA_ERRORS,
) as CinemaErrorCode[];

/** A `{ statusCode, code, message }` refusal for a Cinema rule. The frontend
 *  maps `code` to copy that names the cause. */
export function cinemaError(code: CinemaErrorCode): HttpException {
  const { status, message } = CINEMA_ERRORS[code];
  const body = { statusCode: status, code, message };
  if (status === HttpStatus.NOT_FOUND) {
    return new NotFoundException(body);
  }
  if (status === HttpStatus.FORBIDDEN) {
    return new ForbiddenException(body);
  }
  return new HttpException(body, status);
}

/** `mod_audit_logs.action` values the Cinema staff routes write. */
export const CINEMA_AUDIT_ACTIONS = {
  accessGranted: 'cinema_access_granted',
  accessRevoked: 'cinema_access_revoked',
  accessRequestDismissed: 'cinema_access_request_dismissed',
  titleCreated: 'cinema_title_created',
  titleUpdated: 'cinema_title_updated',
  titleUploadRequested: 'cinema_title_upload_requested',
  titlePublished: 'cinema_title_published',
  titleUnpublished: 'cinema_title_unpublished',
  titleTakenDown: 'cinema_title_taken_down',
  titleRestored: 'cinema_title_restored',
  titleDeleted: 'cinema_title_deleted',
  creditAdded: 'cinema_credit_added',
  creditUpdated: 'cinema_credit_updated',
  creditRemoved: 'cinema_credit_removed',
  creditRemovedByOwner: 'cinema_credit_removed_by_owner',
  creditsReordered: 'cinema_credits_reordered',
  contentNotesReplaced: 'cinema_content_notes_replaced',
  captionTrackAdded: 'cinema_caption_track_added',
  captionTrackUpdated: 'cinema_caption_track_updated',
  captionTrackReplaced: 'cinema_caption_track_replaced',
  captionTrackRemoved: 'cinema_caption_track_removed',
  collectionCreated: 'cinema_collection_created',
  collectionUpdated: 'cinema_collection_updated',
  collectionTitlesReplaced: 'cinema_collection_titles_replaced',
  collectionCuratorsReplaced: 'cinema_collection_curators_replaced',
  collectionsReordered: 'cinema_collections_reordered',
  collectionPublished: 'cinema_collection_published',
  collectionUnpublished: 'cinema_collection_unpublished',
  collectionDeleted: 'cinema_collection_deleted',
  programmeWeekSaved: 'cinema_programme_week_saved',
  programmeWeekDeleted: 'cinema_programme_week_deleted',
  openCallCreated: 'cinema_open_call_created',
  openCallUpdated: 'cinema_open_call_updated',
  openCallPublished: 'cinema_open_call_published',
  openCallUnpublished: 'cinema_open_call_unpublished',
  openCallDeleted: 'cinema_open_call_deleted',
  submissionStatusChanged: 'cinema_submission_status_changed',
  submissionAccepted: 'cinema_submission_accepted',
  submissionDeclined: 'cinema_submission_declined',
} as const;

export type CinemaAuditAction =
  (typeof CINEMA_AUDIT_ACTIONS)[keyof typeof CINEMA_AUDIT_ACTIONS];

function isOneOf<Value extends string>(
  values: readonly Value[],
  candidate: string,
): candidate is Value {
  return (values as readonly string[]).includes(candidate);
}

export function isCinemaVideoFailureReason(
  value: string | null,
): value is CinemaVideoFailureReason {
  return (
    value !== null &&
    (CINEMA_VIDEO_FAILURE_REASONS as readonly string[]).includes(value)
  );
}
export function isCinemaFormat(value: string): value is CinemaFormat {
  return isOneOf(CINEMA_FORMATS, value);
}
export function isCinemaMood(value: string): value is CinemaMood {
  return isOneOf(CINEMA_MOODS, value);
}
export function isCinemaIdentityTag(value: string): value is CinemaIdentityTag {
  return isOneOf(CINEMA_IDENTITY_TAGS, value);
}
export function isCinemaMadeBy(value: string): value is CinemaMadeBy {
  return isOneOf(CINEMA_MADE_BY_VALUES, value);
}
export function isCinemaCreditRole(value: string): value is CinemaCreditRole {
  return isOneOf(CINEMA_CREDIT_ROLES, value);
}
export function isCinemaTakedownReason(
  value: string,
): value is CinemaTakedownReason {
  return isOneOf(CINEMA_TAKEDOWN_REASONS, value);
}

/** Expands "made by" values into the identity tags they stand for (union,
 *  deduplicated, in the order the groups are first met). `members` is a
 *  separate rule (a credit linked to a listenable persona), so it is only
 *  reported, never turned into tags. */
export function identityTagsForMadeBy(values: readonly CinemaMadeBy[]): {
  tags: CinemaIdentityTag[];
  includesMembers: boolean;
} {
  const tags: CinemaIdentityTag[] = [];
  let includesMembers = false;
  for (const value of values) {
    if (value === 'members') {
      includesMembers = true;
      continue;
    }
    for (const tag of CINEMA_MADE_BY_GROUPS[value]) {
      if (!tags.includes(tag)) {
        tags.push(tag);
      }
    }
  }
  return { tags, includesMembers };
}

/** The two-letter base of a caption track language (`pt-BR` is `pt`). */
export function captionBaseLanguage(language: string): string {
  return language.split('-')[0] ?? language;
}
